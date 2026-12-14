import "server-only";
import { NonRetriableError } from "inngest";
import { runNotificationPipeline } from "@/features/inbox/pipeline";
import { SOURCE_RECORD_RESUME } from "@/features/inbox/server/inventory-match";
import type { RawEmailPayload } from "@/features/inbox/types";
import {
  fetchPdfAttachments,
  pdfsFitInlineBudget,
} from "@/features/inbox/utils";
import { SourceChannel } from "@/generated/prisma";
import prisma from "@/lib/db";
import { inngest } from "../client";
import { REMEDIATION_ANALYSIS_REQUESTED } from "./analyze-remediation";
import { requireSourceAdapter } from "./process-source-record";

// run the pipeline again for one record that was skipped and now touches the inventory
export const resumeSourceRecord = inngest.createFunction(
  {
    id: "resume-source-record",
    concurrency: { key: "event.data.sourceRecordId", limit: 1 },
  },
  { event: SOURCE_RECORD_RESUME },
  async ({ event, step }) => {
    const { sourceRecordId } = event.data as { sourceRecordId: string };

    const record = await step.run("load-source-record", async () => {
      const found = await prisma.sourceRecord.findUnique({
        where: { id: sourceRecordId },
        select: {
          channel: true,
          raw: true,
          markdown: true,
          links: { select: { id: true }, take: 1 },
          mapping: {
            select: { integration: { select: { platform: true } } },
          },
        },
      });
      if (!found) {
        throw new NonRetriableError(`No SourceRecord ${sourceRecordId}`);
      }
      return {
        channel: found.channel,
        raw: found.raw,
        markdown: found.markdown,
        platform: found.mapping?.integration.platform ?? null,
        alreadyProcessed: found.links.length > 0,
      };
    });

    if (record.alreadyProcessed) {
      return { sourceRecordId, skipped: "already-processed" as const };
    }

    if (record.channel === SourceChannel.TA4) {
      const { remediationId } = record.raw as { remediationId: string };
      await step.sendEvent("resume-remediation", {
        name: REMEDIATION_ANALYSIS_REQUESTED,
        data: { remediationId },
      });
      return { sourceRecordId, resumedVia: "analyze-remediation" as const };
    }

    if (record.platform) {
      const adapter = requireSourceAdapter(record.platform);
      const { doc, known } = adapter.prepare(record.raw);
      const result = await runNotificationPipeline({
        step,
        sourceId: sourceRecordId,
        doc,
        known,
      });
      return { sourceRecordId, ...result };
    }

    if (record.channel === SourceChannel.Email) {
      const email = record.raw as unknown as RawEmailPayload | null;
      const doc = {
        from: email?.from ?? "",
        subject: email?.subject ?? "",
        markdown: record.markdown ?? "",
      };
      const attachments = await step.run("load-attachments", async () => {
        const pdfs = await fetchPdfAttachments(sourceRecordId);
        return pdfsFitInlineBudget(pdfs) ? pdfs : null;
      });

      const result = await runNotificationPipeline({
        step,
        sourceId: sourceRecordId,
        doc,
        attachments: attachments ?? undefined,
      });
      return { sourceRecordId, ...result };
    }

    throw new NonRetriableError(
      `SourceRecord ${sourceRecordId} has channel ${record.channel} and no mapping`,
    );
  },
);
