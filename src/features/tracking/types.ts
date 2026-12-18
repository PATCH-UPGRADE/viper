import { z } from "zod";
import {
  deviceTypeLabelSchema,
  deviceTypeLabelSelect,
} from "@/features/assets/utils";
import { EDITABLE_WORK_ORDER_FIELDS } from "@/features/integrations/core/types";
import {
  externalMappingSelect,
  externalMappingWithSyncSelect,
} from "@/features/integrations/core/urls";
import type { LockedField } from "@/features/work-orders/locked-fields";
import {
  AffectedStatus,
  AssetStatus,
  NotificationType,
  ObservationKind,
  PlatformEnum,
  Priority,
  type Prisma,
  ProvenanceSource,
  RescheduleStatus,
  Severity,
  SourceChannel,
  SourceLinkType,
  SubmissionState,
  TicketCategory,
  TicketStatus,
} from "@/generated/prisma";
import { createPaginatedResponseSchema } from "@/lib/pagination";
import { createIntegrationInputSchema } from "@/lib/schemas";

/**
 * The fields that an asset sub-ticket takes from its parent ticket when its own
 * value is null. A value on the sub-ticket is an override.
 */
export const inheritedTicketFieldsSelect = {
  category: true,
  priority: true,
  sourceLabel: true,
  scheduledAt: true,
} satisfies Prisma.WorkOrderTicketSelect;

export type InheritedTicketValues = Prisma.WorkOrderTicketGetPayload<{
  select: typeof inheritedTicketFieldsSelect;
}>;

/** Reads the parent's values with a ticket. Only an asset sub-ticket has them. */
export const parentValuesSelect = {
  ticket: {
    select: { parentTicket: { select: inheritedTicketFieldsSelect } },
  },
} satisfies Prisma.WorkOrderTicketSelect;

/** Replaces the `ticket` relation of `parentValuesSelect` with `parentValues`. */
export const withParentValues = <
  T extends { ticket: { parentTicket: InheritedTicketValues } | null },
>({
  ticket,
  ...rest
}: T): Omit<T, "ticket"> & { parentValues: InheritedTicketValues | null } => ({
  ...rest,
  parentValues: ticket?.parentTicket ?? null,
});

/**
 * A ticket's own value of an inherited field, or its parent's when the ticket
 * has none. `inherited` says that the value shown is the parent's.
 */
export const effectiveTicketField = <K extends keyof InheritedTicketValues>(
  ticket: Pick<InheritedTicketValues, K> & {
    parentValues: Pick<InheritedTicketValues, K> | null;
  },
  field: K,
): { value: InheritedTicketValues[K]; inherited: boolean } => {
  const own: Pick<InheritedTicketValues, K> = ticket;
  const parent = ticket.parentValues;
  if (own[field] !== null || parent === null || parent[field] === null) {
    return { value: own[field], inherited: false };
  }
  return { value: parent[field], inherited: true };
};

/** The effective start of a row that was read with `parentValuesSelect`. */
export const effectiveScheduledAt = (
  row: { scheduledAt: Date | null } & Parameters<typeof withParentValues>[0],
) => effectiveTicketField(withParentValues(row), "scheduledAt").value;

// Only an asset sub-ticket has a null category or priority. Code that reads a
// ticket of any other kind uses these to narrow the type. They must be equal to
// the `@default` of the two columns in `prisma/schema.prisma`, which cannot
// import them.
export const DEFAULT_TICKET_CATEGORY = TicketCategory.OTHER;
export const DEFAULT_TICKET_PRIORITY = Priority.Unsorted;

/** Orders by `scheduledAt`, with the unscheduled last. */
export const byScheduledAtNullsLast = (
  a: { scheduledAt: Date | null },
  b: { scheduledAt: Date | null },
) =>
  (a.scheduledAt?.getTime() ?? Number.POSITIVE_INFINITY) -
  (b.scheduledAt?.getTime() ?? Number.POSITIVE_INFINITY);

export const ticketBaseInclude = {
  departments: {
    select: { id: true, name: true, color: true },
    orderBy: { name: "asc" as const },
  },
  assignee: { select: { id: true, name: true, email: true } },
  creator: { select: { id: true, name: true, image: true } },
  vulnerabilities: { select: { id: true, displayId: true } },
  assets: { select: { asset: { select: { id: true, hostname: true } } } },
  // Names the source of a ticket that has no creator.
  externalMapping: { select: { integration: { select: { name: true } } } },
  // Ingested source artifact(s); the Source column renders by channel (or the
  // creator avatar when there are none — i.e. a manually-created ticket).
  sourceLinks: {
    select: { sourceRecord: { select: { channel: true } } },
    orderBy: { createdAt: "desc" as const },
    take: 1,
  },
  // `seenBy` is replaced at the procedure level with a where: { userId }
  // filter so each row reflects only the current user's seen state. Including
  // it here keeps the derived TS type consistent across call sites. It drives
  // the unread-comments indicator.
  seenBy: { select: { seenAt: true } },
  _count: {
    select: {
      comments: true,
      issues: true,
      vulnerabilities: true,
      remediations: true,
      assets: true,
    },
  },
} satisfies Prisma.WorkOrderTicketInclude;

// A neighbouring work order shown in "Other active work orders on these assets".
export const otherAssetWorkOrderSelect = {
  id: true,
  summary: true,
  status: true,
  scheduledAt: true,
  departments: {
    select: { id: true, name: true },
    orderBy: { name: "asc" as const },
  },
} satisfies Prisma.WorkOrderTicketSelect;

export type OtherAssetWorkOrderTicket = Prisma.WorkOrderTicketGetPayload<{
  select: typeof otherAssetWorkOrderSelect;
}>;

/**
 * One of this ticket's linked assets that a neighbouring work order touches,
 * with the per-asset child ticket that tracks the work on that asset. The
 * child status can differ from the parent's: a work order can be In Progress
 * overall while still To Do on this particular asset.
 */
export type OtherAssetWorkOrderLink = {
  assetId: string;
  ticketId: string;
  status: TicketStatus;
};

/** A neighbouring work order plus which of this ticket's linked assets it touches. */
export type OtherAssetWorkOrder = OtherAssetWorkOrderTicket & {
  assetTickets: OtherAssetWorkOrderLink[];
};

// Both sorts are total orders (links by asset id; work orders by scheduledAt,
// then summary, then id), so the result never depends on database row order
// and the query needs no `orderBy`.
export const dedupeOtherAssetWorkOrders = (
  rows: {
    assetId: string;
    ticket: { id: string; status: TicketStatus } | null;
    parentTicket: OtherAssetWorkOrderTicket;
  }[],
): OtherAssetWorkOrder[] => {
  const byId = new Map<string, OtherAssetWorkOrder>();
  for (const { assetId, ticket, parentTicket } of rows) {
    // Every AssetTicket row has a child ticket; the relation is required.
    if (!ticket) continue;
    const link = { assetId, ticketId: ticket.id, status: ticket.status };
    const existing = byId.get(parentTicket.id);
    if (existing) existing.assetTickets.push(link);
    else byId.set(parentTicket.id, { ...parentTicket, assetTickets: [link] });
  }
  for (const workOrder of byId.values()) {
    workOrder.assetTickets.sort((a, b) => a.assetId.localeCompare(b.assetId));
  }
  return [...byId.values()].sort(
    (a, b) =>
      byScheduledAtNullsLast(a, b) ||
      a.summary.localeCompare(b.summary) ||
      a.id.localeCompare(b.id),
  );
};

export const trackingTicketInclude = {
  ...ticketBaseInclude,
  children: {
    include: ticketBaseInclude,
    orderBy: { createdAt: "asc" },
  },
} satisfies Prisma.WorkOrderTicketInclude;

type ChildPayload = Prisma.WorkOrderTicketGetPayload<{
  include: typeof ticketBaseInclude;
}>;

export type LinkedPreviewItem = { id: string; label: string };

export type TrackingTicketChildRow = Omit<ChildPayload, "seenBy"> & {
  linkedCount: number;
  commentCount: number;
  linkedPreview: LinkedPreviewItem[];
  hasUnreadComments: boolean;
};

type ParentPayload = Prisma.WorkOrderTicketGetPayload<{
  include: typeof trackingTicketInclude;
}>;

export type TrackingTicketRow = Omit<ParentPayload, "children" | "seenBy"> & {
  linkedCount: number;
  commentCount: number;
  linkedPreview: LinkedPreviewItem[];
  hasUnreadComments: boolean;
  children: TrackingTicketChildRow[];
};

const relatedTicketRefSelect = {
  id: true,
  summary: true,
  status: true,
  departments: {
    select: { id: true, name: true, color: true },
    orderBy: { name: "asc" as const },
  },
  externalMapping: { select: { externalId: true } },
} satisfies Prisma.WorkOrderTicketSelect;

const relatedLinkSelect = { id: true, reason: true, createdAt: true } as const;

/** The reason of the PATCH that sets a parent Done when its last child is. */
export const ALL_CHILD_TICKETS_DONE = "all-child-tickets-done";

const timelineUserSelect = { id: true, name: true, image: true } as const;

export const rescheduleRequestSelect = {
  id: true,
  status: true,
  fromScheduledAt: true,
  proposedAt: true,
  reason: true,
  createdAt: true,
  requestedBy: { select: timelineUserSelect },
  decidedBy: { select: timelineUserSelect },
  decidedAt: true,
  decisionReason: true,
} satisfies Prisma.RescheduleRequestSelect;

export const ticketDetailInclude = {
  departments: {
    select: { id: true, name: true, color: true },
    orderBy: { name: "asc" as const },
  },
  assignee: {
    select: {
      id: true,
      name: true,
      email: true,
      department: { select: { id: true, name: true, color: true } },
    },
  },
  creator: { select: { id: true, name: true, email: true } },
  parent: { select: { id: true, summary: true } },
  ...parentValuesSelect,
  children: {
    where: { ticket: null },
    select: {
      id: true,
      summary: true,
      status: true,
      assignee: { select: { id: true, name: true } },
      departments: {
        select: { id: true, name: true, color: true },
        orderBy: { name: "asc" as const },
      },
      _count: { select: { comments: true } },
    },
    orderBy: { createdAt: "asc" as const },
  },
  vulnerabilities: {
    select: { id: true, displayId: true, severity: true },
  },
  assets: {
    select: {
      ticket: { select: { id: true, status: true } },
      asset: {
        select: {
          id: true,
          hostname: true,
          ip: true,
          serialNumber: true,
          role: true,
          status: true,
          macAddress: true,
          location: true,
          manufacturerId: true,
          productId: true,
          versionId: true,
          manufacturer: { select: { canonicalDisplayName: true } },
          product: {
            select: {
              canonicalDisplayName: true,
              deviceTypeId: true,
              ...deviceTypeLabelSelect,
            },
          },
          version: { select: { canonicalName: true } },
        },
      },
    },
  },
  issues: {
    select: {
      id: true,
      status: true,
      affected: { select: { vulnerabilityId: true, status: true } },
    },
  },
  remediations: {
    select: {
      id: true,
      description: true,
      deviceGroupMatchings: {
        select: {
          manufacturerId: true,
          productId: true,
          versionId: true,
          versionRange: true,
        },
      },
    },
  },
  comments: {
    include: {
      author: {
        select: {
          id: true,
          name: true,
          email: true,
          image: true,
          department: { select: { id: true, name: true, color: true } },
        },
      },
    },
    orderBy: { createdAt: "asc" as const },
  },
  // The timeline shows each request and its decision.
  rescheduleRequests: {
    select: rescheduleRequestSelect,
    orderBy: { createdAt: "desc" as const },
  },
  sourceLinks: {
    select: {
      sourceType: true,
      sourceRecord: {
        select: { id: true, channel: true, externalId: true },
      },
    },
    orderBy: { createdAt: "desc" as const },
  },
  externalMapping: externalMappingWithSyncSelect,
  notification: { select: { id: true, title: true, type: true } },
  // The plan's work orders and both sides of the undirected link table; the
  // server merges them into `relatedTickets` (see withRelatedTickets in
  // server/routers.ts). Self isn't excluded from `workOrders` — a Prisma include
  // can't reference its own parent's id — so the server filters it out.
  mitigationPlan: {
    select: {
      title: true,
      createdAt: true,
      workOrders: {
        select: relatedTicketRefSelect,
        orderBy: { createdAt: "asc" as const },
      },
    },
  },
  linksAsA: {
    select: {
      ...relatedLinkSelect,
      ticketB: { select: relatedTicketRefSelect },
    },
  },
  linksAsB: {
    select: {
      ...relatedLinkSelect,
      ticketA: { select: relatedTicketRefSelect },
    },
  },
} satisfies Prisma.WorkOrderTicketInclude;

type TicketDetailPayload = Prisma.WorkOrderTicketGetPayload<{
  include: typeof ticketDetailInclude;
}>;

export type RelatedTicketRef =
  TicketDetailPayload["linksAsA"][number]["ticketB"];

export type TicketPlanRow = TicketDetailPayload["mitigationPlan"];

// A "plan" entry is a sibling in the same mitigation plan and has no link row.
// A "manual" entry is a WorkOrderTicketLink row; `samePlan` marks one whose
// ticket is also a plan sibling, which then appears only once, as the manual entry.
export type RelatedTicketLink = {
  source: "plan" | "manual";
  linkId: string | null;
  reason: string | null;
  samePlan: boolean;
  createdAt: Date;
  ticket: RelatedTicketRef;
};

// What clients receive from the detail endpoints: the plan siblings and the
// two link sides are collapsed server-side into one `relatedTickets` list. The
// server also adds the fields that a platform owns, from the ticket's mappings.
export type TicketDetail = Omit<
  TicketDetailPayload,
  "linksAsA" | "linksAsB" | "mitigationPlan" | "ticket" | "issues"
> & {
  parentValues: InheritedTicketValues | null;
  relatedTickets: RelatedTicketLink[];
  mitigationPlan: { title: string } | null;
  issues: z.infer<typeof ticketIssueSchema>[];
  lockedFields: LockedField[];
  history: z.infer<typeof ticketHistoryItemSchema>[];
};

// Include shape for the public list endpoint — base ticket fields plus the linked
// entities most callers want to slice on.
export const workOrderListInclude = {
  departments: {
    select: { id: true, name: true, color: true },
    orderBy: { name: "asc" as const },
  },
  assignee: { select: { id: true, name: true, email: true } },
  assets: {
    select: {
      asset: {
        select: {
          id: true,
          hostname: true,
          ip: true,
          serialNumber: true,
          role: true,
        },
      },
    },
  },
  vulnerabilities: {
    select: { id: true, displayId: true, severity: true },
  },
  remediations: { select: { id: true, description: true } },
} satisfies Prisma.WorkOrderTicketInclude;

export type WorkOrderListItem = Prisma.WorkOrderTicketGetPayload<{
  include: typeof workOrderListInclude;
}>;

/**
 * A submitted work order that is not DONE, at the top of its tree. Per-asset
 * tickets are always excluded. With a department, a sub-ticket is included
 * only when its parent does not have that department, so no list shows a
 * ticket both as a row and under its parent's children.
 */
export const topLevelOpenWorkOrderWhere = (
  departmentId?: string,
): Prisma.WorkOrderTicketWhereInput => ({
  isDraft: false,
  ticket: null,
  status: { not: TicketStatus.DONE },
  ...(departmentId
    ? {
        departments: { some: { id: departmentId } },
        OR: [
          { parentId: null },
          { parent: { departments: { none: { id: departmentId } } } },
        ],
      }
    : { parentId: null }),
});

export const WORK_ORDER_LLM_ASSET_LIMIT = 20;
export const WORK_ORDER_LLM_COMMENT_LIMIT = 5;
export const WORK_ORDER_LLM_VULNERABILITY_LIMIT = 5;
export const WORK_ORDER_LLM_OPEN_CHILD_LIMIT = 10;

// Select shapes for the agent-only procedures. Every field here costs model
// context on every call, so keep them to what answers "who is doing what, and
// how far along is it".
export const workOrderLlmSelect = {
  id: true,
  summary: true,
  status: true,
  category: true,
  priority: true,
  scheduledAt: true,
  updatedAt: true,
  departments: { select: { name: true }, orderBy: { name: "asc" as const } },
  assignee: { select: { name: true } },
  vulnerabilities: {
    select: { id: true, displayId: true },
    take: WORK_ORDER_LLM_VULNERABILITY_LIMIT,
  },
  children: {
    where: { ticket: null, status: { not: TicketStatus.DONE } },
    select: { id: true, summary: true, status: true },
    orderBy: { createdAt: "asc" as const },
    take: WORK_ORDER_LLM_OPEN_CHILD_LIMIT,
  },
  _count: {
    select: {
      assets: true,
      children: { where: { ticket: null } },
      comments: true,
      vulnerabilities: true,
    },
  },
} satisfies Prisma.WorkOrderTicketSelect;

export const workOrderLlmDetailSelect = {
  ...workOrderLlmSelect,
  notification: { select: { id: true, title: true } },
  body: true,
  submissionState: true,
  children: {
    where: { ticket: null },
    select: { id: true, summary: true, status: true },
    orderBy: { createdAt: "asc" as const },
  },
  // Per-asset platforms file one external record per asset, so the mapping
  // lives on the per-asset ticket, not on the parent.
  assets: {
    select: {
      asset: { select: { id: true, hostname: true } },
      ticket: {
        select: {
          status: true,
          externalMapping: externalMappingSelect,
        },
      },
    },
    take: WORK_ORDER_LLM_ASSET_LIMIT,
  },
  remediations: { select: { id: true, description: true } },
  externalMapping: externalMappingSelect,
  comments: {
    select: {
      body: true,
      createdAt: true,
      author: { select: { name: true } },
    },
    orderBy: { createdAt: "desc" as const },
    take: WORK_ORDER_LLM_COMMENT_LIMIT,
  },
} satisfies Prisma.WorkOrderTicketSelect;

// --- Integration ingestion -------------------------------------------------

// One work-order item as pushed by an integration (e.g. a Fleet activity mapped
// by the AI sync). `summary` is the only required field; everything else falls
// back to model defaults. `scheduledAt` is an ISO-8601 string, coerced to a
// Date at upload time.
export const workOrderIntegrationItemSchema = z.object({
  summary: z.string().min(1, "summary is required"),
  status: z.enum(TicketStatus).optional(),
  category: z.enum(TicketCategory).optional(),
  body: z.string().nullish(),
  sourceLabel: z.string().nullish(),
  suggestedAssignee: z.string().nullish(),
  // Fleet emits naive local datetimes (e.g. "2026-07-22T13:02:00"); the mapper
  // should append the request's UTC offset, but we accept both offset and local
  // forms so one un-offset value can't reject the entire batch.
  scheduledAt: z.string().datetime({ offset: true, local: true }).nullish(),
});

export const integrationWorkOrderInputSchema = createIntegrationInputSchema(
  workOrderIntegrationItemSchema,
);

// --- Input ----------------------------------------------------------------

export const workOrderListFilterSchema = z.object({
  departmentIds: z.array(z.string()).optional(),
  assigneeIds: z.array(z.string()).optional(),
});

export const workOrderLlmFilterSchema = z.object({
  notificationId: z.string().optional(),
  vulnerabilityId: z.string().optional(),
  assetId: z.string().optional(),
  departmentId: z.string().optional(),
  status: z.array(z.enum(TicketStatus)).optional(),
});

// --- Output ---------------------------------------------------------------

const departmentItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string().nullable(),
});

const assigneeItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().nullable(),
});

const linkedAssetSchema = z.object({
  id: z.string(),
  hostname: z.string().nullable(),
  ip: z.string().nullable(),
  serialNumber: z.string().nullable(),
  role: z.string().nullable(),
});

const assetTicketItemSchema = z.object({ asset: linkedAssetSchema });

const linkedVulnerabilitySchema = z.object({
  id: z.string(),
  displayId: z.string(),
  severity: z.enum(Severity).nullable(),
});

const linkedRemediationSchema = z.object({
  id: z.string(),
  description: z.string().nullable(),
});

export type Availability = "AVAILABLE" | "PARTIAL" | "UNAVAILABLE";

export const workOrderListItemSchema = z.object({
  id: z.string(),
  summary: z.string(),
  status: z.enum(TicketStatus),
  category: z.enum(TicketCategory).nullable(),
  scheduledAt: z.date().nullable(),
  scheduledEndTime: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  parentId: z.string().nullable(),
  creatorId: z.string().nullable(),
  assigneeId: z.string().nullable(),
  sourceLabel: z.string().nullable(),
  departments: z.array(departmentItemSchema),
  assignee: assigneeItemSchema.nullable(),
  assets: z.array(assetTicketItemSchema),
  vulnerabilities: z.array(linkedVulnerabilitySchema),
  remediations: z.array(linkedRemediationSchema),
});

export const paginatedWorkOrderListResponseSchema =
  createPaginatedResponseSchema(workOrderListItemSchema);

// --- Detail-view schemas (getOne, update, attach/detach asset) ----------------

const ticketCreatorSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().nullable(),
});

const inheritedTicketValuesSchema = z.object({
  category: z.enum(TicketCategory).nullable(),
  priority: z.enum(Priority).nullable(),
  sourceLabel: z.string().nullable(),
  scheduledAt: z.date().nullable(),
});

const ticketParentRefSchema = z
  .object({ id: z.string(), summary: z.string() })
  .nullable();

const siblingWorkOrderSchema = z.object({
  id: z.string(),
  summary: z.string(),
  status: z.enum(TicketStatus),
  assignee: z.object({ id: z.string(), name: z.string() }).nullable(),
});

const ticketChildRefSchema = siblingWorkOrderSchema.extend({
  departments: z.array(departmentItemSchema),
  _count: z.object({ comments: z.number() }),
});

const relatedTicketRefSchema = z.object({
  id: z.string(),
  summary: z.string(),
  status: z.enum(TicketStatus),
  departments: z.array(departmentItemSchema),
  externalMapping: z.object({ externalId: z.string() }).nullable(),
});

const relatedTicketLinkSchema = z.object({
  source: z.enum(["plan", "manual"]),
  linkId: z.string().nullable(),
  reason: z.string().nullable(),
  samePlan: z.boolean(),
  createdAt: z.date(),
  ticket: relatedTicketRefSchema,
});

const ticketMitigationPlanSchema = z.object({ title: z.string() });

const detailAssigneeSchema = assigneeItemSchema.extend({
  department: departmentItemSchema.nullable(),
});

// A link plus the snapshot it points at. sourceType lives on the link because
// it describes the decision to attach, not the record.
const ticketSourceSchema = z.object({
  sourceType: z.enum(SourceLinkType),
  sourceRecord: z.object({
    id: z.string(),
    channel: z.enum(SourceChannel),
    externalId: z.string().nullable(),
  }),
});

const ticketExternalMappingSchema = z.object({
  id: z.string(),
  externalId: z.string(),
  lastSynced: z.date().nullable(),
  upstreamApi: z.string().nullable(),
  webUrl: z.string().nullable(),
  integration: z.object({
    id: z.string(),
    name: z.string(),
    platform: z.enum(PlatformEnum),
  }),
});

const ticketNotificationRefSchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  type: z.enum(NotificationType),
});

const ticketCommentAuthorSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  image: z.string().nullable(),
  department: departmentItemSchema.nullable(),
});

export const ticketCommentResponseSchema = z.object({
  id: z.string(),
  ticketId: z.string(),
  authorId: z.string(),
  body: z.string(),
  createdAt: z.date(),
  updatedAt: z.date(),
  author: ticketCommentAuthorSchema,
});

const detailLinkedAssetSchema = linkedAssetSchema.extend({
  status: z.enum(AssetStatus).nullable(),
  macAddress: z.string().nullable(),
  // Prisma's Json column. Using z.any() so the inferred TS type is `any`,
  // which stays assignable to Prisma.JsonValue on the UI side.
  location: z.any(),
  manufacturerId: z.string().nullable(),
  productId: z.string().nullable(),
  versionId: z.string().nullable(),
  manufacturer: z.object({ canonicalDisplayName: z.string() }).nullable(),
  product: z
    .object({
      canonicalDisplayName: z.string(),
      deviceTypeId: z.string().nullable(),
      deviceType: deviceTypeLabelSchema,
    })
    .nullable(),
  version: z.object({ canonicalName: z.string() }).nullable(),
});

const detailAssetTicketSchema = z.object({
  ticket: z.object({ id: z.string(), status: z.enum(TicketStatus) }),
  asset: detailLinkedAssetSchema,
});

const detailLinkedRemediationSchema = z.object({
  id: z.string(),
  description: z.string().nullable(),
  deviceGroupMatchings: z.array(
    z.object({
      manufacturerId: z.string(),
      productId: z.string().nullable(),
      versionId: z.string().nullable(),
      versionRange: z.string().nullable(),
    }),
  ),
});

const ticketIssueSchema = z.object({
  id: z.string(),
  status: z.enum(AffectedStatus),
  vulnerabilityId: z.string(),
});

const timelineUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  image: z.string().nullable(),
});

// One write to the ticket, from `readHistory`.
const ticketHistoryItemSchema = z.object({
  id: z.string(),
  kind: z.enum(ObservationKind),
  source: z.enum(ProvenanceSource),
  integrationName: z
    .string()
    .nullable()
    .describe(
      "The integration's name at the time, when source is INTEGRATION.",
    ),
  actor: timelineUserSchema
    .nullable()
    .describe(
      "Null once the user is deleted, and for most integration writes.",
    ),
  reason: z.string().nullable(),
  observedAt: z.date(),
  changes: z.array(
    z.object({
      field: z.string(),
      // A foreign key or a set member is `{ id, label }`, and a time an ISO
      // string. A set member in `newValue` only was attached, and in
      // `oldValue` only was detached.
      oldValue: z.unknown(),
      newValue: z.unknown(),
      changedAt: z.date(),
    }),
  ),
});

const rescheduleRequestSchema = z.object({
  id: z.string(),
  status: z.enum(RescheduleStatus),
  fromScheduledAt: z.date().nullable(),
  proposedAt: z.date(),
  reason: z.string().nullable(),
  createdAt: z.date(),
  requestedBy: timelineUserSchema,
  decidedBy: timelineUserSchema.nullable(),
  decidedAt: z.date().nullable(),
  decisionReason: z.string().nullable(),
});

export const workOrderDetailResponseSchema = z.object({
  id: z.string(),
  summary: z.string(),
  status: z.enum(TicketStatus),
  category: z.enum(TicketCategory).nullable(),
  scheduledAt: z.date().nullable(),
  scheduledEndTime: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  lastCommentAt: z.date().nullable(),
  parentId: z.string().nullable(),
  creatorId: z.string().nullable(),
  assigneeId: z.string().nullable(),
  sourceLabel: z.string().nullable(),
  body: z.string().nullable(),
  suggestedAssignee: z.string().nullable(),
  // Set when the ticket came from accepting an agent's work-order proposal.
  chatToolCallId: z.string().nullable(),
  // Where this order is filed, and how far the filing has got. Null target means
  // VIPER tracks it and no vendor platform is involved.
  targetIntegrationId: z.string().nullable(),
  // Prisma's Json column — see the note on `location` above.
  platformPayload: z.any(),
  submissionState: z.enum(SubmissionState),
  submissionError: z.string().nullable(),
  submittedAt: z.date().nullable(),
  priority: z.enum(Priority).nullable(),
  priorityReasonWhy: z.string().nullable(),
  isDraft: z.boolean(),
  mitigationPlanId: z.string().nullable(),
  notificationId: z.string().nullable(),
  departments: z.array(departmentItemSchema),
  assignee: detailAssigneeSchema.nullable(),
  creator: ticketCreatorSchema.nullable(),
  parent: ticketParentRefSchema,
  parentValues: inheritedTicketValuesSchema
    .nullable()
    .describe(
      "On an asset sub-ticket, the parent's values of the fields that the sub-ticket takes from it when its own value is null. Null on every other ticket.",
    ),
  children: z.array(ticketChildRefSchema),
  relatedTickets: z.array(relatedTicketLinkSchema),
  assets: z.array(detailAssetTicketSchema),
  vulnerabilities: z.array(linkedVulnerabilitySchema),
  remediations: z.array(detailLinkedRemediationSchema),
  issues: z.array(ticketIssueSchema),
  comments: z.array(ticketCommentResponseSchema),
  history: z
    .array(ticketHistoryItemSchema)
    .describe("Every write that changed the ticket, oldest first."),
  rescheduleRequests: z.array(rescheduleRequestSchema),
  sourceLinks: z.array(ticketSourceSchema),
  externalMapping: ticketExternalMappingSchema.nullable(),
  // Fields a platform owns. The edit form disables them, and an update that
  // changes one is refused.
  lockedFields: z.array(
    z.object({
      field: z.enum(EDITABLE_WORK_ORDER_FIELDS),
      managedBy: z.string(),
    }),
  ),
  notification: ticketNotificationRefSchema.nullable(),
  mitigationPlan: ticketMitigationPlanSchema.nullable(),
});
