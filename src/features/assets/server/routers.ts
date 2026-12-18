import { z } from "zod";
import {
  assetNameSearchTerms,
  countAffectedRemediations,
  type DeviceTypeSource,
  deviceTypeLabelSelect,
  getAssetDeviceTypeLabel,
} from "@/features/assets/utils";
import { prepareDeviceTypeSlugs } from "@/features/device-types/server/apply-device-type";
import {
  assetUtilizationResponseSchema,
  getAssetUtilization,
  UTILIZATION_RANGE_DESCRIPTION,
  utilizationInputSchema,
} from "@/features/integrations/core/utilization";
import { resolveEffectiveIssuesByAsset } from "@/features/issues/server/effective-issues";
import {
  attachNote,
  attachNotes,
} from "@/features/notes/server/get-relevant-notes";
import { deleteAssetTicket } from "@/features/tracking/server/asset-tickets";
import {
  IssueStatus,
  type Prisma,
  ResourceType,
  Severity,
} from "@/generated/prisma";
import prisma, { type TransactionClient } from "@/lib/db";
import {
  type DeviceIdentity,
  deviceIdentitySelect,
} from "@/lib/device-matching";
import {
  buildPaginationMeta,
  createPaginatedResponse,
  type PaginationInput,
  paginationInputSchema,
} from "@/lib/pagination";
import { assetColumns } from "@/lib/provenance/asset";
import { labeledId } from "@/lib/provenance/display";
import { requestOrigin, ruleOrigin } from "@/lib/provenance/origin";
import {
  attachSources,
  readHistory,
  readObservations,
} from "@/lib/provenance/read";
import {
  applyObservation,
  createWithObservation,
  deleteWithObservation,
} from "@/lib/provenance/write";
import {
  buildUpdatedAtFilter,
  deviceInputToAsset,
  fetchPaginated,
  findVulnerabilitiesMatchingDevices,
  processIntegrationToken,
} from "@/lib/router-utils";
import { integrationResponseSchema } from "@/lib/schemas";
import { sortByFields, sortFieldKey } from "@/lib/sort";
import {
  baseProcedure,
  createTRPCRouter,
  featureProcedure,
  protectedProcedure,
} from "@/trpc/init";
import { requireExistence } from "@/trpc/middleware";
import {
  assetArrayInputSchema,
  assetArrayResponseSchema,
  assetDashboardInclude,
  assetInclude,
  assetInputSchema,
  assetResponseSchema,
  assetsVulnsInputSchema,
  integrationAssetInputSchema,
  paginatedAssetResponseSchema,
  updateAssetSchema,
} from "../types";
import {
  AFFECTED_ISSUE_SORT_KEYS,
  affectedIssueSortValue,
  countAffectedIssues,
  isAffectedIssueSortKey,
} from "./effective-issue-sort";
import { processAssetIntegrationSync } from "./integration-sync";
import { emitInventoryChanged } from "./inventory-events";
import { fetchUtilizationGrids } from "./utilization";

const createSearchFilter = (search: string) => {
  const insensitive = { contains: search, mode: "insensitive" as const };
  return search
    ? {
        OR: [
          ...assetNameSearchTerms(insensitive),
          { manufacturer: { is: { canonicalName: insensitive } } },
          { product: { is: { canonicalName: insensitive } } },
        ],
      }
    : {};
};

/**
 * The orderBy for a table sort: comma-separated column ids, each with a "-"
 * in front for descending. Two ids need their own shape: "issues" sorts by
 * the issue count, and "deviceType" by the product's device type, which is not
 * a field of Asset.
 */
export function assetOrderBy(
  sort: string | undefined,
): Prisma.AssetOrderByWithRelationInput[] {
  const fields = sort ? sort.split(",").filter(Boolean) : [];
  return [
    ...fields.map((field): Prisma.AssetOrderByWithRelationInput => {
      const direction = field.startsWith("-") ? "desc" : "asc";
      const key = field.replace("-", "");
      if (key === "issues") return { issues: { _count: direction } };
      if (key === "deviceType") {
        return { product: { deviceType: { displayName: direction } } };
      }
      return { [key]: direction };
    }),
    { updatedAt: "desc" },
    { id: "asc" },
  ];
}

/** The sort keys that assets.getMany accepts; it drops any other key. */
export const ASSET_SORT_KEYS = new Set<string>([
  "ip",
  "hostname",
  "role",
  "networkSegment",
  "serialNumber",
  "macAddress",
  "status",
  "createdAt",
  "updatedAt",
  "deviceType",
  ...AFFECTED_ISSUE_SORT_KEYS,
]);

/** The `sort` documentation for assets.getMany, shared by OpenAPI and the agent catalog. */
export const ASSET_SORT_DESCRIPTION = `Comma-separated sort fields, with "-" in front of a field for descending. Fields: ${[...ASSET_SORT_KEYS].join(", ")}. affectedIssues and severity_Critical to severity_Low count the vulnerabilities that affect each asset, by severity. Unknown fields are ignored.`;

// Creating an asset takes about seven sequential queries, and a bulk create has
// no maximum size.
const CREATE_TIMEOUT_MS = 5_000;
const CREATE_TIMEOUT_PER_ASSET_MS = 300;

function createAsset(
  tx: TransactionClient,
  auth: Parameters<typeof requestOrigin>[0],
  {
    device: _device,
    deviceType: _deviceType,
    ...input
  }: z.infer<typeof assetInputSchema>,
  device: Awaited<ReturnType<typeof deviceInputToAsset>>,
) {
  const fields = { ...input, ...device };
  return createWithObservation(
    tx,
    { entityType: "ASSET", fields, origin: requestOrigin(auth) },
    (raw) =>
      raw.asset.create({
        data: assetColumns(fields),
        include: assetInclude,
      }),
  );
}

const affectedIssueCountInclude = {
  vulnerability: { select: { severity: true } },
} satisfies Prisma.IssueInclude;

async function withAffectedIssueCounts<T extends DeviceIdentity>(assets: T[]) {
  const effectiveIssues = await resolveEffectiveIssuesByAsset(
    assets,
    affectedIssueCountInclude,
  );
  return assets.map((asset) => ({
    ...asset,
    affectedIssueCounts: countAffectedIssues(
      effectiveIssues.get(asset.id) ?? [],
    ),
  }));
}

async function fetchAssetsWithAffectedIssueCounts(
  where: Prisma.AssetWhereInput,
  input: PaginationInput,
  sortFields: string[],
) {
  const result = await fetchPaginated(prisma.asset, input, {
    where,
    include: assetInclude,
    ...(sortFields.length > 0 && {
      orderBy: assetOrderBy(sortFields.join(",")),
    }),
  });
  return { ...result, items: await withAffectedIssueCounts(result.items) };
}

/** The in-memory sort value of an Asset column, for `sortByFields`. */
function assetColumnSortValue(
  asset: DeviceTypeSource,
  key: string,
): number | string {
  if (key === "deviceType") return getAssetDeviceTypeLabel(asset) ?? "";
  const val = (asset as Record<string, unknown>)[key];
  if (val instanceof Date) return val.getTime();
  return String(val ?? "");
}

// Loads every matching asset and sorts in memory, as getManyDashboardInternal
// does: effective issues are resolved in JavaScript, so SQL cannot order by them.
async function fetchAssetsSortedByAffectedIssues(
  where: Prisma.AssetWhereInput,
  input: PaginationInput,
  sortFields: string[],
) {
  const assets = await prisma.asset.findMany({
    where: { ...where, ...buildUpdatedAtFilter(input) },
    include: assetInclude,
  });
  const meta = buildPaginationMeta(input, assets.length);
  const rows = await withAffectedIssueCounts(assets);

  const sorted = sortByFields(
    rows,
    sortFields,
    (asset, key) =>
      affectedIssueSortValue(asset.affectedIssueCounts, key) ??
      assetColumnSortValue(asset, key),
  );

  return createPaginatedResponse(
    sorted.slice(meta.skip, meta.skip + meta.take),
    meta,
  );
}

export const assetsRouter = createTRPCRouter({
  // GET /api/assets - List all assets (any authenticated user can see all)
  getMany: protectedProcedure
    .input(
      paginationInputSchema.extend({
        sort: z.string().default("").describe(ASSET_SORT_DESCRIPTION),
      }),
    )
    .meta({
      openapi: {
        method: "GET",
        path: "/assets",
        tags: ["Assets"],
        summary: "List Assets",
        description:
          "Get all assets. Any authenticated user can view all assets.",
      },
    })
    .output(paginatedAssetResponseSchema)
    .query(async ({ input }) => {
      const { search, sort } = input;

      const where = createSearchFilter(search);
      const sortFields = (sort ? sort.split(",") : []).filter((field) =>
        ASSET_SORT_KEYS.has(sortFieldKey(field)),
      );

      const result = sortFields.some((field) =>
        isAffectedIssueSortKey(sortFieldKey(field)),
      )
        ? await fetchAssetsSortedByAffectedIssues(where, input, sortFields)
        : await fetchAssetsWithAffectedIssueCounts(where, input, sortFields);

      return {
        ...result,
        items: await attachNotes("ASSET", result.items),
      };
    }),

  // GET /api/versions/{id}/assets - Assets that run one product version
  getManyByVersion: protectedProcedure
    .input(paginationInputSchema.extend({ id: z.string() }))
    .meta({
      openapi: {
        method: "GET",
        path: "/versions/{id}/assets",
        tags: ["Assets", "Versions"],
        summary: "List Assets by Version",
        description: "Get the assets that run one product version.",
      },
    })
    .output(paginatedAssetResponseSchema)
    .query(async ({ input }) => {
      const version = await prisma.version.findUnique({
        where: { id: input.id },
        select: { id: true },
      });
      requireExistence(version, "Version");
      const result = await fetchPaginated(prisma.asset, input, {
        where: {
          versionId: input.id,
          ...createSearchFilter(input.search),
        },
        include: assetInclude,
      });
      return {
        ...result,
        items: await attachNotes("ASSET", result.items),
      };
    }),

  // Assets used in a clinical workflow — either linked directly to one of its
  // nodes, or of a device type that one of its nodes links.
  getManyByWorkflow: featureProcedure("workflows")
    .input(z.object({ id: z.string() }))
    .output(assetArrayResponseSchema)
    .query(async ({ input }) => {
      const { id: workflowId } = input;

      const assets = await prisma.asset.findMany({
        where: {
          OR: [
            { nodes: { some: { workflowId } } },
            {
              product: {
                deviceType: { nodes: { some: { workflowId } } },
              },
            },
          ],
        },
        include: assetInclude,
        orderBy: { updatedAt: "desc" },
      });

      return attachNotes("ASSET", assets);
    }),

  // not exposed on OpenAPI
  getManyInternal: protectedProcedure
    .input(paginationInputSchema)
    .query(async ({ input }) => {
      const { search, sort } = input;

      const where = createSearchFilter(search);

      const result = await fetchPaginated(prisma.asset, input, {
        where: where,
        include: { ...assetInclude, issues: true },
        orderBy: assetOrderBy(sort),
      });
      return {
        ...result,
        items: await attachSources("ASSET", result.items),
      };
    }),

  // TODO: VW-82 -- do sorting in SQL, not by loading all assets and doing it manually
  // big scalability concern, but I'm leaving this here for now before demo
  getManyDashboardInternal: protectedProcedure
    .input(paginationInputSchema.extend({ source: z.string().default("") }))
    .query(async ({ input }) => {
      const { search, sort, source } = input;
      const importedFromSource = source
        ? { externalMappings: { some: { integrationId: source } } }
        : {};
      const where = { ...createSearchFilter(search), ...importedFromSource };

      const computedKeys: string[] = [
        ...AFFECTED_ISSUE_SORT_KEYS,
        "remediations",
      ];
      const sortFields = sort ? sort.split(",").filter(Boolean) : [];
      const hasComputedSort = sortFields.some((field) =>
        computedKeys.includes(sortFieldKey(field)),
      );

      if (!hasComputedSort) {
        const result = await fetchPaginated(prisma.asset, input, {
          where,
          include: assetDashboardInclude,
          orderBy: assetOrderBy(sort),
        });
        const effectiveIssues = await resolveEffectiveIssuesByAsset(
          result.items,
          assetDashboardInclude.issues.include,
        );
        const items = result.items.map((asset) => ({
          ...asset,
          issues: effectiveIssues.get(asset.id) ?? [],
        }));
        return { ...result, items: await attachSources("ASSET", items) };
      }

      const fetchedAssets = await prisma.asset.findMany({
        where: { ...where, ...buildUpdatedAtFilter(input) },
        include: assetDashboardInclude,
      });
      const meta = buildPaginationMeta(input, fetchedAssets.length);
      const effectiveIssues = await resolveEffectiveIssuesByAsset(
        fetchedAssets,
        assetDashboardInclude.issues.include,
      );
      const allAssets = fetchedAssets.map((asset) => ({
        ...asset,
        issues: effectiveIssues.get(asset.id) ?? [],
      }));

      type AssetRow = (typeof allAssets)[number];

      function getComputedValue(asset: AssetRow, key: string): number | string {
        const issueValue = affectedIssueSortValue(
          countAffectedIssues(asset.issues),
          key,
        );
        if (issueValue !== undefined) return issueValue;
        if (key === "remediations") {
          return countAffectedRemediations(asset.issues);
        }
        return assetColumnSortValue(asset, key);
      }

      const sortedAssets = sortByFields(
        allAssets,
        sortFields,
        getComputedValue,
      );

      const items = sortedAssets.slice(meta.skip, meta.skip + meta.take);
      return createPaginatedResponse(await attachSources("ASSET", items), meta);
    }),

  // TODO: VW-511 -- full table load-and-merge: every asset plus all effective issues,
  // worst case O(assets * vulnerabilities), on every dashboard load and status change
  getIssueMetricsInternal: protectedProcedure.query(async () => {
    const severities = Object.values(Severity);

    const assets = await prisma.asset.findMany({
      select: deviceIdentitySelect,
    });
    const effectiveIssuesByAssetId = await resolveEffectiveIssuesByAsset(
      assets,
      {
        vulnerability: {
          select: {
            severity: true,
            _count: { select: { remediations: true } },
          },
        },
      },
    );

    const counts = {} as Record<
      Severity,
      { active: number; activeWithRemediations: number; remediated: number }
    >;
    const totals = {
      active: 0,
      activeWithRemediations: 0,
      remediated: 0,
    };
    for (const severity of severities) {
      counts[severity] = {
        active: 0,
        activeWithRemediations: 0,
        remediated: 0,
      };
    }

    for (const effectiveIssues of effectiveIssuesByAssetId.values()) {
      for (const issue of effectiveIssues) {
        // An unrated vulnerability counts toward the totals but no severity bucket.
        const { severity } = issue.vulnerability;
        const severityCounts = severity ? counts[severity] : null;
        const hasRemediation = issue.vulnerability._count.remediations > 0;

        if (issue.status === IssueStatus.AFFECTED) {
          if (severityCounts) severityCounts.active++;
          totals.active++;
          if (hasRemediation) {
            if (severityCounts) severityCounts.activeWithRemediations++;
            totals.activeWithRemediations++;
          }
        } else if (issue.status === IssueStatus.FIXED) {
          if (severityCounts) severityCounts.remediated++;
          totals.remediated++;
        }
      }
    }

    return { ...counts, totals };
  }),

  // Internal API for asset vulnerability matching
  // Used only on workflow node detail
  getManyWithVulns: featureProcedure("workflows")
    .input(assetsVulnsInputSchema)
    .query(async ({ input }) => {
      const { deviceTypeIds, assetIds } = input;

      // Assets are matched directly by id and/or by the device types the node
      // links (an asset is of its product's device type).
      const orConditions: Prisma.AssetWhereInput[] = [];
      if (assetIds?.length) orConditions.push({ id: { in: assetIds } });
      if (deviceTypeIds?.length) {
        orConditions.push({
          product: { deviceTypeId: { in: deviceTypeIds } },
        });
      }

      // No resolvable filters => nothing matches.
      if (orConditions.length === 0) {
        return {
          assets: [],
          assetsCount: 0,
          vulnerabilities: [],
          vulnerabilitiesCount: 0,
        };
      }

      const assetItems = await prisma.asset.findMany({
        where: { OR: orConditions },
        include: assetInclude,
        orderBy: { updatedAt: "desc" },
      });

      // Find every vulnerability whose matchings apply to these assets.
      const vulnerabilities =
        await findVulnerabilitiesMatchingDevices(assetItems);

      return {
        assets: assetItems,
        assetsCount: assetItems.length,
        vulnerabilities,
        vulnerabilitiesCount: vulnerabilities.length,
      };
    }),

  // GET /api/assets/{asset_id} - Get single asset (any authenticated user can access)
  getOne: protectedProcedure
    .input(z.object({ id: z.string() }))
    .meta({
      openapi: {
        method: "GET",
        path: "/assets/{id}",
        tags: ["Assets"],
        summary: "Get Asset",
        description:
          "Get a single asset by ID. Any authenticated user can view any asset.",
      },
    })
    .output(assetResponseSchema)
    .query(async ({ input }) => {
      const asset = await prisma.asset.findUnique({
        where: { id: input.id },
        include: assetInclude,
      });
      const found = requireExistence(asset, "Asset");
      return attachNote("ASSET", found);
    }),

  // Internal: the asset drawer's provenance. Every observation (what each
  // source says), the history of field changes (who set each field, and the
  // activity), and the device type of each product a source named, which
  // lives on the product and has no history of its own.
  getProvenanceInternal: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input }) => {
      // History first: a write between the two reads then adds an
      // observation that the history doesn't show, and never a history item
      // whose observation wasn't read.
      const history = await readHistory(prisma, "ASSET", input.id);
      const observations = await readObservations(prisma, "ASSET", input.id);
      const productIds = [
        ...new Set(
          observations.flatMap(({ fields }) => {
            const productId = labeledId(fields.productId);
            return productId ? [productId] : [];
          }),
        ),
      ];
      const products =
        productIds.length === 0
          ? []
          : await prisma.product.findMany({
              where: { id: { in: productIds } },
              select: { id: true, ...deviceTypeLabelSelect },
            });
      const productDeviceTypes: Record<string, string | null> =
        Object.fromEntries(
          products.map((product) => [
            product.id,
            getAssetDeviceTypeLabel({ product }),
          ]),
        );
      return { observations, history, productDeviceTypes };
    }),

  // GET /api/assets/{id}/utilization - Live answer from each integration. It
  // never reads Asset.utilization, which no platform fills.
  getUtilization: protectedProcedure
    .input(utilizationInputSchema)
    .meta({
      openapi: {
        method: "GET",
        path: "/assets/{id}/utilization",
        tags: ["Assets"],
        summary: "Get Asset Utilization",
        description: `Ask each connected integration that reports utilization how much one asset was in use. ${UTILIZATION_RANGE_DESCRIPTION} A source that cannot answer returns an error, for example when the asset has no MAC address and the source needs one.`,
      },
    })
    .output(assetUtilizationResponseSchema)
    .query(async ({ input }) => {
      const asset = await prisma.asset.findUnique({
        where: { id: input.id },
        select: { id: true, macAddress: true },
      });
      return getAssetUtilization(requireExistence(asset, "Asset"), input);
    }),

  getUtilizationGrid: protectedProcedure
    .input(z.object({ assetIds: z.array(z.string()).min(1) }))
    .query(({ input }) =>
      fetchUtilizationGrids({ id: { in: input.assetIds } }),
    ),

  // POST /api/assets - Create asset
  create: protectedProcedure
    .input(assetInputSchema)
    .meta({
      openapi: {
        method: "POST",
        path: "/assets",
        tags: ["Assets"],
        summary: "Create Asset",
        description: "Create a new asset.",
      },
    })
    .output(assetResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const { deviceType } = input;
      const applyDeviceType = await prepareDeviceTypeSlugs([deviceType]);
      const device = await deviceInputToAsset(input.device);
      await applyDeviceType(device.productId, deviceType);

      const asset = await prisma.$transaction((tx) =>
        createAsset(tx, ctx.auth, input, device),
      );
      await emitInventoryChanged();
      return asset;
    }),

  // POST /api/assets/bulk - Create one or more assets
  createBulk: protectedProcedure
    .input(assetArrayInputSchema)
    .meta({
      openapi: {
        method: "POST",
        path: "/assets/bulk",
        tags: ["Assets"],
        summary: "Create Bulk Assets",
        description: "Create one or more new assets from an array.",
      },
    })
    .output(assetArrayResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const applyDeviceType = await prepareDeviceTypeSlugs(
        input.assets.map((asset) => asset.deviceType),
      );
      // resolve all devices in parallel
      const devices = await Promise.all(
        input.assets.map(({ device }) => deviceInputToAsset(device)),
      );
      for (const [index, { deviceType }] of input.assets.entries()) {
        await applyDeviceType(devices[index].productId, deviceType);
      }

      // create all assets in a transaction
      const assets = await prisma.$transaction(
        async (tx) => {
          const created: Awaited<ReturnType<typeof createAsset>>[] = [];
          for (const [index, asset] of input.assets.entries()) {
            created.push(
              await createAsset(tx, ctx.auth, asset, devices[index]),
            );
          }
          return created;
        },
        {
          timeout:
            CREATE_TIMEOUT_MS +
            input.assets.length * CREATE_TIMEOUT_PER_ASSET_MS,
        },
      );
      await emitInventoryChanged();
      return assets;
    }),

  processIntegrationCreate: baseProcedure
    .input(integrationAssetInputSchema)
    .meta({
      openapi: {
        method: "POST",
        path: "/assets/integrationUpload/{token}",
        tags: ["Assets"],
        summary: "Synchronize assets with integration",
        description: "Synchronize Assets on VIPER from a partnered platform",
      },
    })
    .output(integrationResponseSchema)
    .mutation(async ({ input }) => {
      const observedAt = new Date();
      // The token is one-time: reject unknown slugs before it is spent, so
      // the partner can retry the batch with the same token.
      const applyDeviceType = await prepareDeviceTypeSlugs(
        input.items.map((item) => item.deviceType),
      );
      // Validate provided token or throw error
      const integrationId = await processIntegrationToken(
        input.token,
        ResourceType.Asset,
      );

      return processAssetIntegrationSync(
        input,
        { integrationId, observedAt },
        applyDeviceType,
      );
    }),

  // not exposed on OpenAPI
  getRecentVulnerableInternal: protectedProcedure
    .input(
      z.object({
        pageSize: z.number().int().min(1).max(100).default(10),
        createdAfter: z.date(),
      }),
    )
    .query(async ({ input }) => {
      const recentAssets = await prisma.asset.findMany({
        where: { createdAt: { gte: input.createdAfter } },
        include: assetDashboardInclude,
        orderBy: { createdAt: "desc" },
      });
      const effectiveIssues = await resolveEffectiveIssuesByAsset(
        recentAssets,
        assetDashboardInclude.issues.include,
      );
      const recentAssetsWithEffectiveIssues = recentAssets.map((asset) => ({
        ...asset,
        issues: effectiveIssues.get(asset.id) ?? [],
      }));
      const newlyVulnerableAssets = recentAssetsWithEffectiveIssues.filter(
        (asset) =>
          asset.issues.some((issue) => issue.status === IssueStatus.AFFECTED),
      );

      return {
        items: await attachSources(
          "ASSET",
          newlyVulnerableAssets.slice(0, input.pageSize),
        ),
        totalCount: newlyVulnerableAssets.length,
      };
    }),

  // DELETE /api/assets/{asset_id} - Delete asset (any authenticated user can delete)
  remove: protectedProcedure
    .input(z.object({ id: z.string() }))
    .meta({
      openapi: {
        method: "DELETE",
        path: "/assets/{id}",
        tags: ["Assets"],
        summary: "Delete Asset",
        description:
          "Delete an asset. Any authenticated user can delete any asset.",
      },
    })
    .output(assetResponseSchema)
    .mutation(async ({ ctx, input }) => {
      return prisma.$transaction(async (tx) => {
        // The asset's sub-tickets go with it, by a rule that acts for the user.
        const assetTickets = await tx.assetTicket.findMany({
          where: { assetId: input.id },
          select: { parentTicketId: true, ticketId: true },
          orderBy: { parentTicketId: "asc" },
        });
        for (const assetTicket of assetTickets) {
          await deleteAssetTicket(tx, {
            ...assetTicket,
            origin: ruleOrigin(ctx.auth.user.id),
          });
        }
        return deleteWithObservation(
          tx,
          {
            entityType: "ASSET",
            entityId: input.id,
            origin: requestOrigin(ctx.auth),
          },
          (raw) =>
            raw.asset.delete({
              where: { id: input.id },
              include: assetInclude,
            }),
        );
      });
    }),

  // PATCH /api/assets/{asset_id} - Partial update asset (any authenticated user can update)
  update: protectedProcedure
    .input(updateAssetSchema)
    .meta({
      openapi: {
        method: "PATCH",
        path: "/assets/{id}",
        tags: ["Assets"],
        summary: "Update Asset",
        description:
          "Partially update an asset. Any authenticated user can update any asset.",
      },
    })
    .output(assetResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const { id, device: deviceInput, deviceType, ...updateData } = input;
      const current = requireExistence(
        await prisma.asset.findUnique({
          where: { id },
          select: { productId: true },
        }),
        "Asset",
      );
      const applyDeviceType = await prepareDeviceTypeSlugs([deviceType]);

      const device =
        deviceInput === undefined
          ? undefined
          : await deviceInputToAsset(deviceInput);
      await applyDeviceType(device?.productId ?? current.productId, deviceType);
      const asset = await prisma.$transaction(async (tx) => {
        await applyObservation(tx, {
          entityType: "ASSET",
          entityId: id,
          kind: "PATCH",
          origin: requestOrigin(ctx.auth),
          fields: { ...updateData, ...device },
        });
        return tx.asset.findUniqueOrThrow({
          where: { id },
          include: assetInclude,
        });
      });
      await emitInventoryChanged();
      return asset;
    }),
});
