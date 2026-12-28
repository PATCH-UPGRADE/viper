// turns the agent's structured output into deterministic write ops and
// applies them to the database.

import "server-only";
import { refreshAffected } from "@/features/vulnerabilities/server/affected"; 
import { upsertSourceRecord } from "@/features/vulnerabilities/server/records"; 
import { 
  type AffectedStatus, 
  type ConfidenceLevel, 
  type IssueJustification, 
  type IssueStatus, 
  VulnerabilitySource, 
} from "@/generated/prisma"; 
import prisma from "@/lib/db";
import type { VexContext } from "./context";
import type {
  VexNotAffectedJustification, VexResult
} from "./tools";

export type VexApplySummary = { updated: number; created: number };

type ProductReportOp = {
  affectedId: string;
  vulnerabilityId: string;
  status: AffectedStatus;
  justification: VexNotAffectedJustification | null;
  confidence: ConfidenceLevel;
  notes: string;
};
type IssueUpdateOp = { 
  issueId: string;
  status: IssueStatus;
  justification: IssueJustification | null;
  confidence: ConfidenceLevel;
  notes: string;
}
type AssetOverrideOp = {
  issueId: string;
  assetId: string;
  status: IssueStatus | null;
  justification: IssueJustification | null;
  notes: string;
};

/** Normalize a status value, dropping NOT_AFFECTED without a justification. */
function normalizeStatus<S extends string, J extends string>( 
  status: { status: S; justification?: J | null } | null | undefined, 
): { status: S; justification: J | null } | null { 
  if (!status?.status) return null;
  if (status.status === "NOT_AFFECTED") {
    if (!status.justification) return null;
    return { status: status.status, justification: status.justification };
  }
  return { status: status.status, justification: null };
}

/**
 * Turn an agent VexResult into deterministic write ops. Pure + guarded (no DB):
 * skips ids that aren't baseline issues in context (hallucinations), skips
 * NOT_AFFECTED without a justification, and skips asset overrides whose id isn't
 * reachable through the issue.
 */
export function planVexWrites(
  context: VexContext,
  result: VexResult,
): {
  productReports: ProductReportOp[]; 
  issueUpdates: IssueUpdateOp[]; 
  assetOverrides: AssetOverrideOp[];  } {
  const issuesById = new Map(context.issues.map((i) => [i.affectedId, i]));
  const productReports: ProductReportOp[] = []; 
  const issueUpdates: IssueUpdateOp[] = [];
  const assetOverrides: AssetOverrideOp[] = [];

  for (const [affectedId, value] of Object.entries(result)) {
    const ctx = issuesById.get(affectedId);
    if (!ctx || !value) continue; // hallucinated id or no-change

    const confidence: ConfidenceLevel =
      value.confidence === "Matched" ? "Matched" : "NeedsReview";

    // Group-level update only when a status was supplied. A determination may
    // carry only asset overrides, leaving the device-group issue untouched.
    const norm = normalizeStatus(value.status);
    if (norm) {
        productReports.push({ 
        affectedId, 
        vulnerabilityId: ctx.vulnerabilityId, 
        status: norm.status, 
        justification: norm.justification, 
        confidence, 
        notes: value.reasonWhy ?? "", 
      }); 
    }

    const issueId = ctx.issueId;
    if (issueId === null) continue;
    const decision = normalizeStatus(value.hospitalDecision);
    if (decision) { 
      issueUpdates.push({
        issueId,
        status: decision.status, 
        justification: decision.justification, 
        confidence,
        notes: value.reasonWhy ?? "",
      });
    }

    for (const override of value.assets ?? []) {
      if (!ctx.assetIds.includes(override.id)) continue; // out-of-scope asset
      const aNorm = normalizeStatus(override.status);
      if (override.status !== null && !aNorm) continue;
      assetOverrides.push({
        issueId,
        assetId: override.id,
        status: aNorm?.status ?? null, 
        justification: aNorm?.justification ?? null, 
        notes: override.reasonWhy ?? "",
      });
    }
  }

  return { productReports, issueUpdates, assetOverrides  };
}

/** Apply planned VEX writes to the database in a single transaction. */
export async function applyVexDeterminations(
  context: VexContext,
  result: VexResult,
): Promise<VexApplySummary> {
  const { productReports, issueUpdates, assetOverrides } = planVexWrites(context, result);
const recordIds = new Map<string, string>(); // vulnerabilityId → INBOX record id 
  for (const { vulnerabilityId } of productReports) { 
    if (recordIds.has(vulnerabilityId)) continue; 
    const { recordId } = await upsertSourceRecord(vulnerabilityId, { 
      source: VulnerabilitySource.INBOX, 
      sourceId: context.sourceRecordId, 
    }); 
    recordIds.set(vulnerabilityId, recordId); 
  }
  await prisma.$transaction(async (tx) => {
    for (const op of productReports) { 
      const recordId = recordIds.get(op.vulnerabilityId); 
      if (!recordId) continue; // set above for every op 
      const fields = { 
        status: op.status, 
        justification: op.justification, 
        statusConfidence: op.confidence, 
        impactStatement: op.notes, // the question and answer prompts read the reason here 
      }; 
      await tx.affectedReport.upsert({ 
        where: { affectedId_recordId: { affectedId: op.affectedId, recordId } }, 
        create: { affectedId: op.affectedId, recordId, ...fields }, 
        update: fields, 
      }); 
    } 
    // Recompute each row's product status; opens the Issue of a row that stopped being NOT_AFFECTED. 
    await refreshAffected( 
      tx, 
      productReports.map((op) => op.affectedId), 
    ); 
    for (const op of issueUpdates) {
      await tx.issue.update({
        where: { id: op.issueId },
        data: {
          status: op.status,
          justification: op.justification,
          statusConfidence: op.confidence,
          statusNotes: op.notes,
        },
      });
    }

    for (const op of assetOverrides) {
       const fields = { 
        status: op.status, 
        justification: op.justification, 
        statusNotes: op.notes, 
      }; 
      await tx.issueAsset.upsert({ 
        where: { issueId_assetId: { issueId: op.issueId, assetId: op.assetId } }, 
        create: { issueId: op.issueId, assetId: op.assetId, ...fields }, 
        update: fields, 
    }
  });

  return { updated: productReports.length + issueUpdates.length, created: assetOverrides.length };
}
