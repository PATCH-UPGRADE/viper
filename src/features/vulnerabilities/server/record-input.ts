// Turns a vulnerability record from the API or an integration into the record service's input.
import "server-only";
import { TRPCError } from "@trpc/server";
import { type Prisma, VulnerabilitySource } from "@/generated/prisma";
import { asDate } from "@/lib/date-utils";
import { baselineIssueStatus } from "@/lib/device-matching";
import { resolveMatchingIdentity } from "@/lib/router-utils";
import type {
  VulnerabilityRecordInput,
  VulnerabilityRecordUpdateInput,
} from "../types";
import type { ReportInput } from "./affected";
import type {
  VulnerabilityRecordData,
  VulnerabilityRecordPatch,
} from "./records";

/**
 * The record's source. Omitted, it is TA3 with a TA3 submission and OTHER without one. A TA3
 * submission only goes on a TA3 record, and a TA3 record always has one.
 */
function resolveSource(
  input: Pick<VulnerabilityRecordInput, "source" | "ta3Submission">,
): VulnerabilitySource {
  const source =
    input.source ??
    (input.ta3Submission ? VulnerabilitySource.TA3 : VulnerabilitySource.OTHER);
  if (input.ta3Submission && source !== VulnerabilitySource.TA3) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `ta3Submission is only allowed on a TA3 record, not ${source}`,
    });
  }
  if (source === VulnerabilitySource.TA3 && !input.ta3Submission) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "A TA3 record needs a ta3Submission",
    });
  }
  return source;
}

/** Resolve each device to a shared DeviceGroupMatching. */
async function resolveDevices(
  devices: VulnerabilityRecordInput["affected"] | undefined,
): Promise<ReportInput[] | undefined> {
  if (!devices) return undefined;
  const reports: ReportInput[] = [];
  for (const device of devices) {
    const matching = await resolveMatchingIdentity(device);
    reports.push({
      matching,
      status: device.status ?? baselineIssueStatus(matching.versionStatus),
      justification: device.justification ?? null,
      impactStatement: device.impactStatement ?? null,
      fixedVersions: device.fixedVersions ?? [],
    });
  }
  return reports;
}

function toSubmission(
  submission: VulnerabilityRecordInput["ta3Submission"],
): VulnerabilityRecordData["ta3Submission"] {
  return submission
    ? { ...submission, sarif: submission.sarif as Prisma.InputJsonValue }
    : undefined;
}

/**
 * @param options.source Overrides the input's source, for integrations whose records always
 *   come from one source (the AI crawler). Otherwise the input's source rules apply.
 * @param options.userId The record's owner, or null for a record no user created.
 */
export async function recordDataFromInput(
  input: VulnerabilityRecordInput,
  options: { source?: VulnerabilitySource; userId: string | null },
): Promise<VulnerabilityRecordData> {
  const source = options.source ?? resolveSource(input);
  return {
    source,
    sourceId: input.sourceId,
    identifiers: input.identifiers,
    summary: input.summary,
    details: input.details,
    publishedAt: asDate(input.publishedAt),
    metrics: input.metrics,
    reports: await resolveDevices(input.affected),
    ta3Submission: toSubmission(input.ta3Submission),
    userId: options.userId,
  };
}

export async function recordPatchFromInput(
  input: VulnerabilityRecordUpdateInput,
): Promise<VulnerabilityRecordPatch> {
  return {
    sourceId: input.sourceId,
    identifiers: input.identifiers,
    summary: input.summary,
    details: input.details,
    // Undefined stays undefined, so the update leaves publishedAt alone.
    publishedAt:
      input.publishedAt === undefined ? undefined : asDate(input.publishedAt),
    metrics: input.metrics,
    reports: await resolveDevices(input.affected),
    ta3Submission: toSubmission(input.ta3Submission),
  };
}
