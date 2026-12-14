import "server-only";
import { persistMitigationPlans } from "@/features/inbox/agent/mitigation/persist";
import { generateQuestionForNotification } from "@/features/inbox/agent/question";
import { triageNotification } from "@/features/inbox/agent/triage";
import { persistTriageResult } from "@/features/inbox/agent/triage/persist";
import { sortNotificationVulnerabilities } from "@/features/inbox/agent/vex";
import { markInventoryMatch } from "@/features/inbox/server/inventory-match";
import { Prisma, SourceChannel, SourceLinkType } from "@/generated/prisma";
import { getAutomationUser } from "@/lib/automation-user";
import prisma from "@/lib/db";
import { isEnabled } from "@/lib/features/server";
import type {
  ObservationOrigin,
  ProvenanceTransaction,
} from "@/lib/provenance/types";
import { createWithObservation } from "@/lib/provenance/write";
import { sourceContentHash } from "@/lib/source-hash";
import { inngest } from "../client";

type PreparedRemediation =
  | { skipped: "no-vulnerability" | "no-inventory-match" }
  | { notificationId: string; sourceId: string };

const REMEDIATION_SOURCE_CHANNEL = SourceChannel.TA4;
export const REMEDIATION_ANALYSIS_REQUESTED =
  "remediation/analysis.requested" as const;

async function findExistingSource(remediationId: string) {
  return prisma.sourceRecord.findUnique({
    where: {
      channel_externalId: {
        channel: REMEDIATION_SOURCE_CHANNEL,
        externalId: remediationId,
      },
    },
    select: {
      id: true,
      links: {
        where: { notificationId: { not: null } },
        select: { notificationId: true },
        take: 1,
      },
    },
  });
}

async function createIfInInventory(
  tx: ProvenanceTransaction,
  sourceId: string,
  fields: { type: "UpdateAvailable"; title: string; summary: string | null },
  origin: ObservationOrigin,
): Promise<string | null> {
  if (!(await markInventoryMatch(sourceId, tx))) return null;
  const notification = await createWithObservation(
    tx,
    { entityType: "NOTIFICATION", fields, origin, sourceRecordId: sourceId },
    (raw) =>
      raw.notification.create({
        data: {
          ...fields,
          sourceLinks: {
            create: {
              sourceRecordId: sourceId,
              sourceType: SourceLinkType.Source,
            },
          },
        },
        select: { id: true },
      }),
  );
  return notification.id;
}

async function prepareRemediationNotification(
  remediationId: string,
): Promise<PreparedRemediation> {
  const remediation = await prisma.remediation.findUnique({
    where: { id: remediationId },
    select: {
      description: true,
      narrative: true,
      vulnerabilities: { select: { id: true, displayId: true } },
    },
  });
  if (!remediation?.vulnerabilities.length) {
    return { skipped: "no-vulnerability" };
  }
  const { vulnerabilities } = remediation;

  const existing = await findExistingSource(remediationId);
  const existingNotificationId = existing?.links[0]?.notificationId;
  if (existing && existingNotificationId) {
    return { notificationId: existingNotificationId, sourceId: existing.id };
  }

  const [first, ...rest] = vulnerabilities;
  const more = rest.length > 0 ? ` and ${rest.length} more` : "";
  const title = `Update available for ${first.displayId}${more}`;
  const summary = remediation.description || remediation.narrative || null;
  const markdown = remediation.narrative || remediation.description || null;
  const raw = { remediationId };

  // VIPER writes this notification from a remediation it already holds, by a
  // rule, so the notification is its own: AUTOMATION, as the automation user.
  const automation = await getAutomationUser();
  const origin = { source: "AUTOMATION", actorUserId: automation.id } as const;

  const fields = { type: "UpdateAvailable", title, summary } as const;

  if (existing) {
    const notificationId = await prisma.$transaction((tx) =>
      createIfInInventory(tx, existing.id, fields, origin),
    );
    return notificationId
      ? { notificationId, sourceId: existing.id }
      : { skipped: "no-inventory-match" };
  }

  try {
    return await prisma.$transaction(async (tx) => {
      // The record and what it names come first. A TA4 submission states its
      // vulnerabilities and its remediation outright, so the mappings carry no
      // confidence: nothing was matched.
      const source = await tx.sourceRecord.create({
        data: {
          channel: REMEDIATION_SOURCE_CHANNEL,
          externalId: remediationId,
          raw,
          markdown,
          contentHash: sourceContentHash(raw, markdown),
          vulnerabilities: {
            create: vulnerabilities.map((v) => ({ vulnerabilityId: v.id })),
          },
          remediations: { create: { remediationId } },
        },
      });
      const notificationId = await createIfInInventory(
        tx,
        source.id,
        fields,
        origin,
      );
      return notificationId
        ? { notificationId, sourceId: source.id }
        : { skipped: "no-inventory-match" as const };
    });
  } catch (e) {
    // A concurrent attempt already created the source — reuse its notification.
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === "P2002"
    ) {
      const raced = await findExistingSource(remediationId);
      const racedNotificationId = raced?.links[0]?.notificationId;
      if (raced && racedNotificationId) {
        return { notificationId: racedNotificationId, sourceId: raced.id };
      }
    }
    throw e;
  }
}

export const analyzeRemediation = inngest.createFunction(
  {
    id: "analyze-remediation",
    concurrency: { key: "event.data.remediationId", limit: 1 },
  },

  { event: REMEDIATION_ANALYSIS_REQUESTED },
  async ({ event, step }) => {
    const { remediationId } = event.data as { remediationId: string };

    const prepared = await step.run("prepare-notification", () =>
      prepareRemediationNotification(remediationId),
    );
    if ("skipped" in prepared) {
      return { skipped: prepared.skipped, remediationId };
    }
    const { notificationId, sourceId } = prepared;

    const vexSummary = await step.run("sort-vulnerabilities", () =>
      sortNotificationVulnerabilities(notificationId),
    );

    await step.run("triage-notification", async () => {
      if (!isEnabled("inbox.triage"))
        return { skipped: "feature-disabled" as const };
      const result = await triageNotification(sourceId, notificationId);
      await persistTriageResult(notificationId, result);
      return { priority: result.priority };
    });

    const mitigationSummary = await step.run("create-mitigation-plans", () => {
      if (!isEnabled("inbox.mitigation"))
        return { skipped: "feature-disabled" as const };

      return persistMitigationPlans(sourceId, notificationId);
    });

    const questionSummary = await step.run("generate-questions", async () => {
      if (!vexSummary) return { questionSkipped: true as const };
      return generateQuestionForNotification(sourceId, notificationId);
    });

    return {
      remediationId,
      notificationId,
      sourceId,
      vexSummary,
      mitigationSummary,
      questionSummary,
    };
  },
);
