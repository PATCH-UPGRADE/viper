import "server-only";
import {
  AffectedStatus,
  type Prisma,
  type VexJustification,
  VulnerabilitySource,
} from "@/generated/prisma";
import type { TransactionClient } from "@/lib/db";
import { type MatchingIdentity, unionMatching } from "@/lib/device-matching";
import { findOrCreateMatchingInTx } from "@/lib/router-utils";

/**
 * Which source wins when records disagree about one product: vendor > TA3 > manual
 * Every other source ranks below these, and the most recent of them wins.
 */
const SOURCE_PRECEDENCE: VulnerabilitySource[] = [
  VulnerabilitySource.VENDOR_ADVISORY,
  VulnerabilitySource.TA3,
];

type ResolvableReport = {
  status: AffectedStatus;
  source: VulnerabilitySource;
  updatedAt: Date;
};

export function winningReport<T extends ResolvableReport>(
  reports: T[],
): T | null {
  let winner: T | null = null;
  for (const report of reports) {
    if (winner === null || outranks(report, winner)) {
      winner = report;
    }
  }
  return winner;
}

/** The winning report's status, or null when there are no reports. */
export function resolveAffectedStatus(
  reports: ResolvableReport[],
): AffectedStatus | null {
  return winningReport(reports)?.status ?? null;
}

function outranks(candidate: ResolvableReport, current: ResolvableReport) {
  const candidateRank = rankOf(candidate.source);
  const currentRank = rankOf(current.source);
  if (candidateRank !== currentRank) return candidateRank < currentRank;
  return candidate.updatedAt.getTime() > current.updatedAt.getTime();
}

// An unranked source sorts after every ranked one.
function rankOf(source: VulnerabilitySource) {
  const index = SOURCE_PRECEDENCE.indexOf(source);
  return index === -1 ? SOURCE_PRECEDENCE.length : index;
}

/** One product a record reports on, with its device resolved to canonical ids. */
export type ReportInput = {
  matching: MatchingIdentity;
  status: AffectedStatus;
  justification?: VexJustification | null;
  impactStatement?: string | null;
  fixedVersions?: string[];
};

const matchingIdentityInclude = {
  deviceGroupMatching: {
    include: { version: { select: { canonicalName: true } } },
  },
} satisfies Prisma.AffectedInclude;

/**
 * The Affected row of `vulnerabilityId` for this report's product, created or widened so its
 * rule covers the reported version. One row per product; a
 * second row only when the VERS parser can't express the union (unionMatching).
 */
async function affectedRowFor(
  tx: TransactionClient,
  vulnerabilityId: string,
  report: ReportInput,
) {
  const incoming = report.matching;
  const rows = await tx.affected.findMany({
    where: {
      vulnerabilityId,
      deviceGroupMatching: {
        manufacturerId: incoming.manufacturerId,
        productId: incoming.productId,
      },
    },
    include: {
      ...matchingIdentityInclude,
      reports: { select: { status: true, justification: true } },
    },
    orderBy: { createdAt: "asc" },
  });

  const exactRow = rows.find(
    ({ deviceGroupMatching: m }) =>
      m.versionId === incoming.versionId &&
      m.versionRange === incoming.versionRange &&
      m.versionStatus === incoming.versionStatus,
  );
  if (exactRow) return exactRow.id;

  for (const row of rows) {
    const current: MatchingIdentity = {
      ...row.deviceGroupMatching,
      versionName: row.deviceGroupMatching.version?.canonicalName ?? null,
    };
    const union = unionMatching(current, incoming);
    if (union === null) continue;
    if (union === current) return row.id;

    // widen only when every report on the row says what this one says. otherwise
    // the new version get its own row, so its status isn't behind another version
    const sameClaim = row.reports.every(
      (r) =>
        r.status === report.status &&
        r.justification === (report.justification ?? null),
    );
    if (!sameClaim) continue;

    const widenedId = await findOrCreateMatchingInTx(tx, union);
    const clash = await tx.affected.findUnique({
      where: {
        vulnerabilityId_deviceGroupMatchingId: {
          vulnerabilityId,
          deviceGroupMatchingId: widenedId,
        },
      },
      select: { id: true },
    });
    if (clash) return clash.id;
    await tx.affected.update({
      where: { id: row.id },
      data: { deviceGroupMatchingId: widenedId },
    });
    return row.id;
  }

  const deviceGroupMatchingId = await findOrCreateMatchingInTx(tx, {
    manufacturerId: incoming.manufacturerId,
    productId: incoming.productId,
    versionId: incoming.versionId,
    versionRange: incoming.versionRange,
    versionStatus: incoming.versionStatus,
  });
  const created = await tx.affected.create({
    data: { vulnerabilityId, deviceGroupMatchingId },
    select: { id: true },
  });
  return created.id;
}

export async function replaceRecordReports(
  tx: TransactionClient,
  recordId: string,
  vulnerabilityId: string,
  reports: ReportInput[],
) {
  const touched = new Set<string>();

  for (const report of reports) {
    const affectedId = await affectedRowFor(tx, vulnerabilityId, report);

    touched.add(affectedId);

    const fields = {
      status: report.status,
      justification: report.justification ?? null,
      impactStatement: report.impactStatement ?? null,
      fixedVersions: report.fixedVersions ?? [],
    };
    await tx.affectedReport.upsert({
      where: { affectedId_recordId: { affectedId, recordId } },
      create: { affectedId, recordId, ...fields },
      update: fields,
    });
  }

  // Reports this record no longer makes.
  const dropped = await tx.affectedReport.findMany({
    where: { recordId, affectedId: { notIn: [...touched] } },
    select: { affectedId: true },
  });
  const droppedIds = dropped.map((r) => r.affectedId);
  await tx.affectedReport.deleteMany({
    where: { recordId, affectedId: { in: droppedIds } },
  });
  for (const id of droppedIds) touched.add(id);

  await refreshAffected(tx, [...touched]);
}

export async function refreshAffected(
  tx: TransactionClient,
  affectedIds: string[],
) {
  if (affectedIds.length === 0) return;

  const rows = await tx.affected.findMany({
    where: { id: { in: affectedIds } },
    select: {
      id: true,
      reports: {
        select: {
          status: true,
          updatedAt: true,
          record: { select: { source: true } },
        },
      },
      issue: {
        select: {
          status: true,
          _count: {
            select: {
              assets: true,
              workOrderTickets: true,
              issueRemediations: true,
              questions: true,
            },
          },
        },
      },
    },
  });

  const orphanIds: string[] = [];
  const needIssue: string[] = [];
  for (const row of rows) {
    const status = resolveAffectedStatus(
      row.reports.map((r) => ({
        status: r.status,
        source: r.record.source,
        updatedAt: r.updatedAt,
      })),
    );
    if (status === null) {
      const hospitalActed =
        row.issue !== null &&
        (row.issue.status !== null ||
          Object.values(row.issue._count).some((n) => n > 0));
      if (!hospitalActed) orphanIds.push(row.id);
      continue;
    }
    await tx.affected.update({ where: { id: row.id }, data: { status } });
    if (row.issue === null && status !== AffectedStatus.NOT_AFFECTED) {
      needIssue.push(row.id);
    }
  }

  if (orphanIds.length > 0) {
    await tx.affected.deleteMany({ where: { id: { in: orphanIds } } });
  }
  if (needIssue.length > 0) {
    await tx.issue.createMany({
      data: needIssue.map((affectedId) => ({ affectedId })),
      skipDuplicates: true,
    });
  }
}
