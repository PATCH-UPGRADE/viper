import "server-only";
import { AffectedStatus } from "@/generated/prisma";
import type {
  AffectedAssetsSummary,
  DirectAssetGroupSummary,
  DirectlyLinkedAsset,
  MatchingWithLabels,
} from "../types";

// ============================================================================
// Affected-assets triage bucketing
// ============================================================================
//
// Sorts the assets of a device group matching into triage buckets.
// Since we have fewer issues than assets, fetch `Issue` rows, and fetch assets
// later per (matching, bucket) via `getAffectedAssetsPage`

export const AFFECTED_BUCKETS = [
  "AFFECTED",
  "UNDER_INVESTIGATION",
  "NOT_AFFECTED",
  "NO_ISSUES",
] as const;

export type AffectedBucket = (typeof AFFECTED_BUCKETS)[number];

const TRIAGE_BUCKETS = [
  "AFFECTED",
  "UNDER_INVESTIGATION",
  "NOT_AFFECTED",
] as const;

type TriageBucket = (typeof TRIAGE_BUCKETS)[number];

/**
 * How to select a (matching, bucket)'s asset rows in a paginated query:
 * - `allExcept`: every asset of the matching except the listed overrides.
 * - `only`: just the listed override assets.
 */
export type AssetPageFilter =
  | { kind: "allExcept"; excludedAssetIds: string[] }
  | { kind: "only"; assetIds: string[] };

export type MatchingBucketResult = { count: number; filter: AssetPageFilter };

export type ComputeMatchingBucketsInput = {
  /** vulnerability id to issue status */
  matchingStatusByVuln: Record<string, AffectedStatus>;
  /** Asset-level override Issues belonging to this matching. */
  overrides: {
    assetId: string;
    statusByVuln: Record<string, AffectedStatus>;
  }[];
  /** Total assets the matching resolves to. */
  totalAssetCount: number;
  /** Whether a source record of the notification maps this matching. */
  isNotificationLinked: boolean;
  unknownVersionAssetCount?: number;
};

/** The triage buckets a set of effective statuses places an asset into. */
function triageBucketsFor(
  statuses: Iterable<AffectedStatus>,
): Set<TriageBucket> {
  const set = new Set<AffectedStatus>(statuses);
  const out = new Set<TriageBucket>();
  if (set.has(AffectedStatus.AFFECTED)) out.add("AFFECTED");
  if (set.has(AffectedStatus.UNDER_INVESTIGATION))
    out.add("UNDER_INVESTIGATION");
  // Not affected only when NOT_AFFECTED and not also AFFECTED for another vuln.
  if (
    set.has(AffectedStatus.NOT_AFFECTED) &&
    !set.has(AffectedStatus.AFFECTED)
  ) {
    out.add("NOT_AFFECTED");
  }
  return out;
}

/**
 * Compute, for one device group matching, the buckets it appears in — each with
 * its asset count and the filter used to page its rows. Buckets with zero assets
 * are omitted.
 */
export function computeMatchingBuckets(
  input: ComputeMatchingBucketsInput,
): Partial<Record<AffectedBucket, MatchingBucketResult>> {
  const {
    matchingStatusByVuln,
    overrides,
    totalAssetCount,
    isNotificationLinked,
    unknownVersionAssetCount = 0,
  } = input;
  const defaultStatuses = Object.values(matchingStatusByVuln);
  const hasAnyIssue = defaultStatuses.length > 0 || overrides.length > 0;

  let result: Partial<Record<AffectedBucket, MatchingBucketResult>>;

  // No issues at all: a notification-linked matching renders as a plain card;
  // an issue-referenced-only matching with no issues here contributes nothing.
  if (!hasAnyIssue) {
    if (isNotificationLinked && totalAssetCount > 0) {
      return {
        NO_ISSUES: {
          count: totalAssetCount,
          filter: { kind: "allExcept", excludedAssetIds: [] },
        },
      };
    }
    return {};
  } else {
    const defaultBuckets = triageBucketsFor(defaultStatuses);

    // Each override asset's effective status set = override merged over the
    // matching defaults, so a partial override still inherits the other vulns.
    const overrideBuckets = overrides.map((o) => ({
      assetId: o.assetId,
      buckets: triageBucketsFor(
        Object.values({ ...matchingStatusByVuln, ...o.statusByVuln }),
      ),
    }));
    result = {};
    for (const bucket of TRIAGE_BUCKETS) {
      if (defaultBuckets.has(bucket)) {
        // Every non-override asset is in this bucket; drop overrides that aren't.
        const excludedAssetIds = overrideBuckets
          .filter((o) => !o.buckets.has(bucket))
          .map((o) => o.assetId);
        const count = totalAssetCount - excludedAssetIds.length;
        if (count > 0) {
          result[bucket] = {
            count,
            filter: { kind: "allExcept", excludedAssetIds },
          };
        }
      } else {
        // Only override assets that individually land in this bucket.
        const assetIds = overrideBuckets
          .filter((o) => o.buckets.has(bucket))
          .map((o) => o.assetId);
        if (assetIds.length > 0) {
          result[bucket] = {
            count: assetIds.length,
            filter: { kind: "only", assetIds },
          };
        }
      }
    }
  }

  if (unknownVersionAssetCount > 0) {
    const existing = result.UNDER_INVESTIGATION;
    result.UNDER_INVESTIGATION = {
      count: (existing?.count ?? 0) + unknownVersionAssetCount,
      filter: existing?.filter ?? { kind: "only", assetIds: [] },
    };
  }

  return result;
}

export type MatchingBucketGroup = {
  mappingId: string | null;
  deviceGroupMatching: MatchingWithLabels;
  statusByVuln: Record<string, AffectedStatus>; // vuln id to Issue Status
  notesByVuln: Record<string, string>; // vuln id to issue notes (string concat)
  buckets: Partial<Record<AffectedBucket, MatchingBucketResult>>;
};

/** The single triage bucket a matching-level status maps to (FIXED is filtered upstream). */
export function bucketForStatus(status: AffectedStatus): TriageBucket | null {
  switch (status) {
    case AffectedStatus.AFFECTED:
      return "AFFECTED";
    case AffectedStatus.UNDER_INVESTIGATION:
      return "UNDER_INVESTIGATION";
    case AffectedStatus.NOT_AFFECTED:
      return "NOT_AFFECTED";
    default:
      return null;
  }
}

/**
 * The notes of the issues whose status maps to `bucket`, one per line, so a
 * row in one bucket does not show a note from another bucket.
 */
export function notesForBucket(
  issues: { status: AffectedStatus; statusNotes: string | null }[],
  bucket: AffectedBucket,
): string | null {
  const notes = issues
    .filter((i) => i.statusNotes && bucketForStatus(i.status) === bucket)
    .map((i) => i.statusNotes);
  return [...new Set(notes)].join("\n") || null;
}

/**
 * Flatten per-matching bucket results into the four summary arrays consumed by
 * the affected-assets tab. Counts only — no asset rows.
 */
export function buildAffectedAssetsSummary(
  groups: MatchingBucketGroup[],
): AffectedAssetsSummary {
  const summary: AffectedAssetsSummary = {
    AFFECTED: [],
    UNDER_INVESTIGATION: [],
    NOT_AFFECTED: [],
    NO_ISSUES: [],
  };
  for (const group of groups) {
    for (const bucket of AFFECTED_BUCKETS) {
      const res = group.buckets[bucket];
      if (res && res.count > 0) {
        // Only show a matching-level note on the bucket its status maps to.
        const notesByVuln: Record<string, string> = {};
        for (const [vulnId, note] of Object.entries(group.notesByVuln)) {
          if (bucketForStatus(group.statusByVuln[vulnId]) === bucket) {
            notesByVuln[vulnId] = note;
          }
        }
        summary[bucket].push({
          mappingId: group.mappingId,
          deviceGroupMatching: group.deviceGroupMatching,
          assetCount: res.count,
          notesByVuln,
        });
      }
    }
  }
  return summary;
}

export type DirectAssetInput = {
  asset: Omit<DirectlyLinkedAsset, "statusNotes">;
  manufacturer: DirectAssetGroupSummary["manufacturer"];
  product: DirectAssetGroupSummary["product"];
  /** The asset's own issues for the vulnerabilities of the notification. */
  issues: { status: AffectedStatus; statusNotes: string | null }[];
};

/**
 * Add the directly named assets to the summary, one group per product in each
 * bucket. An asset with no issue is not yet triaged. An asset whose issues are
 * all FIXED lands in no bucket, as a fixed asset of a matching does.
 */
export function addDirectAssets(
  summary: AffectedAssetsSummary,
  inputs: DirectAssetInput[],
): void {
  for (const bucket of AFFECTED_BUCKETS) {
    const groups = new Map<
      string,
      Omit<DirectAssetGroupSummary, "assetCount">
    >();
    for (const { asset, manufacturer, product, issues } of inputs) {
      const inBucket =
        bucket === "NO_ISSUES"
          ? issues.length === 0
          : triageBucketsFor(issues.map((i) => i.status)).has(bucket);
      if (!inBucket) continue;

      const key = `${asset.manufacturerId}:${asset.productId}`;
      const group = groups.get(key) ?? {
        manufacturer,
        product,
        directAssets: [],
      };
      group.directAssets.push({
        ...asset,
        statusNotes: notesForBucket(issues, bucket),
      });
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      summary[bucket].push({ ...group, assetCount: group.directAssets.length });
    }
  }
}
