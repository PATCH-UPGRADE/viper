import "server-only";
import { resolveResponsibleDepartments } from "@/features/work-orders/server/departments";
import {
  assetIdsForMatchings,
  type DraftTarget,
  resolveDraftTarget,
} from "@/features/work-orders/server/drafts";
import type { PdfAttachment } from "@/lib/agent-messages";
import { getAutomationUser } from "@/lib/automation-user";
import prisma from "@/lib/db";
import { deleteDrafts } from "@/lib/provenance/write";
import { notificationVulnerabilityIds } from "../../server/source-links";
import { existingIds, keepValidIds } from "../../utils";
import { createMitigationPlans } from ".";
import type { PlanWorkOrder } from "./schema";

// Run the mitigation-planning agent for a notification and persist its output:
// one MitigationPlan per plan
// Skip if any mitigation plans have already been accepted
// Otherwise delete un-accepted plans first
// Return number of plans created + work order links that could not be created
export async function persistMitigationPlans(
  sourceId: string,
  notificationId: string,
  inlinedPdfs?: PdfAttachment[],
) {
  const acceptedCount = await prisma.mitigationPlan.count({
    where: { notificationId, isAccepted: true },
  });
  if (acceptedCount > 0) return { skipped: "accepted-exists" as const };

  const unacceptedPlans = { notificationId, isAccepted: false };
  // The plan cascade would delete its tickets too, but deleting them first
  // refuses one with a history. Only such a ticket can have asset sub-tickets:
  // they are attached after a draft is promoted.
  await prisma.$transaction(async (tx) => {
    await deleteDrafts(tx, { mitigationPlan: unacceptedPlans });
    await tx.mitigationPlan.deleteMany({ where: unacceptedPlans });
  });

  const vulnIds = await notificationVulnerabilityIds(notificationId);
  if (vulnIds.length === 0) return { skipped: "no-vulnerabilities" as const };

  const { plans } = await createMitigationPlans(
    sourceId,
    notificationId,
    inlinedPdfs,
  );
  if (plans.length === 0) return { plans: 0 };

  const [automation, valid] = await Promise.all([
    getAutomationUser(),
    resolveValidIds(plans.flatMap((p) => p.workOrders)),
  ]);

  const matchingIdsFor = (w: PlanWorkOrder) =>
    keepValidIds(
      w.deviceGroups.map((d) => d.id),
      valid.deviceGroupMatching,
    );

  const ownership = new Map<
    PlanWorkOrder,
    Partial<DraftTarget> & { departments: { connect: { id: string }[] } }
  >();
  await Promise.all(
    plans
      .flatMap((plan) => plan.workOrders)
      .map(async (w) => {
        const assetIds = await assetIdsForMatchings(prisma, matchingIdsFor(w));
        const [departmentIds, target] = await Promise.all([
          resolveResponsibleDepartments(assetIds),
          w.performedBy === "vendor" ? resolveDraftTarget(assetIds) : undefined,
        ]);
        ownership.set(w, {
          departments: { connect: departmentIds.map((id) => ({ id })) },
          ...target,
        });
      }),
  );

  let dropped = 0;
  const linksFor = (w: PlanWorkOrder) => {
    const vulnerabilityIds = keepValidIds(
      w.vulnerabilityIds,
      valid.vulnerability,
    );
    const remediationIds = keepValidIds(w.remediationIds, valid.remediation);
    const deviceGroupIds = matchingIdsFor(w);
    dropped +=
      w.vulnerabilityIds.length -
      vulnerabilityIds.length +
      (w.remediationIds.length - remediationIds.length) +
      (w.deviceGroups.length - deviceGroupIds.length);

    return {
      vulnerabilities: { connect: vulnerabilityIds.map((id) => ({ id })) },
      remediations: { connect: remediationIds.map((id) => ({ id })) },
      deviceGroups: {
        create: deviceGroupIds.map((id) => {
          const d = w.deviceGroups.find((g) => g.id === id);
          return {
            deviceGroupMatchingId: id,
            confidence: d?.confidence ?? ("NeedsReview" as const),
            reasonWhy: d?.reasonWhy ?? null,
          };
        }),
      },
    };
  };

  await prisma.$transaction(
    plans.map((plan, order) =>
      prisma.mitigationPlan.create({
        data: {
          notificationId,
          order,
          title: plan.title,
          summary: plan.summary,
          compareLine: plan.compareLine,
          tags: plan.tags,
          cards: plan.cards,
          workOrders: {
            create: plan.workOrders.map((w) => ({
              summary: w.shortDescription,
              body: w.detailedDescription,
              isDraft: true,
              creatorId: automation.id,
              notificationId,
              ...ownership.get(w),
              ...linksFor(w),
            })),
          },
        },
      }),
    ),
  );

  if (dropped > 0) {
    console.warn(
      `persistMitigationPlans: dropped ${dropped} unknown/duplicate entity id(s) for notification ${notificationId}`,
    );
  }

  return { plans: plans.length, droppedLinks: dropped };
}

/** Which of the ids the agent named still exist, per entity type. */
async function resolveValidIds(workOrders: PlanWorkOrder[]) {
  const [vulnerability, remediation, deviceGroupMatching] = await Promise.all([
    existingIds(
      (args) => prisma.vulnerability.findMany(args),
      workOrders.flatMap((w) => w.vulnerabilityIds),
    ),
    existingIds(
      (args) => prisma.remediation.findMany(args),
      workOrders.flatMap((w) => w.remediationIds),
    ),
    existingIds(
      (args) => prisma.deviceGroupMatching.findMany(args),
      workOrders.flatMap((w) => w.deviceGroups.map((d) => d.id)),
    ),
  ]);
  return { vulnerability, remediation, deviceGroupMatching };
}
