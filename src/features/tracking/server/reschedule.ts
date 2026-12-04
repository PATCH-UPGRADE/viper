import "server-only";
import { ruleOrigin } from "@/lib/provenance/origin";
import type {
  ObservationOrigin,
  ProvenanceTransaction,
} from "@/lib/provenance/types";
import { applyObservation, lockEntity } from "@/lib/provenance/write";

// VW-556 will also update the time on the external platform from here.
export async function applyReschedule(
  tx: ProvenanceTransaction,
  params: {
    ticketId: string;
    scheduledAt: Date;
    /** Whoever approved the request. */
    origin: ObservationOrigin;
    actorUserId: string;
  },
): Promise<void> {
  const { ticketId, scheduledAt, origin, actorUserId } = params;
  // Locked before the read, so the end and the device tickets move from the
  // time the ticket has.
  await lockEntity(tx, "WORK_ORDER", ticketId);
  const ticket = await tx.workOrderTicket.findUniqueOrThrow({
    where: { id: ticketId },
    select: { scheduledAt: true, scheduledEndTime: true },
  });
  const { scheduledAt: from, scheduledEndTime: end } = ticket;
  // Read first, so each one gets its own PATCH. Each is locked after the
  // parent, in id order.
  const devices = await tx.workOrderTicket.findMany({
    where: { parentId: ticketId, ticket: { isNot: null }, scheduledAt: from },
    select: { id: true },
    orderBy: { id: "asc" },
  });

  // No reason: the RescheduleRequest holds it.
  await applyObservation(tx, {
    entityType: "WORK_ORDER",
    entityId: ticketId,
    kind: "PATCH",
    origin,
    fields: {
      scheduledAt,
      ...(from &&
        end && {
          scheduledEndTime: new Date(
            end.getTime() + scheduledAt.getTime() - from.getTime(),
          ),
        }),
    },
  });
  // Device tickets still on the old time move with it. The calendar shows a
  // device on its own only when its time differs from its work order's.
  for (const device of devices) {
    // Checked again under its lock: a device moved since the read above keeps
    // the time it was given.
    await lockEntity(tx, "WORK_ORDER", device.id);
    const isOnOldTime = await tx.workOrderTicket.findFirst({
      where: { id: device.id, scheduledAt: from },
      select: { id: true },
    });
    if (!isOnOldTime) continue;
    await applyObservation(tx, {
      entityType: "WORK_ORDER",
      entityId: device.id,
      kind: "PATCH",
      origin: ruleOrigin(actorUserId),
      fields: { scheduledAt },
    });
  }
}
