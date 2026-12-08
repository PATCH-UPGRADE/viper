import "server-only";
import type {
  ObservationOrigin,
  ProvenanceTransaction,
} from "@/lib/provenance/types";
import { applyObservation, lockEntity } from "@/lib/provenance/write";
import { effectiveScheduledAt, parentValuesSelect } from "../types";

// VW-556 will also update the time on the external platform from here.
export async function applyReschedule(
  tx: ProvenanceTransaction,
  params: {
    ticketId: string;
    scheduledAt: Date;
    /** Whoever approved the request. */
    origin: ObservationOrigin;
  },
): Promise<void> {
  const { ticketId, scheduledAt, origin } = params;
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
}
