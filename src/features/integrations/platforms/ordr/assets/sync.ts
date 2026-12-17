import "server-only";
import { emitInventoryChanged } from "@/features/assets/server/inventory-events";
import { createdAssetExternalIds } from "@/features/integrations/core/sync/created-assets";
import { canonicalMac } from "@/features/integrations/core/sync/mac-address";
import { computeWeakSerials } from "@/features/integrations/core/sync/serials";
import { processIntegrationSync } from "@/features/integrations/core/sync/upsert";
import { type Prisma, ResourceType, VersionStatus } from "@/generated/prisma";
import prisma from "@/lib/db";
import type { ProvenanceTransaction } from "@/lib/provenance/types";
import { lockEntity } from "@/lib/provenance/write";
import { type ResolvedDevice, resolveDevice } from "@/lib/router-utils";
import type { ResourceSyncCtx, SyncOutcome } from "../../../core/types";
import type { OrdrConfig, OrdrCreds } from "../config";
import { listChanged, type OrdrAssetItem, toCanonical } from "./devices";

type DeviceIds = Omit<ResolvedDevice, "manufacturerId"> & {
  manufacturerId: string | null;
};

const NO_DEVICE: DeviceIds = {
  manufacturerId: null,
  productId: null,
  versionId: null,
  versionStatus: VersionStatus.UNKNOWN,
};

/** Resolves each identity once, because many devices share one model. */
function deviceResolver() {
  const resolved = new Map<string, Promise<DeviceIds>>();
  return (item: OrdrAssetItem): Promise<DeviceIds> => {
    if (!item.manufacturerName) return Promise.resolve(NO_DEVICE);
    const identity = {
      manufacturer: item.manufacturerName,
      product: item.modelName,
      version: item.softwareVersion,
    };
    const key = JSON.stringify(identity);
    const device = resolved.get(key) ?? resolveDevice(identity);
    resolved.set(key, device);
    return device;
  };
}

/**
 * The assets with no ORDR device, by MAC address. One read for the whole sync,
 * because a filter that accepts every spelling and case cannot use the index.
 */
async function unmappedAssetIdsByMac(integrationId: string) {
  const assets = await prisma.asset.findMany({
    where: {
      macAddress: { not: null },
      externalMappings: { none: { integrationId } },
    },
    select: { id: true, macAddress: true },
    orderBy: { createdAt: "desc" },
  });
  // The last entry of a key wins, so the oldest asset does.
  return new Map(
    assets.map(({ id, macAddress }) => [canonicalMac(macAddress ?? ""), id]),
  );
}

/**
 * The asset that the item is about, if VIPER has it. An asset that is mapped to
 * another ORDR device is never a match, because it can hold one device per
 * integration.
 */
async function findAssetId(
  item: OrdrAssetItem,
  manufacturerId: string | null,
  integrationId: string,
  unmappedByMac: ReadonlyMap<string, string>,
  pulled: ReadonlyMap<string, OrdrAssetItem>,
  weakSerials: ReadonlySet<string>,
): Promise<string | null> {
  const mapping = await prisma.externalAssetMapping.findFirst({
    where: { integrationId, externalId: item.externalId },
    select: { itemId: true },
  });
  if (mapping) return mapping.itemId;

  const macMatch = unmappedByMac.get(item.macAddress);
  if (macMatch) return macMatch;

  // ORDR covers every manufacturer, so a serial number alone is not enough.
  const { serialNumber } = item;
  if (!serialNumber || !manufacturerId || weakSerials.has(serialNumber)) {
    return null;
  }
  const serialMatches = await prisma.asset.findMany({
    where: {
      serialNumber,
      manufacturerId,
      externalMappings: { none: { integrationId } },
    },
    select: { id: true, macAddress: true },
    take: 2,
  });
  if (serialMatches.length !== 1) return null;

  // One machine can have several network cards, and each is its own ORDR device.
  // So an asset with the MAC address of another device is left to that device.
  const [{ id, macAddress }] = serialMatches;
  const mac = macAddress && canonicalMac(macAddress);
  return mac && mac !== item.macAddress && pulled.has(mac) ? null : id;
}

/**
 * ORDR knows only the facility, so the building, floor and room stay. Reads the
 * asset under the lock of the write, so an edit made during the sync stays too.
 */
async function mergeLocation(
  tx: ProvenanceTransaction,
  assetId: string,
  location: { facility: string },
) {
  await lockEntity(tx, "ASSET", assetId);
  const asset = await tx.asset.findUniqueOrThrow({
    where: { id: assetId },
    select: { location: true },
  });
  return {
    location: {
      ...(asset.location as Prisma.InputJsonObject | null),
      ...location,
    },
  };
}

const SHARED_FIELDS = [
  "ip",
  "hostname",
  "macAddress",
  "serialNumber",
  "location",
] as const;

export async function syncAssets(
  ctx: ResourceSyncCtx<OrdrConfig, OrdrCreds>,
): Promise<SyncOutcome> {
  const { integrationId, observedAt } = ctx;

  // A device that moves between pages during the pull can arrive twice.
  const byExternalId = new Map<string, OrdrAssetItem>();
  for await (const page of listChanged(ctx.session, ctx.cursor)) {
    for (const raw of page.items) {
      const item = toCanonical(raw);
      byExternalId.set(item.externalId, item);
    }
  }
  const items = [...byExternalId.values()];

  const weakSerials = computeWeakSerials(items);
  const createdByOrdr = await createdAssetExternalIds(integrationId);
  const unmappedByMac = await unmappedAssetIdsByMac(integrationId);
  const deviceOf = deviceResolver();

  try {
    const response = await processIntegrationSync(
      {
        entityType: "ASSET",
        // finalize-sync already records this attempt; a second write double-counts consecutiveFailures.
        shouldRecordSyncOutcome: false,
        transformInputItem: async (item: OrdrAssetItem) => {
          // TODO: VW-560 -- give the product a device type from ORDR's DeviceType
          const device = await deviceOf(item);
          const isCreatedByOrdr = createdByOrdr.has(item.externalId);
          const assetId = await findAssetId(
            item,
            device.manufacturerId,
            integrationId,
            unmappedByMac,
            byExternalId,
            weakSerials,
          );
          const { location } = item;
          const fields = {
            ip: item.ip,
            hostname: item.hostname,
            macAddress: item.macAddress,
            serialNumber: item.serialNumber,
            // No statement instead of a null, which would clear the whole location.
            location: location ?? undefined,
            // `apply` does not hold this field back, so a null would clear the
            // stored value.
            networkSegment: item.networkSegment ?? undefined,
            ...device,
          };
          return {
            create: { fields },
            update: {
              fields,
              // A field that ORDR does not know must not clear another source's value.
              apply: isCreatedByOrdr
                ? undefined
                : SHARED_FIELDS.filter((field) => item[field] !== null),
              applyAs:
                assetId && location
                  ? (tx) => mergeLocation(tx, assetId, location)
                  : undefined,
            },
            uniqueFieldConditions: assetId ? [{ id: assetId }] : [],
          };
        },
      },
      { items },
      { integrationId, observedAt },
      ResourceType.Asset,
    );
    // Throwing makes finalize-sync record Error
    if (response.shouldRetry) throw new Error(response.message);
  } finally {
    await emitInventoryChanged();
  }

  return { cursor: null };
}
