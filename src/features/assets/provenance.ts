// What the asset drawer shows about where an asset's values came from. Pure
// functions over the rows `assets.getProvenanceInternal` returns, so the views
// read nothing else from the database. See docs/provenance-schema.md.

import { mappingLinks } from "@/components/external-mappings";
import type { UrlBearingMapping } from "@/features/integrations/core/urls";
import {
  PlatformEnum,
  type Prisma,
  type ProvenanceSource,
  type VersionStatus,
} from "@/generated/prisma";
import { parseLocation } from "@/lib/markdown/asset";
import {
  entitySourceKey,
  isLabeled,
  type Labeled,
  labeledId,
  personName,
  SOURCE_ORDER,
  SOURCE_TYPE_LABELS,
} from "@/lib/provenance/display";
import type { HistoryItem, ObservationItem } from "@/lib/provenance/read";
import type { EntitySource } from "@/lib/provenance/types";
import { assetSourceBlock, VERSION_STATUS_LABELS } from "./utils";

type Json = Prisma.JsonValue;

/** What `assets.getProvenanceInternal` returns. */
export interface AssetProvenance {
  /** Oldest first. */
  observations: ObservationItem[];
  /** Oldest first. */
  history: HistoryItem[];
  /** The device type of each product a source named, by product id. */
  productDeviceTypes: Record<string, string | null>;
}

// ============================================================================
// Fields
// ============================================================================

/**
 * The tracked fields of an asset (`src/lib/provenance/asset.ts`), in the order
 * the drawer shows them. Role, status and network segment are `ignored`, so no
 * source's statement of them is kept.
 */
export const TRACKED_ASSET_FIELDS = [
  { field: "manufacturerId", label: "Manufacturer" },
  { field: "productId", label: "Product" },
  { field: "versionId", label: "Version" },
  { field: "versionStatus", label: "Version Status" },
  { field: "serialNumber", label: "Serial Number" },
  { field: "location", label: "Location" },
  { field: "hostname", label: "Hostname" },
  { field: "ip", label: "IP Address" },
  { field: "macAddress", label: "MAC Address" },
] as const;

export type TrackedAssetField = (typeof TRACKED_ASSET_FIELDS)[number]["field"];

const FOREIGN_KEYS = new Set(["manufacturerId", "productId", "versionId"]);

/** A value as the drawer shows it, or null when it is empty. */
export function displayAssetValue(
  field: string,
  value: unknown,
): string | null {
  if (value == null || value === "") return null;
  if (field === "location") return parseLocation(value) || null;
  if (field === "versionStatus") {
    return VERSION_STATUS_LABELS[value as VersionStatus] ?? String(value);
  }
  if (isLabeled(value)) return value.label;
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** Sorted keys, so that two equal JSON objects compare equal. */
const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.keys(value)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`,
      );
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
};

/**
 * Whether two values of a field are the same, as `applyObservation` compares
 * them: a foreign key by its id only, so renaming a product changes nothing,
 * and an empty string the same as null.
 */
export function sameAssetValue(field: string, a: unknown, b: unknown): boolean {
  if (FOREIGN_KEYS.has(field)) return labeledId(a) === labeledId(b);
  const empty = (v: unknown) => (v === "" || v === undefined ? null : v);
  return stableJson(empty(a)) === stableJson(empty(b));
}

/** The asset row's fields that the drawer compares sources to. */
export interface AssetGolden {
  manufacturer: { id: string; canonicalDisplayName: string } | null;
  product: { id: string; canonicalDisplayName: string } | null;
  version: { id: string; canonicalDisplayName: string } | null;
  versionStatus: VersionStatus;
  serialNumber: string | null;
  location: Json;
  hostname: string | null;
  ip: string | null;
  macAddress: string | null;
}

const asLabeled = (
  row: { id: string; canonicalDisplayName: string } | null,
): Labeled | null =>
  row ? { id: row.id, label: row.canonicalDisplayName } : null;

/** The asset's current value of a tracked field, shaped like a stored one. */
export function currentAssetValue(
  asset: AssetGolden,
  field: TrackedAssetField,
): unknown {
  switch (field) {
    case "manufacturerId":
      return asLabeled(asset.manufacturer);
    case "productId":
      return asLabeled(asset.product);
    case "versionId":
      return asLabeled(asset.version);
    default:
      return asset[field] ?? null;
  }
}

// ============================================================================
// Sources
// ============================================================================

type SourceKeyed = Pick<
  ObservationItem,
  "source" | "integrationId" | "integrationName" | "integration" | "actor"
>;

/** An observation as the source that wrote it, as `attachSources` names it. */
const entitySourceOf = (o: SourceKeyed): EntitySource => {
  switch (o.source) {
    case "INTEGRATION":
      return {
        source: o.source,
        integrationId: o.integrationId,
        name: o.integration?.name ?? o.integrationName ?? "",
        platform: o.integration?.platform ?? null,
      };
    case "MANUAL":
    case "API_CLIENT":
      return { source: o.source, actor: o.actor };
    case "AUTOMATION":
    case "EMAIL":
      return { source: o.source };
  }
};

/**
 * Which source an observation counts as: the same as on the dashboard. See
 * `sourceKey`: one per integration, one for every spreadsheet upload, and one
 * per person and API key.
 */
export const sourceKeyOf = (o: SourceKeyed): string =>
  entitySourceKey(entitySourceOf(o));

const mappingSource = (mapping: AssetSourceMapping): EntitySource => ({
  source: "INTEGRATION",
  integrationId: mapping.integration.id,
  name: mapping.integration.name,
  platform: mapping.integration.platform,
});

/** A value a source states, and the observation that last stated it. */
export interface SaidValue {
  value: Json;
  observation: ObservationItem;
  /** When the source first reported this value, in its unbroken run of it. */
  since: Date;
}

/**
 * What one source says now: its newest CREATE or SNAPSHOT, with any newer
 * PATCH on top. A PATCH holds only the fields it changed, so a person's view
 * is all of their edits since. A TOMBSTONE ends what it said before.
 *
 * @param mine one source's observations, oldest first
 */
export function sourceSays(
  mine: readonly ObservationItem[],
): Record<string, SaidValue> {
  const said: Record<string, SaidValue & { index: number }> = {};
  for (let index = mine.length - 1; index >= 0; index--) {
    const o = mine[index];
    if (o.kind === "TOMBSTONE") break;
    for (const [field, value] of Object.entries(o.fields)) {
      if (!(field in said)) {
        said[field] = { value, observation: o, since: o.observedAt, index };
      }
    }
    if (o.kind !== "PATCH") break;
  }
  // Rows are written only on a change, so walk back to the first report.
  for (const [field, entry] of Object.entries(said)) {
    for (let j = entry.index - 1; j >= 0; j--) {
      if (mine[j].kind === "TOMBSTONE") break;
      if (!Object.hasOwn(mine[j].fields, field)) continue;
      if (!sameAssetValue(field, mine[j].fields[field], entry.value)) break;
      entry.since = mine[j].observedAt;
    }
  }
  return Object.fromEntries(
    Object.entries(said).map(([field, { index: _, ...rest }]) => [field, rest]),
  );
}

/**
 * What a source says now, when it writes through more than one integration:
 * every spreadsheet upload is its own integration, but they are one source.
 * Each upload's statement of a field stands until a newer upload states that
 * field, so a file without a Location column doesn't hide an older file's.
 *
 * @param mine one source's observations, oldest first
 */
function mergedSays(
  mine: readonly ObservationItem[],
): Record<string, SaidValue> {
  const streams = new Map<string, ObservationItem[]>();
  for (const o of mine) {
    const stream = o.integrationId ?? o.integrationName ?? "";
    streams.set(stream, [...(streams.get(stream) ?? []), o]);
  }
  if (streams.size === 1) return sourceSays(mine);

  const position = new Map(mine.map((o, i) => [o.id, i]));
  const said: Record<string, SaidValue> = {};
  for (const stream of streams.values()) {
    for (const [field, value] of Object.entries(sourceSays(stream))) {
      const current = said[field];
      if (
        !current ||
        (position.get(value.observation.id) ?? 0) >
          (position.get(current.observation.id) ?? 0)
      ) {
        said[field] = value;
      }
    }
  }
  return said;
}

/** A mapping of the asset into an integration, from the asset row. */
export type AssetSourceMapping = UrlBearingMapping & {
  integration: { id: string; name: string; platform: PlatformEnum };
  lastSynced: Date | null;
};

export interface AssetSourceView {
  key: string;
  source: ProvenanceSource;
  /** The source's name, as the dashboard's Sources column shows it. */
  label: string;
  platform: PlatformEnum | null;
  /** An integration that has since been deleted. */
  removed: boolean;
  lastSynced: Date | null;
  links: { label: string; href: string }[];
  /** The source's newest observation, which may have changed nothing. */
  lastWroteAt: Date | null;
  says: Record<string, SaidValue>;
}

/** The newest sync and every link of a source's mappings. */
function mappingSummary(mappings: readonly AssetSourceMapping[]) {
  const synced = mappings.flatMap(({ lastSynced }) =>
    lastSynced ? [lastSynced.getTime()] : [],
  );
  const links = new Map(
    mappings.flatMap((m) => mappingLinks(m)).map((link) => [link.href, link]),
  );
  return {
    lastSynced: synced.length > 0 ? new Date(Math.max(...synced)) : null,
    links: [...links.values()],
  };
}

/**
 * Everyone who has said something about the asset, integrations first, then
 * any integration that maps it without having written an observation. Within a
 * kind, the most recent first, and a deleted integration last. The sources are
 * the dashboard's: see `sourceKey`.
 */
export function assetSources(
  observations: readonly ObservationItem[],
  mappings: readonly AssetSourceMapping[],
): AssetSourceView[] {
  const byKey = new Map<string, ObservationItem[]>();
  for (const o of observations) {
    const key = sourceKeyOf(o);
    byKey.set(key, [...(byKey.get(key) ?? []), o]);
  }
  const mappingsOf = (key: string) =>
    mappings.filter((m) => entitySourceKey(mappingSource(m)) === key);

  const views: AssetSourceView[] = [...byKey].map(([key, mine]) => {
    const newest = mine[mine.length - 1];
    const source = entitySourceOf(newest);
    return {
      key,
      source: newest.source,
      label: assetSourceBlock(source).name,
      platform: newest.integration?.platform ?? null,
      removed: newest.source === "INTEGRATION" && !newest.integrationId,
      ...mappingSummary(mappingsOf(key)),
      lastWroteAt: newest.observedAt,
      says: mergedSays(mine),
    };
  });

  for (const mapping of mappings) {
    const source = mappingSource(mapping);
    const key = entitySourceKey(source);
    if (views.some((view) => view.key === key)) continue;
    views.push({
      key,
      source: "INTEGRATION",
      label: assetSourceBlock(source).name,
      platform: mapping.integration.platform,
      removed: false,
      ...mappingSummary(mappingsOf(key)),
      lastWroteAt: null,
      says: {},
    });
  }

  const recency = (view: AssetSourceView) =>
    view.removed ? 0 : ((view.lastSynced ?? view.lastWroteAt)?.getTime() ?? 0);
  return views.sort(
    (a, b) =>
      SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source) ||
      recency(b) - recency(a),
  );
}

/**
 * What a source column is, for its tooltip: "Integration: Fleet", or "API key:
 * Blueflow Service". VIPER's own writes say VIPER, as the activity does.
 */
export function sourceDescription(
  view: Pick<AssetSourceView, "source" | "label" | "removed">,
): string {
  const type = SOURCE_TYPE_LABELS[view.source];
  switch (view.source) {
    case "INTEGRATION":
      return `${type}: ${view.label}${view.removed ? " (removed)" : ""}`;
    case "MANUAL":
    case "API_CLIENT":
      return `${type}: ${view.label}`;
    case "AUTOMATION":
    case "EMAIL":
      return `${type}: VIPER`;
  }
}

const isCsv = (view: Pick<AssetSourceView, "platform">) =>
  view.platform === PlatformEnum.CSV_UPLOAD;

/** One line on when a source last spoke. */
export function sourceStatusText(
  view: AssetSourceView,
  ago: (date: Date) => string,
): string {
  if (view.removed && view.lastWroteAt) {
    return `Integration removed · last wrote ${ago(view.lastWroteAt)}`;
  }
  if (view.lastSynced) return `Last synced ${ago(view.lastSynced)}`;
  if (view.source === "INTEGRATION" && isCsv(view)) {
    return "Imported from a CSV file";
  }
  if (!view.lastWroteAt) return "Not synced yet";
  return `Last wrote ${ago(view.lastWroteAt)}`;
}

// ============================================================================
// Who set each field
// ============================================================================

type Change = HistoryItem["changes"][number];

export interface FieldSetter {
  item: HistoryItem;
  change: Change;
}

/** The newest change of each field, which says who set its current value. */
export function fieldSetters(
  history: readonly HistoryItem[],
): Record<string, FieldSetter> {
  const setters: Record<string, FieldSetter> = {};
  for (const item of history) {
    for (const change of item.changes) setters[change.field] = { item, change };
  }
  return setters;
}

/** Who made a write: an integration's name, or the kind of source and person. */
export function writerLabel(
  item: Pick<HistoryItem, "source" | "integrationName" | "actor">,
): string {
  switch (item.source) {
    case "INTEGRATION":
      return item.integrationName ?? SOURCE_TYPE_LABELS.INTEGRATION;
    case "MANUAL":
    case "API_CLIENT":
      return `${SOURCE_TYPE_LABELS[item.source]} · ${personName(item.actor)}`;
    default:
      return SOURCE_TYPE_LABELS[item.source];
  }
}

// ============================================================================
// Fields by source
// ============================================================================

export interface MatrixCell {
  text: string | null;
  /** The source's value isn't the asset's. */
  differs: boolean;
  /** This source's write set the asset's current value. */
  setsCurrent: boolean;
  /** The observation that said it changed the asset. */
  applied: boolean;
  since: Date;
  /** Which upload said it, in the spreadsheet source that merges them all. */
  via: string | null;
  /** Follows the source's product. */
  derived?: boolean;
}

export interface MatrixRow {
  field: TrackedAssetField | "deviceType";
  label: string;
  currentText: string | null;
  setter: FieldSetter | null;
  /** The value is a column default, which no source set. */
  isDefault: boolean;
  derived: boolean;
  /** By source key. Missing when the source said nothing about the field. */
  cells: Record<string, MatrixCell>;
}

/** One row per tracked field, and the device type that follows the product. */
export function fieldsBySource({
  asset,
  deviceType,
  sources,
  setters,
  provenance,
}: {
  asset: AssetGolden;
  /** The asset's current device type. */
  deviceType: string | null;
  sources: readonly AssetSourceView[];
  /** `fieldSetters` of the history. */
  setters: Record<string, FieldSetter>;
  provenance: AssetProvenance;
}): MatrixRow[] {
  const applied = new Set(
    provenance.history.flatMap((item) =>
      item.changes.map((change) => `${item.id}:${change.field}`),
    ),
  );
  const keyOfObservation = new Map(
    provenance.observations.map((o) => [o.id, sourceKeyOf(o)]),
  );

  const rows: MatrixRow[] = [];
  for (const { field, label } of TRACKED_ASSET_FIELDS) {
    const current = currentAssetValue(asset, field);
    const setter = setters[field] ?? null;
    const cells: Record<string, MatrixCell> = {};
    for (const source of sources) {
      const said = source.says[field];
      if (!said) continue;
      const differs = !sameAssetValue(field, said.value, current);
      cells[source.key] = {
        text: displayAssetValue(field, said.value),
        differs,
        setsCurrent:
          !differs &&
          !!setter &&
          keyOfObservation.get(setter.item.id) === source.key,
        applied: applied.has(`${said.observation.id}:${field}`),
        since: said.since,
        via: isCsv(source) ? uploadOf(said) : null,
      };
    }
    rows.push({
      field,
      label,
      currentText: displayAssetValue(field, current),
      setter,
      isDefault: !setter && field === "versionStatus",
      derived: false,
      cells,
    });

    if (field === "productId") {
      const typeCells: Record<string, MatrixCell> = {};
      for (const source of sources) {
        const said = source.says.productId;
        if (!said) continue;
        const productId = labeledId(said.value);
        const text = productId
          ? (provenance.productDeviceTypes[productId] ?? null)
          : null;
        typeCells[source.key] = {
          text,
          differs: text !== deviceType,
          setsCurrent: false,
          applied: false,
          since: said.since,
          via: null,
          derived: true,
        };
      }
      rows.push({
        field: "deviceType",
        label: "Device Type",
        currentText: deviceType,
        setter: null,
        isDefault: false,
        derived: true,
        cells: typeCells,
      });
    }
  }
  return rows;
}

const uploadOf = ({ observation: o }: SaidValue): string | null =>
  o.integration?.name ?? o.integrationName;

/** A row where some source disagrees with the asset. */
export const rowDiffers = (row: MatrixRow): boolean =>
  Object.values(row.cells).some((cell) => cell.differs);

// ============================================================================
// Activity
// ============================================================================

export interface ActivityEntry {
  item: HistoryItem;
  /** The source key of the write, for filtering by source. */
  sourceKey: string;
}

/** The asset's history, newest first, each write with its source's key. */
export function assetActivity(provenance: AssetProvenance): ActivityEntry[] {
  const keyOfObservation = new Map(
    provenance.observations.map((o) => [o.id, sourceKeyOf(o)]),
  );
  return [...provenance.history].reverse().map((item) => ({
    item,
    sourceKey:
      keyOfObservation.get(item.id) ??
      sourceKeyOf({ ...item, integrationId: null, integration: null }),
  }));
}
