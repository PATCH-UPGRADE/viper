import "server-only";
import type { Prisma } from "@/generated/prisma";
import { ruleOrigin } from "@/lib/provenance/origin";
import type {
  ObservationOrigin,
  ProvenanceTransaction,
} from "@/lib/provenance/types";
import { applyObservation, lockEntity } from "@/lib/provenance/write";
import { effectiveScheduledAt, parentValuesSelect } from "../types";

/**
 * Clears the end of each device ticket that the new start of its work order
 * makes invalid. A device ticket with no start of its own is on its work
 * order's start, so a move of that start can pass an end that the device has.
 * This is the `cleared` rule of the ticket, applied to the devices that share
 * the start. The device's start stays null. A device with a start of its own
 * is not changed.
 *
 * Call it after the work order's start changed, with the work order locked.
 * Each device is locked after it, in id order.
 */
export async function clearStaleDeviceEnds(
  tx: ProvenanceTransaction,
  params: {
    ticketId: string;
    /** The work order's new start. */
    scheduledAt: Date | null;
    /** The user whose edit moved the start. */
    actorUserId: string;
  },
): Promise<void> {
  const { ticketId, scheduledAt, actorUserId } = params;
  const stale = {
    ticket: { parentTicketId: ticketId },
    scheduledAt: null,
    scheduledEndTime: scheduledAt ? { lte: scheduledAt } : { not: null },
  } satisfies Prisma.WorkOrderTicketWhereInput;
  const devices = await tx.workOrderTicket.findMany({
    where: stale,
    select: { id: true },
    orderBy: { id: "asc" },
  });
  for (const device of devices) {
    await lockEntity(tx, "WORK_ORDER", device.id);
    // Checked again under its lock: an edit since the read above can give the
    // device a start or a new end.
    const isStale = await tx.workOrderTicket.findFirst({
      where: { ...stale, id: device.id },
      select: { id: true },
    });
    if (!isStale) continue;
    await applyObservation(tx, {
      entityType: "WORK_ORDER",
      entityId: device.id,
      kind: "PATCH",
      origin: ruleOrigin(actorUserId),
      fields: { scheduledEndTime: null },
    });
  }
}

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
  // Locked before the read, so the end moves from the time the ticket has.
  await lockEntity(tx, "WORK_ORDER", ticketId);
  const ticket = await tx.workOrderTicket.findUniqueOrThrow({
    where: { id: ticketId },
    select: {
      scheduledAt: true,
      scheduledEndTime: true,
      ...parentValuesSelect,
    },
  });
  // A device ticket with no time of its own moves from its work order's time.
  const from = effectiveScheduledAt(ticket);
  const end = ticket.scheduledEndTime;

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
  await clearStaleDeviceEnds(tx, { ticketId, scheduledAt, actorUserId });
}
