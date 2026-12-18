import { AffectedStatus, type IssueStatus } from "@/generated/prisma";
import type { MatchingLike } from "@/lib/device-matching";

const STATUS_SEVERITY: AffectedStatus[] = [
  AffectedStatus.AFFECTED,
  AffectedStatus.UNDER_INVESTIGATION,
  AffectedStatus.NOT_AFFECTED,
  AffectedStatus.FIXED,
];

export type ResolvableAffected = {
  id: string;
  vulnerabilityId: string;
  status: AffectedStatus;
  deviceGroupMatching: MatchingLike;
};

// Higher is more specific: exact version > range > product > manufacturer wildcard.
function specificity(matching: MatchingLike): number {
  if (matching.productId === null) return 0;
  if (matching.versionId !== null) return 3;
  if (matching.versionRange !== null) return 2;
  return 1;
}

function takesPrecedence(
  candidate: ResolvableAffected,
  current: ResolvableAffected,
): boolean {
  const bySpecificity =
    specificity(candidate.deviceGroupMatching) -
    specificity(current.deviceGroupMatching);
  if (bySpecificity !== 0) return bySpecificity > 0;
  const bySeverity =
    STATUS_SEVERITY.indexOf(candidate.status) -
    STATUS_SEVERITY.indexOf(current.status);
  if (bySeverity !== 0) return bySeverity < 0;
  return candidate.id < current.id;
}

export function pickAffectedPerVulnerability<T extends ResolvableAffected>(
  matching: T[],
): T[] {
  const byVulnerability = new Map<string, T>();
  for (const affected of matching) {
    const current = byVulnerability.get(affected.vulnerabilityId);
    if (!current || takesPrecedence(affected, current)) {
      byVulnerability.set(affected.vulnerabilityId, affected);
    }
  }
  return [...byVulnerability.values()];
}

export function effectiveStatus(
  affectedStatus: AffectedStatus,
  issueStatus: IssueStatus | null,
  assetException: { status: IssueStatus | null } | undefined,
): AffectedStatus {
  if (assetException !== undefined) {
    return assetException.status ?? affectedStatus;
  }
  return issueStatus ?? affectedStatus;
}
