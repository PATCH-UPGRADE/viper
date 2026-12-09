import "server-only";
import type { GetStepTools } from "inngest";
import type { inngest } from "@/inngest/client";
import type { PdfAttachment } from "@/lib/agent-messages";
import prisma from "@/lib/db";
import { isEnabled } from "@/lib/features/server";
import { sourceRecordOrigin } from "@/lib/provenance/origin";
import {
  applyObservation,
  createWithObservation,
} from "@/lib/provenance/write";
import { classifyNotification } from "./agent/classify";
import { persistMitigationPlans } from "./agent/mitigation/persist";
import type { InboundEmail } from "./agent/prompt";
import { generateQuestionForNotification } from "./agent/question";
import { triageNotification } from "./agent/triage";
import { persistTriageResult } from "./agent/triage/persist";
import { sortNotificationVulnerabilities } from "./agent/vex";
import { markInventoryMatch } from "./server/inventory-match";
import { notificationVulnerabilityIds } from "./server/source-links";
import type { KnownNotificationFields } from "./source-adapter";

/**
 * The slice of Inngest's `step` this pipeline uses.
 *
 * Taken from Inngest's own type rather than hand-written: `step.run` returns a
 * `Jsonify` of what the handler returned, and a hand-written signature that
 * claims otherwise changes the types every caller downstream sees.
 */
export type PipelineStep = Pick<GetStepTools<typeof inngest>, "run">;

/**
 * Attach the entities a document refers to, on its source record.
 *
 * The caller owns this and its step ids, because how the links are found
 * differs by source. An email names its devices in prose and needs two LLM
 * passes to find them. A feed that states the manufacturer and product outright
 * resolves them with a lookup instead.
 */
export type LinkEntities = (
  step: PipelineStep,
  /** The record that named the entities. Every link lands on it. */
  ctx: { sourceId: string; attachments?: PdfAttachment[] },
) => Promise<unknown>;

export interface NotificationPipelineInput {
  step: PipelineStep;
  /** A SourceRecord that is already persisted. */
  sourceId: string;
  /** Sender, subject and body, whatever the source called them. */
  doc: InboundEmail;
  attachments?: PdfAttachment[];
  linkEntities?: LinkEntities;
  /** What the source stated for itself. Overrides the classifier. */
  known?: KnownNotificationFields;
}

/**
 * Turn a stored SourceRecord into a linked, triaged Notification.
 *
 * Every stage below the link step reads what it needs from the database by id,
 * so this runs identically whether the source was an inbound email or a channel
 * poll. Step ids are part of the contract: Inngest replays a run by id, so
 * renaming one strands the runs already in flight.
 */
export async function runNotificationPipeline({
  step,
  sourceId,
  doc,
  attachments,
  linkEntities,
  known,
}: NotificationPipelineInput) {
  // Links land on the source record, so they need no notification. They run
  // first so the classifier sees what the record names when it writes the
  // title and picks the notification to update.
  const linkSummary = linkEntities
    ? await linkEntities(step, { sourceId, attachments })
    : null;

  const inInventory = await step.run("check-inventory", () =>
    markInventoryMatch(sourceId),
  );
  if (!inInventory) {
    return {
      notificationId: null,
      linkSummary,
      vexSummary: null,
      mitigationSummary: null,
      questionSummary: null,
    };
  }

  const notificationId = await step.run("classify-notification", async () => {
    const result = await classifyNotification(sourceId, doc, attachments);

    // A marking the source printed beats one the model read out of the prose.
    const tlp = known?.tlp ?? result.tlp;

    // Whoever sent the record. Read before the transaction, because it uses
    // its own connection.
    const origin = await sourceRecordOrigin(sourceId);

    if (result.action === "update") {
      const existingId = result.notificationId;
      // Throws, so Inngest retries the step and asks the classifier again.
      if (!existingId) {
        throw new Error("The classifier chose update without a notification");
      }
      await prisma.$transaction(async (tx) => {
        await applyObservation(tx, {
          entityType: "NOTIFICATION",
          entityId: existingId,
          kind: "PATCH",
          origin,
          sourceRecordId: sourceId,
          fields: {
            type: result.type,
            title: result.title,
            summary: result.summary,
          },
        });
        // Source links aren't tracked, so this isn't part of the PATCH.
        await tx.sourceLink.create({
          data: {
            notificationId: existingId,
            sourceRecordId: sourceId,
            sourceType: "Link",
            reasonWhy: result.reasonWhy,
          },
        });
        if (tlp) {
          await tx.sourceRecord.update({
            where: { id: sourceId },
            data: { tlp },
          });
        }
      });

      return existingId;
    }

    return prisma.$transaction(async (tx) => {
      const fields = {
        type: result.type,
        title: result.title,
        summary: result.summary,
      };
      const notification = await createWithObservation(
        tx,
        {
          entityType: "NOTIFICATION",
          fields,
          origin,
          sourceRecordId: sourceId,
        },
        (raw) =>
          raw.notification.create({
            data: {
              ...fields,
              sourceLinks: {
                create: { sourceRecordId: sourceId, sourceType: "Source" },
              },
            },
            select: { id: true },
          }),
      );
      if (tlp) {
        await tx.sourceRecord.update({
          where: { id: sourceId },
          data: { tlp },
        });
      }
      return notification.id;
    });
  });

  // VEX sort: if the notification has linked vulnerabilities, sort each
  // baseline Issue into at-risk / possibly-at-risk / unaffected. Runs before
  // triage so priority/hospital-impact reasoning can reflect the results.
  const vexSummary = await step.run("sort-vulnerabilities", async () => {
    if (!notificationId) return { vexSkipped: true as const };
    const vulnIds = await notificationVulnerabilityIds(notificationId);
    if (vulnIds.length === 0) return { vexSkipped: true as const };
    return sortNotificationVulnerabilities(notificationId);
  });

  // run question and mitigation steps in parallel
  const [questionSummary, , mitigationSummary] = await Promise.all([
    // Generate questions for any Issue VEX just left UNDER_INVESTIGATION
    step.run("generate-questions", async () => {
      if (!notificationId || !vexSummary)
        return { questionSkipped: true as const };
      if ("vexSkipped" in vexSummary && vexSummary.vexSkipped)
        return { questionSkipped: true as const };
      return generateQuestionForNotification(
        sourceId,
        notificationId,
        attachments,
      );
    }),
    // Triage: assign priority, reason, and hospital impact
    step.run("triage-notification", async () => {
      if (!notificationId) return { skipped: true as const };
      if (!isEnabled("inbox.triage"))
        return { skipped: "feature-disabled" as const };
      const result = await triageNotification(
        sourceId,
        notificationId,
        attachments,
      );
      await persistTriageResult(notificationId, result);
      return {
        priority: result.priority,
        priorityReasonWhy: result.priorityReasonWhy,
      };
    }),
    // Mitigation plans: if the notification has linked vulnerabilities,
    // propose ordered remediation plans and materialize each as a plan plus its
    // draft work orders (isDraft=true; accepting a plan promotes them).
    step.run("create-mitigation-plans", async () => {
      if (!notificationId) return null;
      if (!isEnabled("inbox.mitigation"))
        return { skipped: "feature-disabled" as const };
      return persistMitigationPlans(sourceId, notificationId, attachments);
    }),
  ]);

  return {
    notificationId,
    linkSummary,
    vexSummary,
    mitigationSummary,
    questionSummary,
  };
}
