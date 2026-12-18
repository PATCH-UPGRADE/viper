import { z } from "zod";
import type { SourceBlock } from "@/components/sources";
import {
  AffectedStatus,
  type PlatformEnum,
  type Prisma,
  type ProvenanceSource,
  type VersionStatus,
} from "@/generated/prisma";
import {
  entitySourceKey,
  SOURCE_ORDER,
  sourceLabel,
} from "@/lib/provenance/display";
import type { EntitySource, EntitySources } from "@/lib/provenance/types";
import { isSecurityRelated } from "../remediations/release";

const UNKNOWN_ASSET_STRING = "Unknown Asset";
export const UNKNOWN_DEVICE_TYPE_STRING = "Unknown";

type ProductWithType = {
  deviceType?: { displayName: string } | null;
} | null;

// product is required, so that a caller cannot leave out the device type
// by mistake. Pass `product: null` when an asset has none to give.
export type DeviceTypeSource = { product: ProductWithType };

/** Selects what getAssetDeviceTypeLabel reads, under a product select. */
export const deviceTypeLabelSelect = {
  deviceType: { select: { displayName: true } },
} as const;

/** The output schema for deviceTypeLabelSelect. */
export const deviceTypeLabelSchema = z
  .object({ displayName: z.string() })
  .nullable();

export function getAssetDeviceTypeLabel(
  asset: DeviceTypeSource | null | undefined,
): string | null {
  return asset?.product?.deviceType?.displayName ?? null;
}

/**
 * The search terms for the fields that name an asset in the UI. Search never
 * matches Asset.role, which is too free-form to search.
 */
export const assetNameSearchTerms = (match: Prisma.StringFilter) => [
  { hostname: match },
  { ip: match },
  { serialNumber: match },
  { product: { is: { deviceType: { is: { displayName: match } } } } },
];

// The UI names an asset by what it is, never by Asset.role: the role is free
// text that can grow long. Agents and external platforms still get the role.

/** What an asset is, for titles and labels in the UI. */
export function getAssetTitle(asset: DeviceTypeSource): string {
  return getAssetDeviceTypeLabel(asset) ?? UNKNOWN_ASSET_STRING;
}

const assetNameFieldsSelect = {
  id: true,
  hostname: true,
  ip: true,
  serialNumber: true,
} as const;

export type AssetNameFields = {
  id: string;
  hostname?: string | null;
  ip?: string | null;
  serialNumber?: string | null;
};

export const assetNameSelect = {
  ...assetNameFieldsSelect,
  product: { select: deviceTypeLabelSelect },
} as const;

export type AssetNameSource = AssetNameFields & DeviceTypeSource;

export const assetAgentNameSelect = {
  ...assetNameFieldsSelect,
  role: true,
} as const;

export type AgentNameSource = AssetNameFields & { role?: string | null };

const firstPresent = (names: (string | null | undefined)[]) =>
  names.find((name) => name?.trim());

/**
 * The value that tells one asset from another: hostname, IP, serial number,
 * or id. Labels that show the device type add it, because many assets share
 * one type.
 */
export function getAssetIdentifier(asset: AssetNameFields): string {
  return (
    firstPresent([asset.hostname, asset.ip, asset.serialNumber]) ?? asset.id
  );
}

export function getAssetDisplayName(asset: AssetNameSource): string {
  return (
    firstPresent([
      asset.hostname,
      asset.ip,
      asset.serialNumber,
      getAssetDeviceTypeLabel(asset),
    ]) ?? asset.id
  );
}

export function getAssetNameForAgent(asset: AgentNameSource): string {
  return (
    firstPresent([asset.hostname, asset.ip, asset.serialNumber, asset.role]) ??
    asset.id
  );
}

export type AssetSourcesSource = Pick<EntitySources, "sources"> & {
  externalMappings: ReadonlyArray<{
    integration: { id: string; name: string; platform: PlatformEnum };
  }>;
};

/** The shape of each kind of source's block. */
const SOURCE_BLOCK_KINDS: Record<ProvenanceSource, SourceBlock["kind"]> = {
  INTEGRATION: "integration",
  MANUAL: "person",
  API_CLIENT: "person",
  AUTOMATION: "automation",
  EMAIL: "integration",
};

/** One source of an asset. Every CSV import is its own integration, so they share a block. */
export function assetSourceBlock(source: EntitySource): SourceBlock {
  const { name, type } = sourceLabel(source);
  return {
    key: entitySourceKey(source),
    name,
    kind: SOURCE_BLOCK_KINDS[source.source],
    typeLabel: type,
  };
}

/**
 * Where an asset's information came from, as dashboard blocks: everyone who has written an
 * observation of it, then any integration that maps it without having written one.
 */
export function getAssetSourceBlocks(asset: AssetSourcesSource): SourceBlock[] {
  const mapped = asset.externalMappings.map(
    ({ integration: { id, name, platform } }): EntitySource => ({
      source: "INTEGRATION",
      integrationId: id,
      name,
      platform,
    }),
  );
  const byKey = new Map<string, SourceBlock>();
  for (const type of SOURCE_ORDER) {
    for (const source of [...asset.sources, ...mapped]) {
      if (source.source !== type) continue;
      const block = assetSourceBlock(source);
      if (!byKey.has(block.key)) byKey.set(block.key, block);
    }
  }
  return [...byKey.values()];
}

/** getAssetSourceBlocks' names, e.g. for sorting or searching the Sources column. */
export const getAssetSources = (asset: AssetSourcesSource): string[] =>
  getAssetSourceBlocks(asset).map((block) => block.name);

/**
 * How each field of an asset is labeled, in the order the drawer shows them.
 * The device type is the product's, and not a field of the asset itself.
 */
export const ASSET_FIELD_LABELS = {
  manufacturerId: "Manufacturer",
  productId: "Product",
  deviceType: "Device Type",
  versionId: "Version",
  versionStatus: "Version Status",
  role: "Role",
  serialNumber: "Serial Number",
  status: "Status",
  location: "Location",
  hostname: "Hostname",
  ip: "IP Address",
  macAddress: "MAC Address",
  networkSegment: "Network Segment",
} as const;

export type AssetLabeledField = keyof typeof ASSET_FIELD_LABELS;

export const VERSION_STATUS_LABELS: Record<VersionStatus, string> = {
  UNKNOWN: "Unknown",
  NOT_APPLICABLE: "Not applicable",
  KNOWN: "Known",
  UNSURE: "Unsure",
};

// One remediation can fix several of the asset's vulnerabilities, so count
// distinct remediations, not a sum of per-vulnerability counts.
export function countAffectedRemediations(
  issues: Array<{
    effectiveStatus: AffectedStatus;
    affected: { vulnerability: { remediations: Array<{ id: string }> } };
  }>,
): number {
  const seen = new Set<string>();
  for (const issue of issues) {
    if (issue.effectiveStatus !== AffectedStatus.AFFECTED) continue;
    for (const r of issue.affected.vulnerability.remediations) seen.add(r.id);
  }
  return seen.size;
}

interface IssueWithRemediations {
  affected: {
    vulnerability: {
      remediations: Array<{
        id: string;
        isSecurityUpdate: boolean | null;
        _count: { vulnerabilities: number };
      }>;
    };
  };
}

export function securityRemediationsOf<I extends IssueWithRemediations>(
  issues: I[],
): I["affected"]["vulnerability"]["remediations"][number][] {
  const allRemediations = issues.flatMap(
    (issue) => issue.affected.vulnerability.remediations,
  );
  const securityRemediations = allRemediations.filter(isSecurityRelated);

  const uniqueMap = new Map(securityRemediations.map((r) => [r.id, r]));
  return Array.from(uniqueMap.values());
}
