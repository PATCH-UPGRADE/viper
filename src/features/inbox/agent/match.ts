// LLM compares extracted potential db items (eg, device group) with potential
// VIPER matches and makes decisions to link them to the notification/update a
// db item/create a new one

import "server-only";
import { z } from "zod";
import {
  impactRowsUpdate,
  impactScalarData,
  impactStateSelect,
  statedImpactFields,
} from "@/features/remediations/impact";
import type { ConfidenceLevel, Prisma } from "@/generated/prisma";
import prisma, { type TransactionClient } from "@/lib/db";
import { matchingVersionFields } from "@/lib/device-matching";
import { createChatModel } from "@/lib/llm/chat-model";
import { deviceIdentityInline } from "@/lib/markdown";
import { assetEntity } from "@/lib/provenance/asset";
import { sourceRecordOrigin } from "@/lib/provenance/origin";
import { resolveMatchingId } from "@/lib/router-utils";
import { notRejected } from "../types";
import {
  addManufacturerAlias,
  addProductAlias,
  enrichAssetIdentifiers,
  enrichVersionUdi,
  recordInboxCvss,
} from "../utils";
import type { Candidates } from "./candidate-search";
import type { ExtractResult } from "./extract";

// Fields the LLM may set when creating/updating a device group. Kept flat and
// optional so the schema stays a top-level object (tool-schema requirement).
const detailsFieldsSchema = z.object({
  udi: z.string().nullish(),
  manufacturer: z.string().nullish(),
  modelName: z.string().nullish(),
  version: z.string().nullish(),
  versionRange: z.string().nullish(),
  cveId: z
    .string()
    .regex(/^CVE-\d{4}-\d{4,}$/i)
    .nullish(),
  description: z.string().nullish(),
  cvssScore: z.number().min(0).max(10).nullish(),
  cvssVector: z.string().nullish(),
  macAddress: z.string().nullish(),
  serialNumber: z.string().nullish(),
});

const decisionSchema = z.object({
  kind: z.enum([
    "deviceGroupMatching",
    "vulnerability",
    "remediation",
    "asset",
  ]),
  op: z.enum(["link", "update", "create"]),
  // The id of an existing candidate to link/update. Omitted for create.
  targetId: z.string().nullish(),
  extractedIndex: z.number().int().min(1).nullish(),
  // The LLM may only express these two — Confirmed is reserved for humans.
  confidence: z.enum(["NeedsReview", "Matched"]),
  reasonWhy: z.string(),
  fields: detailsFieldsSchema.nullish(),
});

const matchSchema = z.object({
  decisions: z.array(decisionSchema).default([]),
});

export type Decision = z.infer<typeof decisionSchema>;

// Every link lands on the source record that named the entity. A work order
// extracted from that record also gets the device groups on its own table, so
// a ticket never reads them through its source records.
export type MatchOwner = {
  sourceRecordId: string;
  workOrderTicketId?: string;
};

// Each linked asset takes about ten sequential queries, so a notification that
// names many of them can pass Prisma's five-second default.
const APPLY_TIMEOUT_MS = 20_000;

export type MatchSummary = {
  linked: number;
  updated: number;
  created: number;
  skipped: number;
};

const SYSTEM_PROMPT = `You are a matching agent for a hospital cybersecurity platform. You connect entities referenced in a security notification to records in the database.

You are given, for each entity extracted from the notification, a list of candidate database records found by identifier search.

For each extracted device group, choose exactly ONE action:
- "link": the device group clearly matches an existing candidate. Set targetId to that candidate's id.
- "update": the device group matches an existing candidate, but the notification contains additional/missing identifier info worth saving (e.g. a versionRange the record lacks). Set targetId to that candidate's id and put the new values in fields.
- "create": none of the candidates match. Put the device group's identifiers in fields. Manufacturer is required to create — if you cannot supply one, prefer "link" to the closest candidate or omit the decision entirely.

For each extracted Vulnerability, choose exactly ONE action:
- "link": the vulnerability clearly matches an existing candidate (same CVE id). Set targetId to that candidate's id.
- "update": matches an existing candidate, but the notification has new info worth saving (cvssScore, cvssVector, description). Set targetId and put the new values in fields.

For each extracted Remediation, choose exactly ONE action:
- "link": the remediation clearly matches an existing candidate. Set targetId to that candidate's id.
- "update": matches an existing candidate, but the notification has new info worth saving: a better description, or impact the candidate lacks (statesImpact lists what the notification says; hasImpact lists what the candidate already has). Set targetId, put a new description in fields if there is one, and set extractedIndex to the remediation's # number.

For each extracted Asset, choose exactly ONE action:
- "link": the asset clearly matches an existing candidate (same IP/hostname/Mac Address/serial number). Set targetId to that candidate's id. If the notification states a MAC address or serial number the matched record is missing, include it in fields so it can be saved.

CONFIDENCE (you may only use these two):
- "Matched": strong identifier match (same CVE id, same IP/hostname/MAC address/serial number, or same manufacturer + model).
- "NeedsReview": plausible but uncertain match, or a newly created record that a human should verify.

Always give a concise reasonWhy explaining the match. Only emit decisions you are reasonably confident about; it is fine to return fewer decisions than extracted entities.`;

function renderCandidates(candidates: Candidates): string {
  const sections: string[] = [];

  if (
    candidates.deviceGroups.length === 0 &&
    candidates.vulnerabilities.length === 0 &&
    candidates.remediations.length === 0 &&
    candidates.assets.length === 0
  ) {
    return "(no entities extracted)";
  }

  if (candidates.deviceGroups.length > 0) {
    sections.push(
      candidates.deviceGroups
        .map((entry, i) => {
          const e = entry.extracted;
          const extractedLine = `Device group #${i + 1} extracted: ${deviceIdentityInline(e)}`;
          const matches =
            entry.matches.length > 0
              ? entry.matches
                  .map(
                    (m) =>
                      `    - id: ${m.id} | manufacturer: ${m.manufacturer ?? "(none)"} | modelName: ${m.modelName ?? "(none)"} | version: ${m.version ?? "(none)"}`,
                  )
                  .join("\n")
              : "    - (no candidates found)";
          return `${extractedLine}\n  Candidates:\n${matches}`;
        })
        .join("\n\n"),
    );
  }

  if (candidates.vulnerabilities.length > 0) {
    sections.push(
      "\n" +
        candidates.vulnerabilities
          .map((entry, i) => {
            const e = entry.extracted;
            const line = `Vulnerability #${i + 1} extracted: cveId=${e.cveId ?? "?"} | cvssScore: ${e.cvssScore ?? "?"} | cvssVector: ${e.cvssVector ?? "?"}`;
            const matches =
              entry.matches.length > 0
                ? entry.matches
                    .map(
                      (m) =>
                        ` - id: ${m.id} | displayId: ${m.displayId} | cvssScore: ${m.cvssScore ?? "(none)"} | cvssVector: ${m.cvssVector ?? "(none)"}`,
                    )
                    .join("\n")
                : "    - (no candidates found)";

            return `${line}\n Candidates: \n${matches}`;
          })
          .join("\n\n"),
    );
  }

  if (candidates.remediations.length > 0) {
    sections.push(
      "\n" +
        candidates.remediations
          .map((entry, i) => {
            const e = entry.extracted;
            const statesImpact = e.impact ? statedImpactFields(e.impact) : [];
            const line = `Remediations #${i + 1} extracted: linkedtoCveIds=${e.linkedCveIds?.join(", ") || "?"} | description=${e.description ?? "?"} | statesImpact=${statesImpact.join(", ") || "(none)"}`;
            const matches =
              entry.matches.length > 0
                ? entry.matches
                    .map(
                      (m) =>
                        ` - id: ${m.id} | linkedtoCveIds: ${m.linkedCveIds.join(", ") || "(none)"} | description: ${m.description ?? "(none)"} | hasImpact: ${m.statedImpactFields.join(",") || "(none)"}`,
                    )
                    .join("\n")
                : "    - (no candidates found)";

            return `${line}\n Candidates: \n${matches}`;
          })
          .join("\n\n"),
    );
  }

  if (candidates.assets.length > 0) {
    sections.push(
      "\n" +
        candidates.assets
          .map((entry, i) => {
            const e = entry.extracted;
            const line = `Asset #${i + 1} extracted: ip=${e.ip ?? "?"} | hostname=${e.hostname ?? "?"} | macAddress=${e.macAddress ?? "?"} | serialNumber=${e.serialNumber ?? "?"}`;
            const matches =
              entry.matches.length > 0
                ? entry.matches
                    .map(
                      (m) =>
                        ` - id: ${m.id} | ip: ${m.ip ?? "(none)"} | hostname: ${m.hostname ?? "(none)"} | macAddress: ${m.macAddress ?? "(none)"} | serialNumber=${m.serialNumber ?? "(none)"}`,
                    )
                    .join("\n")
                : "    - (no candidates found)";

            return `${line}\n Candidates: \n${matches}`;
          })
          .join("\n\n"),
    );
  }

  return sections.length > 0
    ? sections.join("\n\n")
    : "(No Match Record Found)";
}

// Build a Prisma data object from LLM-provided fields, dropping empties.
function cleanFields(fields: Decision["fields"]): {
  manufacturer?: string;
  modelName?: string;
  version?: string;
  versionRange?: string;
  udi?: string;
  cveId?: string;
  description?: string;
  cvssScore?: number;
  cvssVector?: string;
  macAddress?: string;
  serialNumber?: string;
} {
  const out: Record<string, string | number> = {};
  if (!fields) return out;
  for (const key of [
    "manufacturer",
    "modelName",
    "version",
    "versionRange",
    "cveId",
    "udi",
    "description",
    "cvssScore",
    "cvssVector",
    "macAddress",
    "serialNumber",
  ] as const) {
    const val = fields[key];
    if (typeof val === "string" && val.trim().length > 0) out[key] = val.trim();
  }
  if (typeof fields.cvssScore === "number") out.cvssScore = fields.cvssScore;
  if (
    typeof fields.cvssVector === "string" &&
    fields.cvssVector.trim().length > 0
  ) {
    out.cvssVector = fields.cvssVector.trim();
  }
  return out;
}

function statesAssetIdentifiers({ kind, fields }: Decision): boolean {
  const { macAddress, serialNumber } = cleanFields(fields);
  return kind === "asset" && Boolean(macAddress || serialNumber);
}

export async function matchAndLinkEntities(
  owner: MatchOwner,
  extracted: ExtractResult,
  candidates: Candidates,
): Promise<MatchSummary> {
  if (Object.values(extracted).every((v) => v.length === 0)) {
    return { linked: 0, updated: 0, created: 0, skipped: 0 };
  }

  const model = createChatModel("inbox.match").withStructuredOutput(
    matchSchema,
    { method: "functionCalling" },
  );

  const { decisions = [] } = await model.invoke([
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: renderCandidates(candidates) },
  ]);

  return applyDecisions(owner, decisions, candidates);
}

/**
 * Deterministically apply a list of matching decisions to the database.
 * Separated from the LLM call so it can be unit-tested in isolation.
 *
 * Idempotent: mappings are upserted on (source record, deviceGroupMatchingId) and new
 * matchings are resolved to their canonical (manufacturer/product/version)
 * identity via resolveMatchingId, so replaying does not duplicate rows.
 */
export async function applyDecisions(
  owner: MatchOwner,
  decisions: Decision[],
  candidates: Candidates,
): Promise<MatchSummary> {
  const summary: MatchSummary = {
    linked: 0,
    updated: 0,
    created: 0,
    skipped: 0,
  };

  // A record that a work order was extracted from links what it names, but it
  // does not write the fields of a vulnerability, a remediation or an asset. A
  // ticket reports work on a device, and is not a source for what those are.
  const editsRecords = !owner.workOrderTicketId;

  const assetOrigin =
    editsRecords && decisions.some(statesAssetIdentifiers)
      ? await sourceRecordOrigin(owner.sourceRecordId)
      : null;

  const rejectedDeviceGroupMatchingIds = new Set(
    (
      await prisma.sourceRecordDeviceGroupMapping.findMany({
        where: { sourceRecordId: owner.sourceRecordId, confidence: "Rejected" },
        select: { deviceGroupMatchingId: true },
      })
    ).map((m) => m.deviceGroupMatchingId),
  );

  // Only allow link/update against ids the search actually surfaced — guards
  // against hallucinated targetIds causing FK errors. Rejected device-group ids
  // are left out too: their upsert below overwrites `confidence`, which would
  // undo a user's rejection.
  const validIds = {
    deviceGroupMatching: new Set(
      candidates.deviceGroups
        .flatMap((e) => e.matches.map((m) => m.id))
        .filter((id) => !rejectedDeviceGroupMatchingIds.has(id)),
    ),
    vulnerability: new Set(
      candidates.vulnerabilities.flatMap((e) => e.matches.map((m) => m.id)),
    ),
    remediation: new Set(
      candidates.remediations.flatMap((e) => e.matches.map((m) => m.id)),
    ),
    asset: new Set(
      candidates.assets.flatMap((e) => e.matches.map((m) => m.id)),
    ),
  };

  // Written after the transaction commits: the record service writes the vulnerability row,
  // which an "update" decision's description write holds locked until then.
  const pendingCvss: Parameters<typeof recordInboxCvss>[0][] = [];

  const assetIdsToEnrich = new Set(
    (assetOrigin ? decisions.filter(statesAssetIdentifiers) : []).flatMap(
      ({ targetId }) =>
        targetId && validIds.asset.has(targetId) ? [targetId] : [],
    ),
  );

  const apply = async (tx: TransactionClient) => {
    // Up front and in one order. Two records that name the same assets in
    // different orders would deadlock.
    for (const assetId of [...assetIdsToEnrich].sort()) {
      await assetEntity.lock(tx, assetId);
    }

    for (const decision of decisions) {
      // Hard guard: the pipeline never writes Confirmed.
      const confidence: ConfidenceLevel =
        decision.confidence === "Matched" ? "Matched" : "NeedsReview";

      if (decision.kind === "deviceGroupMatching") {
        const update = { confidence, reasonWhy: decision.reasonWhy };
        const upsertMapping = async (deviceGroupMatchingId: string) => {
          await tx.sourceRecordDeviceGroupMapping.upsert({
            where: {
              sourceRecordId_deviceGroupMatchingId: {
                sourceRecordId: owner.sourceRecordId,
                deviceGroupMatchingId,
              },
            },
            create: {
              sourceRecordId: owner.sourceRecordId,
              deviceGroupMatchingId,
              ...update,
            },
            update,
          });
          if (!owner.workOrderTicketId) return;
          await tx.workOrderDeviceGroupMapping.upsert({
            where: {
              workOrderTicketId_deviceGroupMatchingId: {
                workOrderTicketId: owner.workOrderTicketId,
                deviceGroupMatchingId,
              },
            },
            create: {
              workOrderTicketId: owner.workOrderTicketId,
              deviceGroupMatchingId,
              ...update,
            },
            update,
          });
        };

        const enrichOwnedVersion = async (
          deviceGroupMatchingId: string,
          data: ReturnType<typeof cleanFields>,
        ) => {
          if (!data.udi) return;
          const matching = await tx.deviceGroupMatching.findUnique({
            where: { id: deviceGroupMatchingId },
            select: { versionId: true },
          });
          if (matching) await enrichVersionUdi(matching.versionId, data.udi);
        };

        // link the device group to the notification
        if (decision.op === "link") {
          if (
            !decision.targetId ||
            !validIds.deviceGroupMatching.has(decision.targetId)
          ) {
            summary.skipped++;
            continue;
          }
          await upsertMapping(decision.targetId);
          await enrichOwnedVersion(
            decision.targetId,
            cleanFields(decision.fields),
          );
          summary.linked++;
        }
        // update the device group and link it to the notification
        // TODO: consider, we may want to separate this into 'update' and 'update_and_link' actions
        else if (decision.op === "update") {
          if (
            !decision.targetId ||
            !validIds.deviceGroupMatching.has(decision.targetId)
          ) {
            summary.skipped++;
            continue;
          }
          // Manufacturer/product/version are a matching's identity and cannot
          // change in place. An update only adds a missing version range,
          // name aliases, and a UDI on the owned version.
          const data = cleanFields(decision.fields);

          const targetMatching = await tx.deviceGroupMatching.findUnique({
            where: { id: decision.targetId },
            select: {
              versionRange: true,
              manufacturerId: true,
              productId: true,
              versionId: true,
              versionStatus: true,
            },
          });

          if (
            data.versionRange &&
            targetMatching &&
            !targetMatching.versionRange
          ) {
            // A range is version information, so an UNKNOWN matching that
            // gets one becomes KNOWN.
            const next = matchingVersionFields({
              hasProduct: targetMatching.productId !== null,
              hasVersion: targetMatching.versionId !== null,
              versionRange: data.versionRange,
            });
            const changes =
              next.versionRange !== null ||
              next.versionStatus !== targetMatching.versionStatus;
            // The identity (manufacturer, product, version, versionRange,
            // versionStatus) is unique. If another matching already has the new
            // identity, the update would throw P2002 and abort this
            // transaction, so leave this matching as it is.
            const twin = changes
              ? await tx.deviceGroupMatching.findFirst({
                  where: {
                    manufacturerId: targetMatching.manufacturerId,
                    productId: targetMatching.productId,
                    versionId: targetMatching.versionId,
                    ...next,
                  },
                  select: { id: true },
                })
              : null;
            if (changes && !twin) {
              await tx.deviceGroupMatching.update({
                where: { id: decision.targetId },
                data: next,
              });
            }
          }
          if (targetMatching) {
            if (data.manufacturer) {
              await addManufacturerAlias(
                targetMatching.manufacturerId,
                data.manufacturer,
              );
            }
            if (data.modelName && targetMatching.productId) {
              await addProductAlias(targetMatching.productId, data.modelName);
            }
          }
          await upsertMapping(decision.targetId);
          await enrichOwnedVersion(decision.targetId, data);
          summary.updated++;
        } else {
          // create
          const data = cleanFields(decision.fields);
          if (!data.manufacturer) {
            summary.skipped++;
            continue;
          }
          const matchingId = await resolveMatchingId({
            manufacturer: data.manufacturer,
            product: data.modelName,
            version: data.version,
            versionRange: data.versionRange,
          });

          if (rejectedDeviceGroupMatchingIds.has(matchingId)) {
            summary.skipped++;
            continue;
          }

          await upsertMapping(matchingId);
          await enrichOwnedVersion(matchingId, data);
          summary.created++;
        }
      } else if (decision.kind === "vulnerability") {
        if (
          !decision.targetId ||
          !validIds.vulnerability.has(decision.targetId)
        ) {
          summary.skipped++;
          continue;
        }
        // Not an upsert: a user can reject the link while this runs, and an
        // upsert would overwrite that. Update only a link that is not rejected,
        // else create one. A rejected row makes both write nothing.
        const { count: updated } =
          await tx.sourceRecordVulnerabilityMapping.updateMany({
            where: {
              sourceRecordId: owner.sourceRecordId,
              vulnerabilityId: decision.targetId,
              ...notRejected,
            },
            data: { confidence, reasonWhy: decision.reasonWhy },
          });
        const { count: created } =
          updated > 0
            ? { count: 0 }
            : await tx.sourceRecordVulnerabilityMapping.createMany({
                data: [
                  {
                    sourceRecordId: owner.sourceRecordId,
                    vulnerabilityId: decision.targetId,
                    confidence,
                    reasonWhy: decision.reasonWhy,
                  },
                ],
                skipDuplicates: true,
              });
        if (updated + created === 0) {
          summary.skipped++;
          continue;
        }
        const updates = decision.op === "update" && editsRecords;
        const data = cleanFields(decision.fields);
        if (updates && data.description) {
          await tx.vulnerability.update({
            where: { id: decision.targetId },
            data: { description: data.description },
          });
        }
        if (editsRecords) {
          pendingCvss.push({
            vulnerabilityId: decision.targetId,
            sourceRecordId: owner.sourceRecordId,
            cvssScore: data.cvssScore,
            cvssVector: data.cvssVector,
          });
        }
        if (updates) summary.updated++;
        else summary.linked++;
      } else if (decision.kind === "remediation") {
        if (
          !decision.targetId ||
          !validIds.remediation.has(decision.targetId)
        ) {
          summary.skipped++;
          continue;
        }
        await tx.sourceRecordRemediationMapping.upsert({
          where: {
            sourceRecordId_remediationId: {
              sourceRecordId: owner.sourceRecordId,
              remediationId: decision.targetId,
            },
          },
          create: {
            sourceRecordId: owner.sourceRecordId,
            remediationId: decision.targetId,
            confidence,
            reasonWhy: decision.reasonWhy,
          },
          update: { confidence, reasonWhy: decision.reasonWhy },
        });
        if (decision.op === "update" && editsRecords) {
          const data = cleanFields(decision.fields);
          const targetId = decision.targetId;
          const entry = decision.extractedIndex
            ? candidates.remediations[decision.extractedIndex - 1]
            : undefined;
          const impact = entry?.matches.some((m) => m.id === targetId)
            ? entry.extracted.impact
            : null;
          const existing = impact
            ? await tx.remediation.findUnique({
                where: { id: targetId },
                select: impactStateSelect,
              })
            : null;
          const update: Prisma.RemediationUpdateInput = {
            ...(data.description && { description: data.description }),
            ...impactScalarData(impact, "fillGaps", existing),
          };
          const rows = impactRowsUpdate(impact?.impacts, "fillGaps", existing);
          if (rows) update.impacts = rows;
          if (Object.keys(update).length > 0) {
            await tx.remediation.update({
              where: { id: targetId },
              data: update,
            });
          }
          summary.updated++;
        } else {
          summary.linked++;
        }
      } else if (decision.kind === "asset") {
        if (!decision.targetId || !validIds.asset.has(decision.targetId)) {
          summary.skipped++;
          continue;
        }
        // Not an upsert, for the reason the vulnerability link above gives.
        const { count: updated } = await tx.sourceRecordAssetMapping.updateMany(
          {
            where: {
              sourceRecordId: owner.sourceRecordId,
              assetId: decision.targetId,
              ...notRejected,
            },
            data: { confidence, reasonWhy: decision.reasonWhy },
          },
        );
        const { count: created } =
          updated > 0
            ? { count: 0 }
            : await tx.sourceRecordAssetMapping.createMany({
                data: [
                  {
                    sourceRecordId: owner.sourceRecordId,
                    assetId: decision.targetId,
                    confidence,
                    reasonWhy: decision.reasonWhy,
                  },
                ],
                skipDuplicates: true,
              });
        if (updated + created === 0) {
          summary.skipped++;
          continue;
        }
        if (assetOrigin && statesAssetIdentifiers(decision)) {
          const { macAddress, serialNumber } = cleanFields(decision.fields);
          await enrichAssetIdentifiers(tx, {
            assetId: decision.targetId,
            identifiers: { macAddress, serialNumber },
            origin: assetOrigin,
            sourceRecordId: owner.sourceRecordId,
          });
        }
        summary.linked++;
      } else {
        summary.skipped++;
      }
    }
  };
  await prisma.$transaction(apply, { timeout: APPLY_TIMEOUT_MS });

  for (const cvss of pendingCvss) await recordInboxCvss(cvss);

  return summary;
}
