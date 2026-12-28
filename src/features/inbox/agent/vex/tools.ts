// the structured output schema the agent's tool call is validated against,
//
// Example:
// {
//   issue_id_i: {
//     status: {
//       status: "UNDER_INVESTIGATION",
//     },
//     reasonWhy: "Unsure if code could be exploited here or not"
//   },
//   issue_id_ii: {
//     assets: {
//        id: "asset_id_foo",
//        status: {
//          status: "NOT_AFFECTED",
//          justification: "HOSPITAL_COMPENSATING_CONTROL"
//        }
//        reasonWhy: "This asset is on a subnet that never sees the light of day"
//     }
//   }
// }
// Means that issue_id_i is being modified to be under investigation,
// issue_id_ii stays the same, but asset_id_foo gets a new issue saying that
// this particular asset is not affected

import "server-only";
import { z } from "zod";
import type {
  AffectedStatus,
  IssueJustification,
  IssueStatus,
  VexJustification,
} from "@/generated/prisma";
/** Subset of VexJustification the agent is allowed to emit. */
const VEX_JUSTIFICATIONS = [
  "COMPONENT_NOT_PRESENT",
  "VULNERABLE_CODE_CANNOT_BE_CONTROLLED_BY_ADVERSARY",
] as const satisfies readonly VexJustification[];

export type VexNotAffectedJustification = (typeof VEX_JUSTIFICATIONS)[number];

const HOSPITAL_JUSTIFICATIONS = [
  "HOSPITAL_COMPENSATING_CONTROL",
  "HOSPITAL_ACCEPTS_RISK",
] as const satisfies readonly IssueJustification[];

const statusSchema = z
  .discriminatedUnion("status", [
    z.object({ status: z.literal("AFFECTED") }),
    z.object({ status: z.literal("UNDER_INVESTIGATION") }),
    z.object({
      status: z.literal("NOT_AFFECTED"),
      justification: z
        .enum(VEX_JUSTIFICATIONS)
        .describe(
          "VEX justification — required when the status is NOT_AFFECTED",
        ),
    }),
  ])
  .describe(
    "The determination. AFFECTED = at risk, UNDER_INVESTIGATION = possibly at risk (insufficient detail), NOT_AFFECTED = unaffected (must carry a justification).",
  );

const hospitalDecisionSchema = z.object({
  status: z.literal("NOT_AFFECTED"),
  justification: z
    .enum(HOSPITAL_JUSTIFICATIONS)
    .describe("Why the hospital is not affected"),
});

const assetOverrideSchema = z.object({
  id: z
    .string()
    .describe(
      "Asset id — must be one of the asset ids listed under this issue. Only emit an override when this single asset differs from the rest of its device group.",
    ),
  status: hospitalDecisionSchema
    .nullable()
    .describe(
      "The hospital's decision for this asset. null: this asset follows the product status, whatever the group decision says.",
    ),
  reasonWhy: z
    .string()
    .describe(
      'Concise justification for this asset. Hospital staff read this text, so write it in plain words: name the asset by its hostname, and use no internal vocabulary (no "VEX", no status codes) and no database ids.',
    ),
});

const issueValueSchema = z.object({
  status: statusSchema
    .nullish()
    .describe(
      "What the notification says about this product as its vendor ships it. Omit if it says nothing new.",
    ),
  hospitalDecision: hospitalDecisionSchema
    .nullish()
    .describe(
      "A measure this hospital has taken for the whole device group. Omit to leave the group decision unchanged while still flagging an asset exception below.",
    ),
  reasonWhy: z
    .string()
    .nullish()
    .describe(
      'Concise reasoning for the group-level status, if you set one. Hospital staff read this text, so write it in plain words: name devices by manufacturer/vendor, product and hostname, and use no internal vocabulary (no "VEX", no status codes such as NOT_AFFECTED) and no database ids.',
    ),
  confidence: z
    .enum(["NeedsReview", "Matched"])
    .nullish()
    .describe(
      "Matched = strong evidence; NeedsReview = plausible but a human should verify.",
    ),
  assets: z
    .array(assetOverrideSchema)
    .nullish()
    .describe(
      "Asset-level overrides. Leave empty unless a specific asset differs from its device group (e.g. a note on that asset id).",
    ),
});

/** Build the per-request tool schema: one optional property per baseline issue id. */
export function buildVexSchema(issueIds: string[]) {
  return z.object(
    Object.fromEntries(issueIds.map((id) => [id, issueValueSchema.optional()])),
  );
}

// Loose types (independent of the dynamic zod schema) used by the deterministic
// planner so it can be unit-tested without constructing the schema.
export type StatusValue = {
  status: AffectedStatus;
  justification?: VexNotAffectedJustification | null;
};

export type HospitalDecisionValue = {
  status: IssueStatus;
  justification?: IssueJustification | null;
};

export type AssetOverrideValue = {
  id: string;
  status: HospitalDecisionValue | null;
  reasonWhy: string;
};

export type IssueValue = {
  status?: StatusValue;
  hospitalDecision?: HospitalDecisionValue;
  reasonWhy?: string;
  confidence?: "NeedsReview" | "Matched";
  assets?: AssetOverrideValue[] | null;
};

export type VexResult = Record<string, IssueValue | undefined>;
