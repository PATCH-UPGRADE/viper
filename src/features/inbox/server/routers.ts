import "server-only";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { fetchUtilizationGrids } from "@/features/assets/server/utilization";
import {
  AffectedStatus,
  MatchFeedbackTargetType,
  NotificationType,
  Priority,
  type Prisma,
} from "@/generated/prisma";
import { requestNoteAction } from "@/inngest/functions/notes-action";
import prisma from "@/lib/db";
import {
  deviceIdentitySelect,
  matchingAppliesToDevice,
  unknownVersionAssetWhere,
} from "@/lib/device-matching";
import {
  effectiveStatus,
  pickAffectedPerVulnerability,
} from "@/lib/issue-resolution";
import {
  buildPaginationMeta,
  createPaginatedResponse,
  paginationInputSchema,
} from "@/lib/pagination";
import { requestOrigin } from "@/lib/provenance/origin";
import { readHistory } from "@/lib/provenance/read";
import { applyObservation } from "@/lib/provenance/write";
import {
  assetWhereForMatchings,
  buildUpdatedAtFilter,
  findStrictMatchingIdsForDevice,
  resolvedAssetCount,
} from "@/lib/router-utils";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";
import { requireExistence } from "@/trpc/middleware";
import {
  deviceGroupMappingInclude,
  type MatchingWithLabels,
  notificationDetailInclude,
  notificationInclude,
  type ResolvedDeviceGroupAsset,
  readReceiptSelect,
} from "../types";
import {
  AFFECTED_BUCKETS,
  type AffectedBucket,
  addDirectAssets,
  buildAffectedAssetsSummary,
  computeMatchingBuckets,
  type DirectAssetInput,
  type MatchingBucketGroup,
  type MatchingBucketResult,
  notesForBucket,
} from "./affected-assets";
import { visibleToUser } from "./inventory-match";
import {
  linked,
  linkedAssetSourcesSelect,
  notificationWhereForAsset,
  notificationWhereForVulnerability,
  payloadLinks,
  rejectLinkedMapping,
} from "./source-links";

type MatchingIdentity = {
  manufacturerId: string;
  productId: string | null;
  versionId: string | null;
  versionRange: string | null;
};

/**
 * Per-matching inputs needed to bucket its assets: the matching-level Issue
 * status per vuln, the asset-level override Issues that belong to this matching,
 * and whether it is linked to the notification.
 */
type AffectedMatchingContext = {
  matchingId: string;
  mappingId: string | null;
  deviceGroupMatching: MatchingWithLabels;
  matchingStatusByVuln: Record<string, AffectedStatus>;
  matchingNotesByVuln: Record<string, string>; // issue statusNotes
  overrides: {
    assetId: string;
    statusByVuln: Record<string, AffectedStatus>;
    notesByVuln: Record<string, string>; // issue statusNotes
  }[];
  isNotificationLinked: boolean;
  // ^true if a source record of the notification maps this matching
};

export const NOTIFICATION_SORT_FIELDS = new Set([
  "priority",
  "updatedAt",
  "createdAt",
]);

/** The `sort` documentation for notifications.getMany, shared with the agent catalog. */
export const NOTIFICATION_SORT_DESCRIPTION = `Comma-separated sort fields, with "-" in front of a field for descending. Fields: ${[...NOTIFICATION_SORT_FIELDS].join(", ")}. priority sorts in enum order, so ascending puts Critical first and Unsorted last. With no sort, the newest update comes first. Unknown fields are ignored.`;

function getSortValue(segment: string): "asc" | "desc" {
  return segment.startsWith("-") ? "desc" : "asc";
}

const createSearchFilter = (search: string) => {
  if (!search) return {};
  const insensitive = { contains: search, mode: "insensitive" as const };
  return {
    OR: [{ title: insensitive }, { summary: insensitive }],
  };
};

const affectedAssetRowSelect = {
  id: true,
  ip: true,
  hostname: true,
  serialNumber: true,
  location: true,
  status: true,
  manufacturerId: true,
  productId: true,
  versionStatus: true,
  version: { select: { canonicalName: true } },
} satisfies Prisma.AssetSelect;

const toAffectedAssetRow = (
  asset: Prisma.AssetGetPayload<{ select: typeof affectedAssetRowSelect }>,
): Omit<ResolvedDeviceGroupAsset, "statusNotes"> => ({
  ...asset,
  version: asset.version?.canonicalName ?? null,
});

async function unknownVersionAssetCount(
  matching: MatchingIdentity,
): Promise<number> {
  const where = unknownVersionAssetWhere(matching);
  if (!where) return 0;
  return prisma.asset.count({ where });
}

/**
 * Get all non-Fixed Issues that are associated with vulnerabilities from this notification
 * Sort issues into DGM issues, and asset issues
 * Build displayMatchings, DGM's that are linked to notification union DGM's found via issues
 * statusByMatching links {DGM.id -> {vuln.id -> status}}
 * Get all DGM's of the Issue assets to know where to exclude them
 */
async function buildMatchingContexts(
  notifMatchings: { id: string; deviceGroupMatching: MatchingWithLabels }[],
  vulnIds: string[],
): Promise<AffectedMatchingContext[]> {
  const rows =
    vulnIds.length === 0
      ? []
      : await prisma.affected.findMany({
          where: {
            vulnerabilityId: { in: vulnIds },
          },
          select: {
            id: true,
            vulnerabilityId: true,
            status: true,
            deviceGroupMatching: {
              include: { manufacturer: true, product: true, version: true },
            },
            issue: {
              select: {
                status: true,
                statusNotes: true,
                assets: {
                  select: { assetId: true, status: true, statusNotes: true },
                },
              },
            },
          },
        });

  const matchingStatus = (row: (typeof rows)[number]) =>
    effectiveStatus(row.status, row.issue?.status ?? null, undefined);

  // Matching-level FIXED issues are dropped here (bucketing assumes FIXED is
  // filtered upstream); asset-level FIXED overrides are kept so a fixed asset
  // is excluded from its matching's default bucket.
  const matchingLevelRows = rows.filter(
    (row) => matchingStatus(row) !== AffectedStatus.FIXED,
  );

  // Display matchings: notification-linked `union` issue-referenced.
  const displayMatchings = new Map<
    string,
    { mappingId: string | null; deviceGroupMatching: MatchingWithLabels }
  >();
  for (const m of notifMatchings) {
    if (!displayMatchings.has(m.deviceGroupMatching.id)) {
      displayMatchings.set(m.deviceGroupMatching.id, {
        mappingId: m.id,
        deviceGroupMatching: m.deviceGroupMatching,
      });
    }
  }

  for (const row of matchingLevelRows) {
    if (!displayMatchings.has(row.deviceGroupMatching.id)) {
      displayMatchings.set(row.deviceGroupMatching.id, {
        mappingId: null,

        deviceGroupMatching: row.deviceGroupMatching,
      });
    }
  }

  // Matching-level status (and notes) per (matching, vuln).
  const statusByMatching = new Map<string, Record<string, AffectedStatus>>();
  const notesByMatching = new Map<string, Record<string, string>>();
  for (const row of matchingLevelRows) {
    const mid = row.deviceGroupMatching.id as string;
    const rec = statusByMatching.get(mid) ?? {};
    rec[row.vulnerabilityId] = matchingStatus(row);
    statusByMatching.set(mid, rec);
    if (row.issue?.statusNotes) {
      const notes = notesByMatching.get(mid) ?? {};
      notes[row.vulnerabilityId] = row.issue.statusNotes;
      notesByMatching.set(mid, notes);
    }
  }

  // Asset-level override status (and notes) per (asset, vuln).

  const overrideNotesByAsset = new Map<string, Record<string, string>>();
  for (const row of rows) {
    for (const exception of row.issue?.assets ?? []) {
      const notes = overrideNotesByAsset.get(exception.assetId) ?? {};
      if (exception.statusNotes) {
        notes[row.vulnerabilityId] = exception.statusNotes;
      }
      overrideNotesByAsset.set(exception.assetId, notes);
    }
  }

  // Fetch the few override assets' device identity to assign them to matchings.
  // NOTE: to be efficient, assumes |assetLevelIssues.length| is small
  // Possible TODO in the future here...
  const overrideAssetIds = [...overrideNotesByAsset.keys()];
  const overrideAssets =
    overrideAssetIds.length === 0
      ? []
      : await prisma.asset.findMany({
          where: { id: { in: overrideAssetIds } },
          select: deviceIdentitySelect,
        });
  const overrideByAsset = new Map<string, Record<string, AffectedStatus>>();
  for (const asset of overrideAssets) {
    const applicable = rows.filter((row) =>
      matchingAppliesToDevice(row.deviceGroupMatching, asset),
    );
    const rec: Record<string, AffectedStatus> = {};
    for (const row of pickAffectedPerVulnerability(applicable)) {
      const exception = row.issue?.assets.find((a) => a.assetId === asset.id);
      rec[row.vulnerabilityId] = effectiveStatus(
        row.status,
        row.issue?.status ?? null,
        exception,
      );
    }
    overrideByAsset.set(asset.id, rec);
  }
  const contexts: AffectedMatchingContext[] = [];
  for (const [
    matchingId,
    { mappingId, deviceGroupMatching },
  ] of displayMatchings) {
    const overrides = overrideAssets
      .filter((a) => matchingAppliesToDevice(deviceGroupMatching, a))
      .map((a) => ({
        assetId: a.id,
        statusByVuln: overrideByAsset.get(a.id) ?? {},
        notesByVuln: overrideNotesByAsset.get(a.id) ?? {},
      }));
    contexts.push({
      matchingId,
      mappingId,
      deviceGroupMatching,
      matchingStatusByVuln: statusByMatching.get(matchingId) ?? {},
      matchingNotesByVuln: notesByMatching.get(matchingId) ?? {},
      overrides,
      isNotificationLinked: mappingId !== null,
    });
  }
  return contexts;
}

/**
 * The assets that one bucket of a matching lists. `matchedWhere` is
 * `assetWhereForMatchings` for the matching.
 */
function bucketAssetWhere(
  matching: MatchingIdentity,
  matchedWhere: Prisma.AssetWhereInput,
  bucket: AffectedBucket,
  { filter }: MatchingBucketResult,
): Prisma.AssetWhereInput {
  const idFilter =
    filter.kind === "only"
      ? { in: filter.assetIds }
      : filter.excludedAssetIds.length > 0
        ? { notIn: filter.excludedAssetIds }
        : undefined;
  const matched: Prisma.AssetWhereInput = {
    AND: [matchedWhere, ...(idFilter ? [{ id: idFilter }] : [])],
  };
  const unknownWhere = unknownVersionAssetWhere(matching);
  return bucket === "UNDER_INVESTIGATION" && unknownWhere
    ? { OR: [matched, unknownWhere] }
    : matched;
}

/**
 * The assets that the sources name themselves, with their own issues. An asset
 * that a bucket of a matching already lists (`listedWheres`) is left out, so
 * the tab shows it once, below that matching.
 */
async function loadDirectAssets(
  assetMappings: { id: string; assetId: string }[],
  listedWheres: Prisma.AssetWhereInput[],
  vulnIds: string[],
): Promise<DirectAssetInput[]> {
  if (assetMappings.length === 0) return [];
  const mappingIdByAsset = new Map(assetMappings.map((m) => [m.assetId, m.id]));
  const named = { id: { in: [...mappingIdByAsset.keys()] } };

  // The listed assets are read as a positive filter and subtracted in memory.
  // A `NOT` in SQL also drops an asset whose manufacturer or product is null.
  const [listed, assets] = await Promise.all([
    prisma.asset.findMany({
      where: { ...named, OR: listedWheres },
      select: { id: true },
    }),
    prisma.asset.findMany({
      where: named,
      select: {
        ...affectedAssetRowSelect,
        manufacturer: true,
        product: true,
        issueAssets: {
          where: { issue: { affected: { vulnerabilityId: { in: vulnIds } } } },
          select: {
            status: true,
            statusNotes: true,

            issue: {
              select: { status: true, affected: { select: { status: true } } },
            },
          },
        },
      },
      orderBy: { id: "asc" },
    }),
  ]);
  const listedIds = new Set(listed.map((a) => a.id));

  return assets
    .filter((asset) => !listedIds.has(asset.id))
    .map(({ manufacturer, product, issueAssets, ...asset }) => ({
      asset: {
        ...toAffectedAssetRow(asset),
        mappingId: mappingIdByAsset.get(asset.id) as string,
      },
      manufacturer,
      product,
      issues: issueAssets.map((exception) => ({
        status: effectiveStatus(
          exception.issue.affected.status,
          exception.issue.status,
          exception,
        ),
        statusNotes: exception.statusNotes,
      })),
    }));
}

/**
 * The `where` clauses that keep the notifications linked to one asset or one
 * vulnerability, after rejections. The asset filter needs the asset's identity
 * to resolve the matchings that apply to it.
 */
async function linkedEntityFilters(input: {
  assetId?: string;
  vulnerabilityId?: string;
}): Promise<Prisma.NotificationWhereInput[]> {
  const filters: Prisma.NotificationWhereInput[] = [];
  if (input.vulnerabilityId) {
    filters.push(notificationWhereForVulnerability(input.vulnerabilityId));
  }
  if (input.assetId) {
    const asset = requireExistence(
      await prisma.asset.findUnique({
        where: { id: input.assetId },
        select: deviceIdentitySelect,
      }),
      "Asset",
    );
    filters.push(
      notificationWhereForAsset(
        asset.id,
        await findStrictMatchingIdsForDevice(asset),
      ),
    );
  }
  return filters;
}

export const notificationsRouter = createTRPCRouter({
  getMany: protectedProcedure
    .input(
      paginationInputSchema.extend({
        sort: z.string().default("").describe(NOTIFICATION_SORT_DESCRIPTION),
        priority: z.array(z.nativeEnum(Priority)).default([]),
        type: z.array(z.nativeEnum(NotificationType)).default([]),
        assetId: z.string().optional(),
        vulnerabilityId: z.string().optional(),
        // The asset count of a matching costs one query per matching. A list
        // that does not show the Assets column turns it off.
        withAssetCounts: z.boolean().default(true),
      }),
    )
    .query(async ({ input, ctx }) => {
      const { search, sort, priority, type, withAssetCounts } = input;

      const where: Prisma.NotificationWhereInput = {
        AND: [
          createSearchFilter(search),
          priority.length > 0 ? { priority: { in: priority } } : {},
          type.length > 0 ? { type: { in: type } } : {},
          buildUpdatedAtFilter(input),
          ...(await linkedEntityFilters(input)),
          visibleToUser(ctx.auth.user.id),
        ],
      };

      const sortClauses = sort
        ? sort.split(",").flatMap((s) => {
            const field = s.replace("-", "");
            if (!NOTIFICATION_SORT_FIELDS.has(field)) return [];
            return [{ [field]: getSortValue(s) }];
          })
        : [];

      const totalCount = await prisma.notification.count({ where });
      const meta = buildPaginationMeta(input, totalCount);

      const notifications = await prisma.notification.findMany({
        skip: meta.skip,
        take: meta.take,
        where,
        include: {
          ...notificationInclude,
          reads: {
            where: { userId: ctx.auth.user.id },
            select: { id: true },
          },
        },
        orderBy:
          sortClauses.length > 0
            ? [...sortClauses, { updatedAt: "desc" }]
            : { updatedAt: "desc" },
      });

      const items = await Promise.all(
        notifications.map(async (n) => ({
          ...n,
          sourceLinks: payloadLinks(n.sourceLinks),
          deviceGroupsMatchings: await Promise.all(
            linked(n.sourceLinks, "deviceGroupMatchings").map(async (m) => ({
              ...m,
              assetCount: withAssetCounts
                ? await resolvedAssetCount(m.deviceGroupMatching)
                : null,
            })),
          ),
        })),
      );

      return createPaginatedResponse(items, meta);
    }),

  getOne: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input, ctx }) => {
      const [notification, history, readReceipts] = await Promise.all([
        prisma.notification.findUnique({
          where: { id: input.id },
          include: {
            ...notificationDetailInclude,
            reads: {
              where: { userId: ctx.auth.user.id },
              select: { id: true },
            },
          },
        }),
        readHistory(prisma, "NOTIFICATION", input.id),
        prisma.notificationRead.findMany({
          where: { notificationId: input.id },
          orderBy: { readAt: "desc" },
          select: readReceiptSelect,
        }),
      ]);

      if (!notification) {
        throw new TRPCError({ code: "NOT_FOUND" });
      }

      const notifMatchings = linked(
        notification.sourceLinks,
        "deviceGroupMatchings",
      );
      const vulnerabilities = linked(
        notification.sourceLinks,
        "vulnerabilities",
      );
      const vulnIds = vulnerabilities.map((v) => v.vulnerabilityId);

      const contexts = await buildMatchingContexts(
        notifMatchings.map((m) => ({
          id: m.id,
          deviceGroupMatching: m.deviceGroupMatching,
        })),
        vulnIds,
      );

      // One COUNT per display matching
      const countByMatchingId = new Map<string, number>();
      const unknownCountByMatchingId = new Map<string, number>();
      const matchedWhereById = new Map<string, Prisma.AssetWhereInput>();

      await Promise.all(
        contexts.map(async (c) => {
          const matchedWhere = await assetWhereForMatchings([
            c.deviceGroupMatching,
          ]);
          const [count, unknownCount] = await Promise.all([
            prisma.asset.count({ where: matchedWhere }),
            unknownVersionAssetCount(c.deviceGroupMatching),
          ]);
          matchedWhereById.set(c.matchingId, matchedWhere);
          countByMatchingId.set(c.matchingId, count);
          unknownCountByMatchingId.set(c.matchingId, unknownCount);
        }),
      );

      const groups: MatchingBucketGroup[] = contexts.map((c) => ({
        mappingId: c.mappingId,
        deviceGroupMatching: c.deviceGroupMatching,
        statusByVuln: c.matchingStatusByVuln,
        notesByVuln: c.matchingNotesByVuln,
        buckets: computeMatchingBuckets({
          matchingStatusByVuln: c.matchingStatusByVuln,
          overrides: c.overrides,
          totalAssetCount: countByMatchingId.get(c.matchingId) ?? 0,
          isNotificationLinked: c.isNotificationLinked,
          unknownVersionAssetCount:
            unknownCountByMatchingId.get(c.matchingId) ?? 0,
        }),
      }));
      const affectedAssets = buildAffectedAssetsSummary(groups);
      const listedWheres = groups.flatMap((group) =>
        AFFECTED_BUCKETS.flatMap((bucket) => {
          const result = group.buckets[bucket];
          const { id } = group.deviceGroupMatching;
          const matchedWhere = matchedWhereById.get(id);
          return result && matchedWhere
            ? [
                bucketAssetWhere(
                  group.deviceGroupMatching,
                  matchedWhere,
                  bucket,
                  result,
                ),
              ]
            : [];
        }),
      );
      addDirectAssets(
        affectedAssets,
        await loadDirectAssets(
          linked(notification.sourceLinks, "assets"),
          listedWheres,
          vulnIds,
        ),
      );

      const deviceGroupsMatchings = notifMatchings.map((m) => ({
        ...m,
        assetCount: countByMatchingId.get(m.deviceGroupMatching.id) ?? 0,
      }));

      return {
        ...notification,
        sourceLinks: payloadLinks(notification.sourceLinks),
        deviceGroupsMatchings,
        vulnerabilities,
        affectedAssets,
        history,
        readReceipts,
      };
    }),

  getAffectedAssetsPage: protectedProcedure
    .input(
      paginationInputSchema.extend({
        notificationId: z.string(),
        matchingId: z.string(),
        bucket: z.enum(AFFECTED_BUCKETS),
      }),
    )
    .query(async ({ input }) => {
      const { notificationId, matchingId, bucket } = input;

      const notification = await prisma.notification.findUnique({
        where: { id: notificationId },
        select: {
          sourceLinks: {
            select: {
              sourceRecord: {
                select: {
                  vulnerabilities: {
                    select: { vulnerabilityId: true, confidence: true },
                  },
                  deviceGroupMatchings: deviceGroupMappingInclude,
                },
              },
            },
          },
        },
      });
      if (!notification) {
        throw new TRPCError({ code: "NOT_FOUND" });
      }

      const emptyMeta = buildPaginationMeta(input, 0);
      const notifMatchings = linked(
        notification.sourceLinks,
        "deviceGroupMatchings",
      );
      const vulnIds = linked(notification.sourceLinks, "vulnerabilities").map(
        (v) => v.vulnerabilityId,
      );

      const contexts = await buildMatchingContexts(
        notifMatchings.map((m) => ({
          id: m.id,
          deviceGroupMatching: m.deviceGroupMatching,
        })),
        vulnIds,
      );
      const ctx = contexts.find((c) => c.matchingId === matchingId);
      if (!ctx) {
        return createPaginatedResponse<ResolvedDeviceGroupAsset>([], emptyMeta);
      }

      const matchedWhere = await assetWhereForMatchings([
        ctx.deviceGroupMatching,
      ]);
      const [totalAssetCount, unknownCount] = await Promise.all([
        prisma.asset.count({ where: matchedWhere }),
        unknownVersionAssetCount(ctx.deviceGroupMatching),
      ]);

      const buckets = computeMatchingBuckets({
        matchingStatusByVuln: ctx.matchingStatusByVuln,
        overrides: ctx.overrides,
        totalAssetCount,
        isNotificationLinked: ctx.isNotificationLinked,
        unknownVersionAssetCount: unknownCount,
      });
      const result = buckets[bucket];
      if (!result) {
        return createPaginatedResponse<ResolvedDeviceGroupAsset>([], emptyMeta);
      }

      const where = bucketAssetWhere(
        ctx.deviceGroupMatching,
        matchedWhere,
        bucket,
        result,
      );

      // Asset-level override notes for this matching, one joined string per asset.
      // Only keep notes whose vuln status maps to the bucket being paged, so an
      // asset shown in one bucket doesn't surface a note from another bucket.
      // TODO: Consider using a dict to separate these by vuln?
      const noteByAsset = new Map<string, string>();
      for (const o of ctx.overrides) {
        const note = notesForBucket(
          Object.entries(o.notesByVuln).map(([vulnId, statusNotes]) => ({
            status: o.statusByVuln[vulnId],
            statusNotes,
          })),
          bucket,
        );
        if (note) noteByAsset.set(o.assetId, note);
      }

      const totalCount = await prisma.asset.count({ where });
      const meta = buildPaginationMeta(input, totalCount);
      const assets = await prisma.asset.findMany({
        skip: meta.skip,
        take: meta.take,
        where,
        select: affectedAssetRowSelect,
        orderBy: { id: "asc" },
      });

      const items: ResolvedDeviceGroupAsset[] = assets.map((a) => ({
        ...toAffectedAssetRow(a),
        statusNotes: noteByAsset.get(a.id) ?? null,
      }));
      return createPaginatedResponse(items, meta);
    }),

  getAffectedAssetUtilization: protectedProcedure
    .input(z.object({ notificationId: z.string() }))
    .query(async ({ input }) => {
      const notification = await prisma.notification.findUnique({
        where: { id: input.notificationId },
        select: { sourceLinks: linkedAssetSourcesSelect },
      });
      if (!notification) throw new TRPCError({ code: "NOT_FOUND" });
      const matchings = linked(
        notification.sourceLinks,
        "deviceGroupMatchings",
      ).map((m) => m.deviceGroupMatching);
      const directAssetIds = linked(notification.sourceLinks, "assets").map(
        (m) => m.assetId,
      );

      if (matchings.length === 0 && directAssetIds.length === 0) {
        return { assets: [], totalAssetCount: 0 };
      }
      return fetchUtilizationGrids({
        OR: [
          await assetWhereForMatchings(matchings, { loose: true }),
          { id: { in: directAssetIds } },
        ],
      });
    }),

  markRead: protectedProcedure
    .input(z.object({ notificationId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      await prisma.notificationRead.upsert({
        where: {
          notificationId_userId: {
            notificationId: input.notificationId,
            userId: ctx.auth.user.id,
          },
        },
        update: {},
        create: {
          notificationId: input.notificationId,
          userId: ctx.auth.user.id,
        },
      });
    }),

  markMatchIncorrect: protectedProcedure
    .input(
      z.object({
        targetType: z.enum(MatchFeedbackTargetType),
        targetId: z.string(),
        notificationId: z.string(),
        comment: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const feedback = await prisma.$transaction(async (tx) => {
        await rejectLinkedMapping(tx, input);
        return await tx.matchFeedback.create({
          data: {
            targetType: input.targetType,
            targetId: input.targetId,
            comment: input.comment,
            userId: ctx.auth.user.id,
            notificationId: input.notificationId,
          },
        });
      });
      if (input.comment?.trim()) {
        await requestNoteAction("MATCH_FEEDBACK", feedback.id);
      }
    }),

  update: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        type: z.enum(NotificationType).optional(),
        priority: z.enum(Priority).optional(),
        reason: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { id, reason, ...fields } = input;
      return prisma.$transaction(async (tx) => {
        await applyObservation(tx, {
          entityType: "NOTIFICATION",
          entityId: id,
          kind: "PATCH",
          origin: requestOrigin(ctx.auth),
          reason,
          fields,
        });
        return tx.notification.findUniqueOrThrow({
          where: { id },
          select: { id: true, type: true, priority: true },
        });
      });
    }),

  getVersionForManufacturerProduct: protectedProcedure
    .input(z.object({ manufacturerId: z.string(), productId: z.string() }))
    .query(async ({ input }) => {
      return prisma.version.findMany({
        where: {
          productId: input.productId,
          product: { manufacturerId: input.manufacturerId },
          assets: { some: {} },
        },
        select: { canonicalDisplayName: true },
        orderBy: { canonicalDisplayName: "asc" },
      });
    }),
});
