import "server-only";
import { INVENTORY_CHANGED } from "@/features/assets/server/inventory-events";
import {
  SOURCE_RECORD_RESUME,
  sourceRecordInInventory,
} from "@/features/inbox/server/inventory-match";
import prisma from "@/lib/db";
import { inngest } from "../client";

const MAX_RESUMES_PER_RUN = 100;

export const resumeSkippedSourceRecords = inngest.createFunction(
  {
    id: "resume-skipped-source-records",
    debounce: { period: "1m", timeout: "10m" },
    concurrency: { limit: 1 },
  },
  {
    event: INVENTORY_CHANGED,
  },
  async ({ step }) => {
    const ids = await step.run("find-matching", async () => {
      const records = await prisma.sourceRecord.findMany({
        where: {
          notificationSkippedAt: { not: null },
          links: { none: {} },
          AND: [sourceRecordInInventory],
        },
        select: { id: true },
        orderBy: { observedAt: "asc" },
        take: MAX_RESUMES_PER_RUN,
      });
      return records.map((record) => record.id);
    });
    if (ids.length === 0) return { resumed: 0 };

    await step.sendEvent(
      "send-resumes",
      ids.map((sourceRecordId) => ({
        name: SOURCE_RECORD_RESUME,
        data: { sourceRecordId },
      })),
    );
    return { resumed: ids.length };
  },
);
