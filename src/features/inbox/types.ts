import type { GetReceivingEmailResponseSuccess } from "resend";
import { z } from "zod";
import type { ReadReceipt } from "@/components/read-receipts";
import { externalMappingSelect } from "@/features/integrations/core/urls";
import {
  type AssetStatus,
  type Prisma,
  TicketCategory,
  type VersionStatus,
} from "@/generated/prisma";
import type { HistoryItem } from "@/lib/provenance/read";

// `confidence` is nullable, and `{ not: "Rejected" }` alone also drops NULL rows.
// Reads across a notification go through `linked` (server/source-links.ts)
// instead. This is for a query scoped to one record, or a write that must
// leave a rejected row alone.
export const notRejected = {
  OR: [{ confidence: null }, { confidence: { not: "Rejected" } }],
} satisfies Prisma.SourceRecordVulnerabilityMappingWhereInput;

/**
 * The mapping relations a source record carries, each with the column that
 * names its target. A notification collapses them across its records with
 * `linked` (server/source-links.ts) and sends the collapsed lists, so
 * `payloadLinks` drops them from each link.
 */
export const SOURCE_RECORD_MAPPING_KEYS = {
  deviceGroupMatchings: "deviceGroupMatchingId",
  vulnerabilities: "vulnerabilityId",
  remediations: "remediationId",
  assets: "assetId",
} as const;

export type SourceRecordMappingKind = keyof typeof SOURCE_RECORD_MAPPING_KEYS;

/** The two values of an email's `raw` that the UI shows. Null on every other source. */
export type EmailHeaders = {
  emailFrom: string | null;
  emailSubject: string | null;
};

/**
 * A source link as a payload carries it: no mapping rows, and the email
 * headers in place of `raw`.
 */
export type PayloadLink<L> = L extends { sourceRecord: infer S }
  ? Omit<L, "sourceRecord"> & {
      sourceRecord: Omit<S, SourceRecordMappingKind | "raw"> & EmailHeaders;
    }
  : L;

const canonicalLabel = { select: { canonicalDisplayName: true } };

// A matching with only the display names it resolves to, for a prompt or a
// label. The UI payloads load the full vendor rows through
// `deviceGroupMappingInclude` instead.
export const matchingLabelsInclude = {
  include: {
    manufacturer: canonicalLabel,
    product: canonicalLabel,
    version: canonicalLabel,
  },
} satisfies Prisma.DeviceGroupMatchingDefaultArgs;

// A device group mapping with the labels its matching resolves to.
export const deviceGroupMappingInclude = {
  include: {
    deviceGroupMatching: {
      include: { manufacturer: true, product: true, version: true },
    },
  },
} satisfies Prisma.SourceRecord$deviceGroupMatchingsArgs;

export const notificationInclude = {
  sourceLinks: {
    orderBy: { createdAt: "asc" },
    select: {
      sourceRecord: {
        select: {
          id: true,
          channel: true,
          tlp: true,
          raw: true,
          observedAt: true,
          // An integration source has no sender to show, so the row it came
          // from supplies the name instead.
          mapping: externalMappingSelect,
          deviceGroupMatchings: deviceGroupMappingInclude,
        },
      },
    },
  },
  reads: {
    select: { id: true },
  },
} satisfies Prisma.NotificationInclude;

type NotificationBasePayload = Prisma.NotificationGetPayload<{
  include: typeof notificationInclude;
}>;

type NotificationSourceRecord =
  NotificationBasePayload["sourceLinks"][number]["sourceRecord"];

export type NotificationWithRelations = Omit<
  NotificationBasePayload,
  "sourceLinks"
> & {
  sourceLinks: PayloadLink<NotificationBasePayload["sourceLinks"][number]>[];
  deviceGroupsMatchings: (NotificationSourceRecord["deviceGroupMatchings"][number] & {
    /** Null when the list asked for no asset counts. */
    assetCount: number | null;
  })[];
};
export type NotificationSource =
  NotificationWithRelations["sourceLinks"][number];

export const notificationDetailInclude = {
  sourceLinks: {
    orderBy: { createdAt: "asc" },
    select: {
      sourceType: true,
      reasonWhy: true,
      createdAt: true,
      sourceRecord: {
        select: {
          id: true,
          channel: true,
          tlp: true,
          raw: true,
          markdown: true,
          observedAt: true,
          attachments: {
            where: { downloadUrl: { not: null } },
            select: { id: true, filename: true, contentType: true, size: true },
          },
          // Urls are filled in by `mappingUrlExtension`; the integration id it
          // needs to do that is part of `externalMappingSelect`.
          mapping: externalMappingSelect,
          deviceGroupMatchings: deviceGroupMappingInclude,
          assets: { select: { id: true, assetId: true, confidence: true } },
          vulnerabilities: {
            select: {
              id: true,
              vulnerabilityId: true,
              confidence: true,
              vulnerability: {
                select: { displayId: true, severity: true },
              },
            },
          },
        },
      },
    },
  },
  reads: {
    select: { id: true },
  },
} satisfies Prisma.NotificationInclude;

type NotificationDetailBasePayload = Prisma.NotificationGetPayload<{
  include: typeof notificationDetailInclude;
}>;

type NotificationDetailSourceRecord =
  NotificationDetailBasePayload["sourceLinks"][number]["sourceRecord"];

export type ResolvedDeviceGroupAsset = {
  id: string;
  ip: string | null;
  hostname: string | null;
  serialNumber: string | null;
  location: unknown;
  manufacturerId: string | null;
  productId: string | null;
  version: string | null;
  versionStatus: VersionStatus;
  status: AssetStatus | null;
  statusNotes: string | null;
};

/** A device group matching with its resolved manufacturer/product/version labels. */
export type MatchingWithLabels =
  NotificationDetailSourceRecord["deviceGroupMatchings"][number]["deviceGroupMatching"];

/**
 * One device group matching in a triage bucket, with the number of assets that
 * fall in that bucket.
 */
export type MatchingAssetGroupSummary = {
  mappingId: string | null;
  deviceGroupMatching: MatchingWithLabels;
  assetCount: number;
  notesByVuln: Record<string, string>;
};

/** An asset that a source record names itself, with the mapping row that links it. */
export type DirectlyLinkedAsset = ResolvedDeviceGroupAsset & {
  mappingId: string;
};

/**
 * The assets of one product in a triage bucket that the sources name
 * themselves, and that no matching in the summary lists. They are few, so the
 * rows travel with the summary.
 */
export type DirectAssetGroupSummary = {
  manufacturer: MatchingWithLabels["manufacturer"] | null;
  product: MatchingWithLabels["product"];
  assetCount: number;
  directAssets: DirectlyLinkedAsset[];
};

export type AffectedAssetGroupSummary =
  | MatchingAssetGroupSummary
  | DirectAssetGroupSummary;

/** The matchings and the directly named assets, grouped by triage status for the affected-assets tab. */
export type AffectedAssetsSummary = {
  AFFECTED: AffectedAssetGroupSummary[];
  UNDER_INVESTIGATION: AffectedAssetGroupSummary[];
  NOT_AFFECTED: AffectedAssetGroupSummary[];
  NO_ISSUES: AffectedAssetGroupSummary[];
};

/** Every reader of a notification, for the header read receipts. */
export const readReceiptSelect = {
  readAt: true,
  user: {
    select: {
      id: true,
      name: true,
      image: true,
      department: { select: { name: true } },
    },
  },
} satisfies Prisma.NotificationReadSelect;

export type NotificationDetailWithRelations = Omit<
  NotificationDetailBasePayload,
  "sourceLinks"
> & {
  sourceLinks: PayloadLink<
    NotificationDetailBasePayload["sourceLinks"][number]
  >[];
  deviceGroupsMatchings: (NotificationDetailSourceRecord["deviceGroupMatchings"][number] & {
    assetCount: number;
  })[];
  vulnerabilities: NotificationDetailSourceRecord["vulnerabilities"];
  affectedAssets: AffectedAssetsSummary;
  /** Each write to the notification, from `readHistory`. */
  history: HistoryItem[];
  readReceipts: ReadReceipt[];
};

export type NotificationDetailSource =
  NotificationDetailWithRelations["sourceLinks"][number]["sourceRecord"];

/** The value stored in `SourceRecord.raw` for an email: the email as Resend returns it. */
export type RawEmailPayload = GetReceivingEmailResponseSuccess;

// TODO: Get a discriminated union of what fields should actually live on Advisory|Recall|UpdateAvailable (see `details`)
export const notificationPayloadSchema = z.object({
  type: z.enum(["Advisory", "Recall", "UpdateAvailable", "Other"]),
  title: z.string(),
  summary: z.string(),
  tlp: z
    .enum(["WHITE", "GREEN", "AMBER", "RED", "CLEAR", "AMBER_STRICT"])
    .nullable(),
});

export type NotificationPayload = z.infer<typeof notificationPayloadSchema>;

export const hospitalImpactSchema = z.object({
  byline: z.string(),
  impactStatement: z.string(),
  careAreas: z.string(),
  likelihood: z.string(),
});

export type HospitalImpact = z.infer<typeof hospitalImpactSchema>;

// The single triage decision for an inbound email: drop it, or route it to an
// informational Notification or an actionable Work Order. Kept a flat object
// (tool schemas must be a top-level object).
export const emailKindSchema = z.object({
  kind: z.enum(["not_relevant", "notification", "work_order"]),
  reasonWhy: z.string(),
});

export type EmailKind = z.infer<typeof emailKindSchema>["kind"];

// Fields extracted from an actionable email to populate a WorkOrderTicket. The
// body is taken from the email markdown directly (not from the model).
export const workOrderPayloadSchema = z.object({
  summary: z.string().describe("concise, action-oriented ticket title"),
  category: z
    .enum(TicketCategory)
    .describe("best-fit work category; use OTHER if unsure"),
  scheduledAt: z
    .string()
    .nullable()
    .describe("ISO 8601 date if a due/scheduled date is stated, else null"),
  suggestedAssignee: z
    .string()
    .nullable()
    .describe("the responsible vendor/person if named, else null"),
  departmentNames: z
    .array(z.string())
    .describe("hospital department names implied by the email; [] if none"),
});

export type WorkOrderPayload = z.infer<typeof workOrderPayloadSchema>;
