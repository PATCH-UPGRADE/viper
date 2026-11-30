import "server-only";
import { TRPCError } from "@trpc/server";
import type { RawTransactionClient } from "@/lib/db";
import type { SetName } from "@/lib/provenance/entities";
import type {
  ObservationOrigin,
  ProvenanceTransaction,
} from "@/lib/provenance/types";
import { applyObservation, updateIgnoredFields } from "@/lib/provenance/write";

/**
 * A PATCH of one set on each ticket, for a change that touches all of them,
 * like a link. `write` changes the set's rows once, inside every PATCH, so each
 * ticket reads its set before and after it. The tickets are locked in id order,
 * so two writes to the same tickets can't deadlock.
 */
export async function patchTicketSets(
  tx: ProvenanceTransaction,
  params: {
    ticketIds: readonly string[];
    set: SetName<"WORK_ORDER">;
    origin: ObservationOrigin;
    reason?: string | null;
  },
  write: (raw: RawTransactionClient) => Promise<unknown>,
): Promise<void> {
  const [first, ...rest] = [...new Set(params.ticketIds)].sort();
  if (first === undefined) throw new Error("No ticket to patch");
  await applyObservation(tx, {
    entityType: "WORK_ORDER",
    entityId: first,
    kind: "PATCH",
    origin: params.origin,
    reason: params.reason ?? undefined,
    fields: {},
    sets: {
      names: [params.set],
      write:
        rest.length === 0
          ? write
          : () => patchTicketSets(tx, { ...params, ticketIds: rest }, write),
    },
  });
}

// Canonical (A < B) ordering so the link table's unique index is
// direction-agnostic.
export const orderTicketPair = (
  x: string,
  y: string,
): { ticketAId: string; ticketBId: string } =>
  x < y ? { ticketAId: x, ticketBId: y } : { ticketAId: y, ticketBId: x };

/**
 * Links two tickets. Each gets a PATCH of its `links`, with the link's reason.
 * Returns the link's id.
 */
export async function linkTickets(
  tx: ProvenanceTransaction,
  params: {
    ticketIds: readonly [string, string];
    reason: string | null;
    origin: ObservationOrigin;
  },
): Promise<string> {
  const { ticketIds, reason, origin } = params;
  let linkId = "";
  await patchTicketSets(
    tx,
    { ticketIds, set: "links", origin, reason },
    async (raw) => {
      ({ id: linkId } = await raw.workOrderTicketLink.create({
        data: { ...orderTicketPair(...ticketIds), reason },
        select: { id: true },
      }));
    },
  );
  return linkId;
}

/**
 * Unlinks two tickets. Each gets a PATCH of its `links`, with the reason of
 * the link, which this deletes.
 */
export async function unlinkTickets(
  tx: ProvenanceTransaction,
  params: {
    link: {
      id: string;
      ticketAId: string;
      ticketBId: string;
      reason: string | null;
    };
    origin: ObservationOrigin;
  },
): Promise<void> {
  const { link, origin } = params;
  await patchTicketSets(
    tx,
    {
      ticketIds: [link.ticketAId, link.ticketBId],
      set: "links",
      origin,
      reason: link.reason,
    },
    (raw) => raw.workOrderTicketLink.delete({ where: { id: link.id } }),
  );
}

/**
 * Moves a ticket from one parent to another, or to or from none with null.
 * Each parent gets a PATCH of its `children`. Throws CONFLICT when the ticket
 * isn't under `from` anymore, because another write moved it first.
 */
export async function moveChild(
  tx: ProvenanceTransaction,
  params: {
    childId: string;
    from: string | null;
    to: string | null;
    origin: ObservationOrigin;
  },
): Promise<void> {
  const { childId, from, to, origin } = params;
  if (from === to) return;
  const parents = [from, to].filter((id) => id !== null);
  await patchTicketSets(
    tx,
    { ticketIds: parents, set: "children", origin },
    async () => {
      // The child's parentId is ignored: the parents' sets track it.
      const moved = await updateIgnoredFields(
        tx,
        "WORK_ORDER",
        { id: childId, parentId: from },
        { parentId: to },
      );
      if (moved === 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "The ticket was moved by another change. Try again.",
        });
      }
    },
  );
}
