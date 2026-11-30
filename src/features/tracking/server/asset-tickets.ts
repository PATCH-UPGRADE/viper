import "server-only";
import { TRPCError } from "@trpc/server";
import {
  type AssetNameSource,
  assetNameSelect,
  getAssetDisplayName,
} from "@/features/assets/utils";
import { assetsForMatchings } from "@/features/work-orders/server/drafts";
import { lockedFieldsFor } from "@/features/work-orders/server/push-edit";
import type { Priority, TicketCategory } from "@/generated/prisma";
import { TicketStatus } from "@/generated/prisma";
import type { TransactionClient } from "@/lib/db";
import { ruleOrigin } from "@/lib/provenance/origin";
import type {
  ObservationOrigin,
  ProvenanceTransaction,
} from "@/lib/provenance/types";
import {
  applyObservation,
  createWithObservation,
  deleteWithObservation,
  lockEntity,
} from "@/lib/provenance/write";
import { recordAssetActivity } from "./activities";
import { patchTicketSets } from "./ticket-sets";

// Each asset costs about six sequential queries inside the transaction that
// creates its sub-ticket: tens of milliseconds per query on hosted Postgres, so
// 50 assets can pass Prisma's five-second default.
export const CREATE_TRANSACTION_TIMEOUT_MS = 20_000;

interface ParentFields {
  summary: string;
  body: string | null;
  category: TicketCategory;
  priority: Priority;
  creatorId: string | null;
  scheduledAt: Date | null;
  sourceLabel: string | null;
  isDraft: boolean;
}

/**
 * The parent columns a child copies. A caller that creates N children reads
 * these once and passes them down.
 */
export const parentFieldsSelect = {
  summary: true,
  body: true,
  category: true,
  priority: true,
  creatorId: true,
  scheduledAt: true,
  sourceLabel: true,
  isDraft: true,
} as const;

export interface ExternalMappingInput {
  integrationId: string;
  externalId: string;
  lastSynced: Date;
}

/**
 * Record where a ticket lives on a vendor platform. A ticket has at most one
 * mapping, so this is idempotent on the ticket: a retry refreshes the row
 * rather than failing on the unique constraint.
 */
export async function attachExternalMapping(
  tx: TransactionClient,
  ticketId: string,
  mapping: ExternalMappingInput,
): Promise<void> {
  await tx.externalWorkOrderMapping.upsert({
    where: { itemId: ticketId },
    update: {
      integrationId: mapping.integrationId,
      externalId: mapping.externalId,
      lastSynced: mapping.lastSynced,
    },
    create: { itemId: ticketId, ...mapping },
  });
}

// Creates the dedicated per-asset child ticket for parentTicketId + assetId
// (copying summary/body/category/etc. from the parent) and its AssetTicket
// join row. Idempotent: returns the existing child ticket id if one already
// exists for this (parentTicketId, assetId) pair instead of creating another.
//
// The child gets its own CREATE. A child of a draft is a draft, so it gets
// none until it is promoted. A parent created with its children states them in
// its own CREATE. Attaching to a parent that exists is a PATCH of its `assets`,
// so the caller runs this inside `patchTicketSets`.
export async function createAssetTicket(
  tx: ProvenanceTransaction,
  params: {
    parentTicketId: string;
    assetId: string;
    origin: ObservationOrigin;
    /** For TicketActivity, until PR 12 drops it. */
    actorId: string;
    /**
     * The parent's copied fields and the asset's labels, when the caller has
     * already read them. Creating N children otherwise re-reads the same parent
     * row N times, inside the caller's transaction.
     */
    parent?: ParentFields;
    asset?: AssetNameSource;
  },
): Promise<string> {
  const { parentTicketId, assetId, origin, actorId } = params;

  const existing = await tx.assetTicket.findUnique({
    where: { parentTicketId_assetId: { parentTicketId, assetId } },
    select: { ticketId: true },
  });
  if (existing) return existing.ticketId;

  const [parent, asset] = await Promise.all([
    params.parent ??
      tx.workOrderTicket.findUniqueOrThrow({
        where: { id: parentTicketId },
        select: parentFieldsSelect,
      }),
    params.asset ??
      tx.asset.findUniqueOrThrow({
        where: { id: assetId },
        select: assetNameSelect,
      }),
  ]);

  const fields = {
    summary: `${parent.summary} — ${getAssetDisplayName(asset)}`,
    body: parent.body,
    category: parent.category,
    priority: parent.priority,
    scheduledAt: parent.scheduledAt,
  };
  const child = await createWithObservation(
    tx,
    { entityType: "WORK_ORDER", fields, origin },
    (raw) =>
      raw.workOrderTicket.create({
        data: {
          ...fields,
          sourceLabel: parent.sourceLabel,
          // A child is as visible as its parent. A child of a draft that stayed
          // visible would put an unapproved proposal on the asset's work orders.
          isDraft: parent.isDraft,
          ...(parent.creatorId && {
            creator: { connect: { id: parent.creatorId } },
          }),
          parent: { connect: { id: parentTicketId } },
          ticket: { create: { assetId, parentTicketId } },
        },
        select: { id: true },
      }),
  );

  await recordAssetActivity(
    tx,
    parentTicketId,
    actorId,
    assetId,
    "attached",
    asset,
  );

  return child.id;
}

/**
 * One child ticket per asset, for a parent the caller already holds. An asset
 * given as an id is read inside the transaction; one given with its labels is
 * not. An asset listed twice gets one child.
 */
export async function createAssetTickets(
  tx: ProvenanceTransaction,
  params: {
    parentTicketId: string;
    parent: ParentFields;
    assets: ReadonlyArray<string | (AssetNameSource & { id: string })>;
    origin: ObservationOrigin;
    actorId: string;
  },
): Promise<void> {
  const { parentTicketId, parent, origin, actorId } = params;
  const attachedAssetIds = new Set<string>();
  for (const asset of params.assets) {
    const assetId = typeof asset === "string" ? asset : asset.id;
    if (attachedAssetIds.has(assetId)) continue;
    attachedAssetIds.add(assetId);

    await createAssetTicket(tx, {
      parentTicketId,
      assetId,
      origin,
      actorId,
      parent,
      asset: typeof asset === "string" ? undefined : asset,
    });
  }
}

// Given an array of DeviceGroupMatching ids, finds every asset whose device
// group matches at least one of them and creates an AssetTicket for each,
// parented to parentTicketId, which exists: one PATCH of its `assets` covers
// them all.
export async function attachMatchingAssets(
  tx: ProvenanceTransaction,
  params: {
    parentTicketId: string;
    matchingIds: string[];
    origin: ObservationOrigin;
    actorId: string;
  },
): Promise<void> {
  const { parentTicketId, matchingIds, origin, actorId } = params;
  if (matchingIds.length === 0) return;

  const assets = await assetsForMatchings(tx, matchingIds);

  // Read once for the whole fan-out. Every child copies the same parent, so
  // leaving this to createAssetTicket would re-read it for each asset.
  const parent = await tx.workOrderTicket.findUniqueOrThrow({
    where: { id: parentTicketId },
    select: parentFieldsSelect,
  });

  await patchTicketSets(
    tx,
    { ticketIds: [parentTicketId], set: "assets", origin },
    () =>
      createAssetTickets(tx, {
        parentTicketId,
        parent,
        assets,
        origin,
        actorId,
      }),
  );
}

/**
 * Deletes an asset's sub-ticket: its TOMBSTONE, and a PATCH of its parent's
 * `assets`, whose lock comes first.
 */
export async function deleteAssetTicket(
  tx: ProvenanceTransaction,
  params: {
    parentTicketId: string;
    ticketId: string;
    origin: ObservationOrigin;
  },
): Promise<void> {
  const { parentTicketId, ticketId, origin } = params;
  await patchTicketSets(
    tx,
    { ticketIds: [parentTicketId], set: "assets", origin },
    () =>
      deleteWithObservation(
        tx,
        { entityType: "WORK_ORDER", entityId: ticketId, origin },
        (raw) =>
          raw.workOrderTicket.delete({
            where: { id: ticketId },
            select: { id: true },
          }),
      ),
  );
}

/**
 * Locks a ticket and every ticket above it, the root first. Other writes lock
 * a parent before its children, so a write that can go on to change an
 * ancestor, like the Done cascade, takes those locks first too. Locking the
 * child first would deadlock with a detach that holds the parent.
 *
 * The chain is read again once it is locked: a move needs the lock of the
 * parent it leaves, so a chain that reads the same after locking stays put.
 * The ticket's own move is the exception until it is locked: with no parent it
 * leaves none, so it can go under one between the last read and its lock. Once
 * it is locked its chain can't change, so it is read a last time, and a parent
 * that is new throws CONFLICT, since locking it now would lock it after its
 * child.
 */
export async function lockWithAncestors(
  tx: ProvenanceTransaction,
  ticketId: string,
): Promise<void> {
  const locked = new Set<string>();
  for (;;) {
    const unlocked = (await ancestorsOf(tx, ticketId)).filter(
      (id) => !locked.has(id),
    );
    if (unlocked.length === 0) break;
    for (const id of unlocked) {
      await lockEntity(tx, "WORK_ORDER", id);
      locked.add(id);
    }
  }
  await lockEntity(tx, "WORK_ORDER", ticketId);
  const chain = await ancestorsOf(tx, ticketId);
  if (chain.some((id) => !locked.has(id))) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "The ticket was moved by another change. Try again.",
    });
  }
}

/** The tickets above a ticket, the root first. */
async function ancestorsOf(
  tx: ProvenanceTransaction,
  ticketId: string,
): Promise<string[]> {
  const chain: string[] = [];
  let id: string | null = ticketId;
  while (id) {
    const ticket: { parentId: string | null } | null =
      await tx.workOrderTicket.findUnique({
        where: { id },
        select: { parentId: true },
      });
    id = ticket?.parentId ?? null;
    // A cycle can't be written, but a read must not loop on one.
    if (id === null || id === ticketId || chain.includes(id)) break;
    chain.unshift(id);
  }
  return chain;
}

// Walks up the ticket's parent chain: if every child of the parent is now
// Done, marks the parent Done too and recurses, so a whole tree of per-asset
// tickets completes as its last asset does. A rule that acts for the user who
// finished the child. Lock the chain with lockWithAncestors before the child
// changes, so the children read here can't change before the parent's PATCH.
export async function cascadeDoneStatus(
  tx: ProvenanceTransaction,
  ticketId: string,
  actorId: string,
): Promise<void> {
  const ticket = await tx.workOrderTicket.findUnique({
    where: { id: ticketId },
    select: {
      parentId: true,
      parent: {
        select: {
          status: true,
          children: { select: { status: true } },
          externalMapping: {
            select: { integration: { select: { name: true, platform: true } } },
          },
        },
      },
    },
  });
  if (!ticket?.parentId || !ticket.parent) return;
  if (ticket.parent.status === TicketStatus.DONE) return;
  // VIPER cannot send this status to a platform that owns it, so the two would
  // disagree.
  const statusIsLocked = lockedFieldsFor(ticket.parent.externalMapping).some(
    (lock) => lock.field === "status",
  );
  if (statusIsLocked) return;

  const allDone = ticket.parent.children.every(
    (c) => c.status === TicketStatus.DONE,
  );
  if (!allDone) return;

  const cause = "all-child-tickets-done";
  const changed = await applyObservation(tx, {
    entityType: "WORK_ORDER",
    entityId: ticket.parentId,
    kind: "PATCH",
    origin: ruleOrigin(actorId),
    fields: { status: TicketStatus.DONE },
    reason: cause,
  });
  if (!changed) return;
  await tx.ticketActivity.create({
    data: {
      ticketId: ticket.parentId,
      userId: actorId,
      type: "STATUS_CHANGED",
      data: { from: ticket.parent.status, to: TicketStatus.DONE, cause },
    },
  });

  await cascadeDoneStatus(tx, ticket.parentId, actorId);
}
