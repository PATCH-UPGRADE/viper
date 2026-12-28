import type { inferOutput } from "@trpc/tanstack-react-query";
import { z } from "zod";

import { externalMappingSelect } from "@/features/integrations/core/urls";
import {
  AffectedStatus,
  type Metric,
  MetricType,
  PlatformEnum,
  type Prisma,
  Severity,
  VexJustification,
  VulnerabilitySource,
} from "@/generated/prisma";
import {
  createPaginatedResponseSchema,
  paginationInputSchema,
} from "@/lib/pagination";
import {
  alohaResponseSchema,
  createIntegrationInputSchema,
  deviceGroupMatchingResponseSchema,
  deviceInputSchema,
  publishedAtSchema,
  safeUrlSchema,
  userIncludeSelect,
  userSchema,
} from "@/lib/schemas";
import type { trpc } from "@/trpc/server";
import { scopedNoteSchema } from "../notes/schemas";
import { remediationCardInclude } from "../remediations/types";

// Validation schemas
const severitySchema = z.enum(Object.values(Severity));

const canonicalRefInclude = {
  select: { canonicalName: true, canonicalDisplayName: true },
} as const;

export const SEVERITY_TABS = [...Object.values(Severity), "Unsorted"] as const;
export type SeverityTab = (typeof SEVERITY_TABS)[number];

/** Include for a DeviceGroupMatching with its canonical manufacturer/product/version. */
export const deviceGroupMatchingInclude = {
  include: {
    manufacturer: canonicalRefInclude,
    product: canonicalRefInclude,
    version: canonicalRefInclude,
  },
} as const;

/** EPSS and KEV come from their feeds, so API clients can only send scores. */
const apiMetricTypes = [
  MetricType.CVSS_V3_0,
  MetricType.CVSS_V3_1,
  MetricType.CVSS_V4_0,
  MetricType.QUALITATIVE,
] as const;

export const metricInputSchema = z.object({
  type: z.enum(apiMetricTypes),
  vector: z.string().min(1).nullish(), // "CVSS:3.1/AV:N/AC:L/..."
  score: z.number().min(0).max(10).nullish(),
  severity: severitySchema.nullish(),
});

export const ta3SubmissionInputSchema = z.object({
  // Required: Zod 4 treats a bare z.any() key as optional.
  sarif: z.json().refine((sarif) => sarif !== null, "sarif is required"),
  narrative: z.string().min(1).nullish(), // how it could be exploited
  impact: z.string().min(1).nullish(), // clinical impact
  exploitUri: safeUrlSchema.nullish(),
  deviceArtifactId: z.string().min(1).nullish(),
});

export const affectedInputSchema = deviceInputSchema
  .extend({
    status: z
      .enum(AffectedStatus)
      .optional()
      .describe(
        "Omitted: AFFECTED, or UNDER_INVESTIGATION when version is { status: UNKNOWN }.",
      ),
    justification: z
      .enum(VexJustification)
      .nullish()
      .describe("Required when status is NOT_AFFECTED, and only allowed then."),
    impactStatement: z.string().min(1).nullish(),
    fixedVersions: z.array(z.string().min(1)).optional(),
  })
  .refine((a) => (a.status === "NOT_AFFECTED") === Boolean(a.justification), {
    message:
      "justification is required with NOT_AFFECTED, and only allowed then",
    path: ["justification"],
  })
  .meta({ id: "AffectedInput" });

/**
 * One source's statement about a vulnerability. The vulnerability is found by `identifiers`, or
 * created when none of them is known yet.
 */
export const vulnerabilityRecordInputSchema = z.object({
  // NOTE: API clients may only send TA3 or OTHER for now. Widen this if other clients start
  // using VIPER's API endpoints. Omitted, it is TA3 with a ta3Submission and OTHER without.
  source: z
    .enum([VulnerabilitySource.TA3, VulnerabilitySource.OTHER])
    .optional(),
  sourceId: z.string().min(1).nullish(), // the statement's ID inside its source, e.g. GHSA-…
  identifiers: z.array(z.string().min(1)).optional(), // CVE, GHSA, or other public IDs
  summary: z.string().min(1).nullish(),
  details: z.string().min(1).nullish(),
  publishedAt: publishedAtSchema.nullish(),
  metrics: z.array(metricInputSchema).optional(),
  affected: z
    .array(affectedInputSchema)
    .min(1, "At least one device is required")
    .describe(
      "The affected devices. Each one names its version, a VERS range, or every version with vers:all/*.",
    ),
  // Only for a TA3 record, and required on one.
  ta3Submission: ta3SubmissionInputSchema.nullish(),
});
export type VulnerabilityRecordInput = z.infer<
  typeof vulnerabilityRecordInputSchema
>;

export const vulnerabilityRecordArrayInputSchema = z.object({
  records: z.array(vulnerabilityRecordInputSchema).nonempty(),
});

/** Fields left out are unchanged. `metrics` replaces the record's metrics; devices are added. */
export const vulnerabilityRecordUpdateInputSchema =
  vulnerabilityRecordInputSchema.omit({ source: true }).partial();
export type VulnerabilityRecordUpdateInput = z.infer<
  typeof vulnerabilityRecordUpdateInputSchema
>;

const metricResponseBase = {
  id: z.string(),
  updatedAt: z.date(),
};

/** Each metric type returns only the fields it uses. */
export const metricResponseSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...metricResponseBase,
      type: z.enum([
        MetricType.CVSS_V3_0,
        MetricType.CVSS_V3_1,
        MetricType.CVSS_V4_0,
      ]),
      vector: z.string().nullable(),
      score: z.number().nullable(),
      severity: severitySchema.nullable(),
    })
    .meta({ id: "CvssMetric" }),
  z
    .object({
      ...metricResponseBase,
      type: z.literal(MetricType.QUALITATIVE),
      severity: severitySchema.nullable(),
    })
    .meta({ id: "QualitativeMetric" }),
  z
    .object({
      ...metricResponseBase,
      type: z.literal(MetricType.EPSS),
      score: z.number().nullable(), // probability, 0–1
      percentile: z.number().nullable(),
    })
    .meta({ id: "EpssMetric" }),
  z
    .object({
      ...metricResponseBase,
      type: z.literal(MetricType.KEV),
      inKev: z.boolean().nullable(), // false: the catalog was checked and doesn't list it
    })
    .meta({ id: "KevMetric" }),
]);
export type MetricResponse = z.infer<typeof metricResponseSchema>;

/** Picks the fields a metric's type uses. Prisma returns Decimals; the API returns numbers. */
export function toMetricResponse(metric: Metric): MetricResponse {
  const { id, type, updatedAt } = metric;
  const score = metric.score?.toNumber() ?? null;
  switch (type) {
    case MetricType.CVSS_V3_0:
    case MetricType.CVSS_V3_1:
    case MetricType.CVSS_V4_0:
      return {
        id,
        type,
        updatedAt,
        vector: metric.vector,
        score,
        severity: metric.severity,
      };
    case MetricType.QUALITATIVE:
      return { id, type, updatedAt, severity: metric.severity };
    case MetricType.EPSS:
      return {
        id,
        type,
        updatedAt,
        score,
        percentile: metric.percentile?.toNumber() ?? null,
      };
    case MetricType.KEV:
      return { id, type, updatedAt, inKev: metric.flag };
    default:
      return type satisfies never;
  }
}

export const ta3SubmissionResponseSchema = z.object({
  id: z.string(),
  recordId: z.string(),
  vulnerabilityId: z.string(),
  sarif: z.any(), // JSON data - Prisma JsonValue type
  narrative: z.string().nullable(),
  impact: z.string().nullable(),
  exploitUri: z.string().nullable(),
  deviceArtifactId: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type Ta3SubmissionResponse = z.infer<typeof ta3SubmissionResponseSchema>;

/** The ID an integration knows a record by, with links to it there. */
export const externalMappingResponseSchema = z.object({
  externalId: z.string(),
  upstreamApi: z.string().nullable(),
  webUrl: z.string().nullable(),
  integration: z.object({
    id: z.string(),
    name: z.string(),
    platform: z.enum(PlatformEnum),
  }),
});

export const affectedReportResponseSchema = z.object({
  affectedId: z.string(),
  status: z.enum(AffectedStatus),
  justification: z.enum(VexJustification).nullable(),
  impactStatement: z.string().nullable(),
  fixedVersions: z.array(z.string()),
});
// TODO VW-541: devices move to AffectedReport, and show up in this response through it.
export const vulnerabilityRecordResponseSchema = z.object({
  id: z.string(),
  vulnerabilityId: z.string(),
  source: z.enum(VulnerabilitySource),
  sourceId: z.string().nullable(),
  summary: z.string().nullable(),
  details: z.string().nullable(),
  publishedAt: z.date().nullable(),
  userId: z.string().nullable(),
  metrics: z.array(metricResponseSchema),
  affected: z.array(affectedReportResponseSchema),
  ta3Submission: ta3SubmissionResponseSchema.nullable(),
  externalMapping: externalMappingResponseSchema.nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type VulnerabilityRecordResponse = z.infer<
  typeof vulnerabilityRecordResponseSchema
>;

export const vulnerabilityRecordDeleteResponseSchema = z.object({
  id: z.string(),
  vulnerabilityId: z.string(),
  /** True when this was the vulnerability's last record, so it was deleted too. */
  vulnerabilityDeleted: z.boolean(),
});

export const vulnerabilityRecordInclude = {
  metrics: { orderBy: { createdAt: "asc" } },
  ta3Submission: true,
  externalMapping: externalMappingSelect,
  affectedReports: {
    select: {
      affectedId: true,
      status: true,
      justification: true,
      impactStatement: true,
      fixedVersions: true,
    },
    orderBy: { createdAt: "asc" },
  },
} satisfies Prisma.VulnerabilityRecordInclude;

export const ta3SubmissionInclude = {
  record: { select: { vulnerabilityId: true } },
} satisfies Prisma.TA3SubmissionInclude;

/** The rest is the row as is: the output schema strips the fields the API doesn't return. */
export function toVulnerabilityRecordResponse(
  record: Prisma.VulnerabilityRecordGetPayload<{
    include: typeof vulnerabilityRecordInclude;
  }>,
): VulnerabilityRecordResponse {
  return {
    ...record,
    metrics: record.metrics.map(toMetricResponse),
    affected: record.affectedReports,
    ta3Submission: record.ta3Submission && {
      ...record.ta3Submission,
      vulnerabilityId: record.vulnerabilityId,
    },
  };
}

export const vulnerabilityIdentifierResponseSchema = z.object({
  value: z.string(), // trimmed + upper-cased, for lookup
  displayValue: z.string(), // as published
});

/** A record as it appears nested in a vulnerability response. */
export const vulnerabilityRecordWithUserResponseSchema =
  vulnerabilityRecordResponseSchema.extend({
    user: userSchema.nullable(),
  });

export const affectedResponseSchema = z.object({
  id: z.string(),
  deviceGroupMatchingId: z.string(),
  status: z.enum(AffectedStatus),
  reports: z.array(
    z.object({
      recordId: z.string(),
      status: z.enum(AffectedStatus),
      justification: z.enum(VexJustification).nullable(),
      impactStatement: z.string().nullable(),
      fixedVersions: z.array(z.string()),
    }),
  ),
});

export const vulnerabilityResponseSchema = z.object({
  id: z.string(),
  displayId: z.string(), // best human-facing ID: CVE > GHSA > other > VIPER-
  description: z.string().nullable(),
  narrative: z.string().nullable(),
  impact: z.string().nullable(),
  severity: severitySchema.nullable(), // null when no record rates it
  identifiers: z.array(vulnerabilityIdentifierResponseSchema),
  // TODO: VW-541 show metrics per product (Affected) instead of per record
  records: z.array(vulnerabilityRecordWithUserResponseSchema),
  affected: z.array(affectedResponseSchema),
  deviceGroupMatchings: z.array(deviceGroupMatchingResponseSchema),
  createdAt: z.date(),
  updatedAt: z.date(),
  notes: z.array(scopedNoteSchema).optional(),
});
export type VulnerabilityResponse = z.infer<typeof vulnerabilityResponseSchema>;

export const paginatedVulnerabilityResponseSchema =
  createPaginatedResponseSchema(vulnerabilityResponseSchema);

export const integrationVulnerabilityInputSchema = createIntegrationInputSchema(
  vulnerabilityRecordInputSchema,
);

export type VulnerabilitiesByPriorityCounts = inferOutput<
  typeof trpc.vulnerabilities.getPriorityMetricsInternal
>;

export const vulnerabilitiesByPriorityInputSchema =
  paginationInputSchema.extend({
    priority: z.enum(SEVERITY_TABS),
  });

const recordWithUserInclude = {
  ...vulnerabilityRecordInclude,
  user: userIncludeSelect,
} satisfies Prisma.VulnerabilityRecordInclude;

export const vulnerabilityInclude = {
  identifiers: {
    select: { value: true, displayValue: true },
    orderBy: { createdAt: "asc" },
  },
  records: {
    include: recordWithUserInclude,
    orderBy: { createdAt: "asc" },
  },
  affected: {
    include: {
      deviceGroupMatching: deviceGroupMatchingInclude,
      reports: {
        select: {
          recordId: true,
          status: true,
          justification: true,
          impactStatement: true,
          fixedVersions: true,
        },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: { createdAt: "asc" },
  },
} satisfies Prisma.VulnerabilityInclude;

/** A vulnerability's records with their owners, Decimals converted to numbers. */
function toRecordsWithUser(
  records: Prisma.VulnerabilityRecordGetPayload<{
    include: typeof recordWithUserInclude;
  }>[],
) {
  return records.map((record) => ({
    ...toVulnerabilityRecordResponse(record),
    user: record.user,
  }));
}

/** Converts each record's metric Decimals; the output schema strips the rest. */
export function toVulnerabilityResponse(
  vulnerability: Prisma.VulnerabilityGetPayload<{
    include: typeof vulnerabilityInclude;
  }>,
) {
  return {
    ...vulnerability,
    records: toRecordsWithUser(vulnerability.records),
    deviceGroupMatchings: vulnerability.affected.map(
      (a) => a.deviceGroupMatching,
    ),
    affected: vulnerability.affected.map((a) => ({
      id: a.id,
      deviceGroupMatchingId: a.deviceGroupMatchingId,
      status: a.status,
      reports: a.reports,
    })),
  };
}

export const vulnerabilityByPriorityInclude = {
  records: {
    include: recordWithUserInclude,
    orderBy: { createdAt: "asc" },
  },
  affected: {
    include: {
      deviceGroupMatching: deviceGroupMatchingInclude,
      issue: { include: { assets: true } },
    },
  },
  remediations: {
    include: remediationCardInclude,
  },
  _count: {
    select: {
      affected: { where: { issue: { isNot: null } } },
      remediations: true,
    },
  },
} satisfies Prisma.VulnerabilityInclude;

/**
 * Converts each record's metric Decimals: getManyByPriorityInternal has no output schema, and
 * superjson doesn't carry Prisma Decimals.
 */
export function toPrioritizedVulnerability(
  vulnerability: Prisma.VulnerabilityGetPayload<{
    include: typeof vulnerabilityByPriorityInclude;
  }>,
) {
  const issues = [];
  for (const { issue, status, deviceGroupMatching } of vulnerability.affected) {
    if (issue === null) continue;
    issues.push({
      ...issue,
      effectiveStatus: issue.status ?? status,
      affected: { status, deviceGroupMatching },
    });
  }
  return {
    ...vulnerability,
    records: toRecordsWithUser(vulnerability.records),
    deviceGroupMatchings: vulnerability.affected.map(
      (a) => a.deviceGroupMatching,
    ),
    issues,
  };
}

export type VulnerabilityWithRelations = ReturnType<
  typeof toPrioritizedVulnerability
>;

export const ta3SubmissionAlohaResponseSchema = z.object({
  ta3Submission: ta3SubmissionResponseSchema,
  aloha: alohaResponseSchema,
});

export const paginatedTa3SubmissionResponseSchema =
  createPaginatedResponseSchema(ta3SubmissionResponseSchema);
