// Resend webhook -> our api -> this process-inbox-email Inngest function
// Turns an email into a Notification or a Work Order ticket, if relevant

import "server-only";
import TurndownService from "turndown";
import { searchCandidates } from "@/features/inbox/agent/candidate-search";
import { classifyEmailKind } from "@/features/inbox/agent/classify-kind";
import { extractEntities } from "@/features/inbox/agent/extract";
import { extractWorkOrder } from "@/features/inbox/agent/extract-work-order";
import { matchAndLinkEntities } from "@/features/inbox/agent/match";
import { aiExtractAndMatch } from "@/features/inbox/link-entities";
import { runNotificationPipeline } from "@/features/inbox/pipeline";
import {
  fetchPdfAttachmentsFromResend,
  isPdf,
  pdfsFitInlineBudget,
} from "@/features/inbox/utils";
import { Prisma } from "@/generated/prisma";
import { getAutomationUser } from "@/lib/automation-user";
import prisma from "@/lib/db";
import { sourceRecordOrigin } from "@/lib/provenance/origin";
import { createWithObservation } from "@/lib/provenance/write";
import { normalizeMd5, uploadBufferToS3 } from "@/lib/s3";
import { sourceContentHash } from "@/lib/source-hash";
import { inngest } from "../client";

const turndown = new TurndownService();

// Parse an LLM-provided date string, treating anything unparseable as absent.
function parseScheduledAt(value: string | null): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export const processInboxEmail = inngest.createFunction(
  { id: "process-inbox-email" },
  { event: "inbox/email.received" },
  async ({ event, step }) => {
    const { emailId, raw } = event.data as {
      emailId: string;
      raw: Record<string, unknown>;
    };

    // 1. Fetch full email content from Resend
    const email = await step.run("fetch-email-content", async () => {
      const { Resend } = await import("resend");
      const resend = new Resend(process.env.RESEND_API_KEY);
      const { data, error } = await resend.emails.receiving.get(emailId);
      if (error || !data)
        throw new Error(error?.message ?? "Failed to fetch email");
      return data;
    });

    // 2. Convert email HTML body to markdown (every downstream agent reads it)
    const markdown = await step.run("html-to-markdown", async () => {
      if (email.html) return turndown.turndown(email.html);
      return email.text ?? null;
    });

    // 3. Triage: is this relevant at all, and if so is it an informational
    // Notification or an actionable Work Order?
    //
    // The PDFs downloaded here are carried forward to every later step when
    // they fit the budget, so nothing below re-fetches them from S3.
    const { kind, attachments: inlinedPdfs } = await step.run(
      "classify-email-kind",
      async () => {
        const { pdfs, complete } = await fetchPdfAttachmentsFromResend(
          emailId,
          email.attachments ?? [],
        );
        const result = await classifyEmailKind(
          {
            from: email.from,
            subject: email.subject,
            markdown: markdown ?? "",
          },
          pdfs,
        );

        const inlineable = complete && pdfsFitInlineBudget(pdfs);
        return { ...result, attachments: inlineable ? pdfs : null };
      },
    );

    if (kind === "not_relevant") {
      return { skipped: true, emailId };
    }

    // 4. Upload attachments to S3
    const uploadedAttachments = await step.run(
      "upload-attachments",
      async () => {
        if (!email.attachments?.length) return [];

        const inlinedById = new Map(
          (inlinedPdfs ?? []).map((a) => [a.id, a.base64]),
        );

        const { Resend } = await import("resend");
        const resend = new Resend(process.env.RESEND_API_KEY);

        const loadBuffer = async (att: {
          id: string;
          filename?: string | null;
          content_type?: string | null;
        }) => {
          const inlined = inlinedById.get(att.id);
          if (inlined) return Buffer.from(inlined, "base64");

          // If there's a pdf that we can't download, just throw an error.
          // Chances are all relevant context is there, and every downstream
          // agent that misses it would silently reason without it.
          const fail = (detail: string) => {
            if (
              isPdf({ filename: att.filename, contentType: att.content_type })
            )
              throw new Error(
                `Failed to download PDF attachment ${att.id}: ${detail}`,
              );
            console.warn(`Failed to download attachment ${att.id}: ${detail}`);
            return null;
          };

          // Get the time-limited download URL from Resend
          const { data: attData, error } =
            await resend.emails.receiving.attachments.get({
              emailId,
              id: att.id,
            });
          if (error || !attData?.download_url) {
            return fail(error?.message ?? "no download url");
          }

          const res = await fetch(attData.download_url);
          if (!res.ok) return fail(`${res.status} ${await res.text()}`);

          return Buffer.from(await res.arrayBuffer());
        };

        return Promise.all(
          email.attachments.map(async (att) => {
            const buffer = await loadBuffer(att);
            if (!buffer) return null;

            const { createHash } = await import("node:crypto");
            const hashHex = createHash("md5").update(buffer).digest("hex");

            const existing = await prisma.sourceRecordAttachment.findFirst({
              where: { hash: hashHex },
              select: { downloadUrl: true },
            });

            if (existing?.downloadUrl) {
              return {
                filename: att.filename,
                contentType: att.content_type,
                downloadUrl: existing.downloadUrl,
                size: buffer.length,
                hash: hashHex,
              };
            }

            const key = `inbox/${emailId}/${crypto.randomUUID()}-${att.filename ?? att.id}`;
            const downloadUrl = await uploadBufferToS3(
              buffer,
              key,
              att.content_type ?? "application/octet-stream",
              normalizeMd5(hashHex),
            );

            return {
              filename: att.filename,
              contentType: att.content_type,
              downloadUrl,
              size: buffer.length,
              hash: hashHex,
            };
          }),
        ).then((results) => results.filter(Boolean));
      },
    );

    // 5. Persist SourceRecord + SourceRecordAttachment
    const sourceId = await step.run("save-source", async () => {
      // DEV: uncomment to reset duplicate so you can replay the same email webhook
      // await prisma.sourceRecord.deleteMany({
      //  where: { channel: "Email", externalId: emailId },
      // });

      try {
        const source = await prisma.sourceRecord.create({
          data: {
            channel: "Email",
            externalId: emailId,
            raw,
            markdown,
            contentHash: sourceContentHash(raw, markdown),
            attachments: {
              create: (
                uploadedAttachments as NonNullable<
                  (typeof uploadedAttachments)[number]
                >[]
              ).map((a) => ({
                filename: a.filename ?? null,
                contentType: a.contentType ?? null,
                downloadUrl: a.downloadUrl,
                size: a.size,
                hash: a.hash ?? null,
              })),
            },
          },
        });
        return source.id;
      } catch (e) {
        // TODO: Consider also adding a hash to deduplicate emails?
        if (
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === "P2002" // unique-constraint
        ) {
          console.log(
            `NotificationSource already exists for emailId=${emailId}, skipping`,
          );
          return null;
        }
        throw e;
      }
    });

    if (!sourceId) return { skipped: true, reason: "duplicate", emailId };

    // 6w. Work-order path: extract fields, create the ticket linked to this
    // email source, then link what the email names to the source record and
    // tag its device groups onto the ticket.
    if (kind === "work_order") {
      const wo = await step.run("extract-work-order", () =>
        extractWorkOrder(
          sourceId,
          {
            from: email.from,
            subject: email.subject,
            markdown: markdown ?? "",
          },
          inlinedPdfs ?? undefined,
        ),
      );

      const workOrderTicketId = await step.run(
        "create-work-order",
        async () => {
          const automation = await getAutomationUser();

          // Match extracted department names to existing departments
          // case-insensitively (the table is small; never auto-create).
          const wanted = new Set(
            wo.departmentNames.map((n) => n.trim().toLowerCase()),
          );
          const departmentIds = wanted.size
            ? (
                await prisma.department.findMany({
                  select: { id: true, name: true },
                })
              )
                .filter((d) => wanted.has(d.name.toLowerCase()))
                .map((d) => d.id)
            : [];

          // EMAIL, with the automation user as the actor.
          const origin = await sourceRecordOrigin(sourceId);
          const fields = {
            summary: wo.summary,
            body: markdown,
            category: wo.category,
            scheduledAt: parseScheduledAt(wo.scheduledAt),
          };
          const ticket = await prisma.$transaction((tx) =>
            createWithObservation(
              tx,
              {
                entityType: "WORK_ORDER",
                fields: { ...fields, departments: departmentIds },
                origin,
                sourceRecordId: sourceId,
              },
              (raw) =>
                raw.workOrderTicket.create({
                  data: {
                    ...fields,
                    suggestedAssignee: wo.suggestedAssignee,
                    sourceLabel: email.from,
                    creatorId: automation.id,
                    departments: {
                      connect: departmentIds.map((id) => ({ id })),
                    },
                    sourceLinks: {
                      create: {
                        sourceRecordId: sourceId,
                        sourceType: "Source",
                      },
                    },
                  },
                  select: { id: true },
                }),
            ),
          );
          return ticket.id;
        },
      );

      const extracted = await step.run("extract-work-order-entities", () =>
        extractEntities(
          sourceId,
          {
            from: email.from,
            subject: email.subject,
            markdown: markdown ?? "",
          },
          inlinedPdfs ?? undefined,
        ),
      );

      const linkSummary = await step.run(
        "match-work-order-entities",
        async () => {
          if (Object.values(extracted).every((v) => v.length === 0)) {
            return { linked: 0, updated: 0, created: 0, skipped: 0 };
          }
          const candidates = await searchCandidates(extracted);
          return matchAndLinkEntities(
            { sourceRecordId: sourceId, workOrderTicketId },
            extracted,
            candidates,
          );
        },
      );

      return { workOrderTicketId, sourceId, emailId, linkSummary };
    }

    // 7-11. Link, classify, VEX, triage and plan. Shared with every other
    // source that lands a SourceRecord; only the linking differs.
    const doc = {
      from: email.from,
      subject: email.subject,
      markdown: markdown ?? "",
    };

    const {
      notificationId,
      linkSummary,
      vexSummary,
      mitigationSummary,
      questionSummary,
    } = await runNotificationPipeline({
      step,
      sourceId,
      doc,
      attachments: inlinedPdfs ?? undefined,
      // An email names its devices in prose, so they have to be extracted and
      // then matched before anything can be linked.
      linkEntities: aiExtractAndMatch(doc),
    });

    return {
      sourceId,
      notificationId,
      emailId,
      linkSummary,
      vexSummary,
      mitigationSummary,
      questionSummary,
    };
  },
);
