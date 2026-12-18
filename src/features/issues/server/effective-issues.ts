import "server-only";
import type { AffectedStatus, IssueStatus, Prisma } from "@/generated/prisma";
import prisma, { type ExtendedPrismaClient } from "@/lib/db";
import {
  type DeviceIdentity,
  deviceKey,
  matchingAppliesToDevice,
  matchingWhereForDevice,
} from "@/lib/device-matching";
import {
  effectiveStatus,
  pickAffectedPerVulnerability,
} from "@/lib/issue-resolution";

const matchingIdentitySelect = {
  id: true,
  manufacturerId: true,
  productId: true,
  versionId: true,
  versionRange: true,
} as const;

type IssueRows<I extends Prisma.IssueInclude> = Prisma.Result<
  ExtendedPrismaClient["issue"],
  { include: I },
  "findMany"
>;

type AffectedWithIssue<I extends Prisma.IssueInclude> = {
  id: string;
  vulnerabilityId: string;
  status: AffectedStatus;
  deviceGroupMatching: {
    id: string;
    manufacturerId: string;
    productId: string | null;
    versionId: string | null;
    versionRange: string | null;
  };
  issue:
    | (IssueRows<I>[number] & {
        assets: { assetId: string; status: IssueStatus | null }[];
      })
    | null;
};

/** One asset's Issue for one vulnerability, with the status the asset ends up with. */
export type EffectiveIssue<I extends Prisma.IssueInclude> =
  IssueRows<I>[number] & {
    effectiveStatus: AffectedStatus;
    hasAssetException: boolean;
  };

export async function resolveEffectiveIssuesByAsset<
  I extends Prisma.IssueInclude,
>(
  assets: DeviceIdentity[],
  include: I,
): Promise<Map<string, EffectiveIssue<I>[]>> {
  const effectiveIssuesByAssetId = new Map<string, EffectiveIssue<I>[]>();
  if (assets.length === 0) return effectiveIssuesByAssetId;

  const assetIds = [...new Set(assets.map((a) => a.id))];

  // Many assets share one device, so each distinct device is matched once.
  // DeviceGroupMatching requires a manufacturer, so devices without one match nothing.
  const devices = new Map<
    string,
    DeviceIdentity & { manufacturerId: string }
  >();
  for (const asset of assets) {
    if (asset.manufacturerId !== null) {
      devices.set(deviceKey(asset), {
        ...asset,
        manufacturerId: asset.manufacturerId,
      });
    }
  }

  const candidateMatchings =
    devices.size === 0
      ? []
      : await prisma.deviceGroupMatching.findMany({
          where: {
            OR: [...devices.values()].map((d) =>
              matchingWhereForDevice({
                manufacturerId: d.manufacturerId,
                productId: d.productId,
              }),
            ),
          },
          select: matchingIdentitySelect,
        });

  // combine each device and DeviceGroupMatching using manufacturerId, productId, and versions range
  const matchingIdsByDevice = new Map<string, string[]>();
  for (const [key, device] of devices) {
    matchingIdsByDevice.set(
      key,
      candidateMatchings
        .filter((matching) => matchingAppliesToDevice(matching, device))
        .map((matching) => matching.id),
    );
  }

  // 1 unique array of DGM ids related to these assets
  const allMatchingIds = [...new Set([...matchingIdsByDevice.values()].flat())];

  const rows = (await prisma.affected.findMany({
    where: { deviceGroupMatchingId: { in: allMatchingIds } },
    select: {
      id: true,
      vulnerabilityId: true,
      status: true,
      deviceGroupMatching: { select: matchingIdentitySelect },
      issue: {
        include: {
          ...(include as object),
          assets: {
            where: { assetId: { in: assetIds } },
            select: { assetId: true, status: true },
          },
        } as never,
      },
    },
  })) as AffectedWithIssue<I>[];

  const rowsByMatchingId = new Map<string, AffectedWithIssue<I>[]>();
  for (const row of rows) {
    const list = rowsByMatchingId.get(row.deviceGroupMatching.id) ?? [];
    list.push(row);
    rowsByMatchingId.set(row.deviceGroupMatching.id, list);
  }

  for (const asset of assets) {
    const applicable = (
      matchingIdsByDevice.get(deviceKey(asset)) ?? []
    ).flatMap((matchingId) => rowsByMatchingId.get(matchingId) ?? []);

    const effective: EffectiveIssue<I>[] = [];

    for (const row of pickAffectedPerVulnerability(applicable)) {
      if (row.issue === null) continue; // NOT_AFFECTED row: nothing to show for this asset
      const exception = row.issue.assets.find((a) => a.assetId === asset.id);
      effective.push({
        ...row.issue,
        effectiveStatus: effectiveStatus(
          row.status,
          row.issue.status,
          exception,
        ),
        hasAssetException: exception !== undefined,
      });
    }
    effectiveIssuesByAssetId.set(asset.id, effective);
  }

  return effectiveIssuesByAssetId;
}
