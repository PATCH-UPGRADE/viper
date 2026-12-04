import "server-only";
import { getAutomationUser } from "@/lib/automation-user";
import prisma from "@/lib/db";
import { applyObservation } from "@/lib/provenance/write";
import type { TriageResult } from ".";

export async function persistTriageResult(
  notificationId: string,
  result: TriageResult,
): Promise<void> {
  const automation = await getAutomationUser();
  await prisma.$transaction(async (tx) => {
    // The priority is the LLM's own conclusion. Its reasoning and the impact
    // are ignored fields: saved, with no history.
    await applyObservation(tx, {
      entityType: "NOTIFICATION",
      entityId: notificationId,
      kind: "PATCH",
      origin: { source: "AUTOMATION", actorUserId: automation.id },
      reason: result.priorityReasonWhy,
      fields: {
        priority: result.priority,
        priorityReasonWhy: result.priorityReasonWhy,
        hospitalImpact: result.hospitalImpact,
      },
    });
  });
}
