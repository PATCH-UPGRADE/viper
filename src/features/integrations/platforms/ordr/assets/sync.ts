import "server-only";
import { emitInventoryChanged } from "@/features/assets/server/inventory-events";
import { createdAssetExternalIds } from "@/features/integrations/core/sync/created-assets";
import {
  isValidMac,
  macSpellings,
  normalizeMac,
} from "@/features/integrations/core/sync/mac-address";
import { computeWeakSerials } from "@/features/integrations/core/sync/serials";
import { processIntegrationSync } from "@/features/integrations/core/sync/upsert";
import { type Prisma, ResourceType, VersionStatus } from "@/generated/prisma";
import prisma from "@/lib/db";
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

const sharedAssetSelect = {
  id: true,
  location: true,
  macAddress: true,
} as const satisfies Prisma.AssetSelect;

/**
 * The asset of another source that the item is about, if VIPER has it. An asset
 * that is mapped to another ORDR device is never a match, because it can hold
 * one device per integration.
 */
async function findSharedAsset(
  item: OrdrAssetItem,
  manufacturerId: string | null,
  integrationId: string,
  pulled: ReadonlyMap<string, OrdrAssetItem>,
  weakSerials: ReadonlySet<string>,
) {
  const mapping = await prisma.externalAssetMapping.findFirst({
    where: { integrationId, externalId: item.externalId },
    select: { item: { select: sharedAssetSelect } },
  });
  if (mapping) return mapping.item;

  const unmapped = { externalMappings: { none: { integrationId } } };
  const macMatch = await prisma.asset.findFirst({
    where: {
      // Both cases, because a case-insensitive filter cannot use the index.
      macAddress: {
        in: macSpellings(item.macAddress).flatMap((mac) => [
          mac,
          mac.toLowerCase(),
        ]),
      },
      ...unmapped,
    },
    select: sharedAssetSelect,
  });
  if (macMatch) return macMatch;

  // ORDR covers every manufacturer, so a serial number alone is not enough.
  const { serialNumber } = item;
  if (!serialNumber || !manufacturerId || weakSerials.has(serialNumber)) {
    return null;
  }
  const serialMatch = await prisma.asset.findFirst({
    where: { serialNumber, manufacturerId, ...unmapped },
    select: sharedAssetSelect,
  });
  if (!serialMatch?.macAddress || !isValidMac(serialMatch.macAddress)) {
    return serialMatch;
  }
  // One machine can have several network cards, and each is its own ORDR device.
  // So an asset with the MAC address of another device is left to that device.
  const mac = normalizeMac(serialMatch.macAddress);
  return mac !== item.macAddress && pulled.has(mac) ? null : serialMatch;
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
          const sharedAsset = isCreatedByOrdr
            ? null
            : await findSharedAsset(
                item,
                device.manufacturerId,
                integrationId,
                byExternalId,
                weakSerials,
              );
          const fields = {
            ip: item.ip,
            hostname: item.hostname,
            macAddress: item.macAddress,
            serialNumber: item.serialNumber,
            location: item.location,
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
              // ORDR knows only the facility, so keep the building, floor and room.
              applyAs:
                sharedAsset && item.location
                  ? {
                      location: {
                        ...(sharedAsset.location as Prisma.InputJsonObject | null),
                        ...item.location,
                      },
                    }
                  : undefined,
            },
            uniqueFieldConditions: sharedAsset ? [{ id: sharedAsset.id }] : [],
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
