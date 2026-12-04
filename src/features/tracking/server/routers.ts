import { processIntegrationSync } from "@/features/integrations/core/sync/upsert";
import { validatePlatformPayload } from "@/features/work-orders/server/payload";
import {
  editableTicketSelect,
  lockedFieldsFor,
  pushEditToPlatforms,
} from "@/features/work-orders/server/push-edit";
import { dispatchSubmission } from "@/features/work-orders/server/submit";
import "server-only";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  assetNameSearchTerms,
  assetNameSelect,
  deviceTypeLabelSelect,
} from "@/features/assets/utils";
import { notificationVulnerabilityIds } from "@/features/inbox/server/source-links";
import {
  Priority,
  type Prisma,
  RescheduleStatus,
  ResourceType,
  TicketCategory,
  TicketStatus,
} from "@/generated/prisma";
import prisma, { type TransactionClient } from "@/lib/db";
import {
  buildPaginationMeta,
  createPaginatedResponse,
  paginationInputSchema,
} from "@/lib/pagination";
import { requestOrigin } from "@/lib/provenance/origin";
import {
  applyObservation,
  createWithObservation,
  lockEntity,
  promoteDraft,
  updateIgnoredFields,
} from "@/lib/provenance/write";
import {
  createSortParser,
  fetchPaginated,
  processIntegrationToken,
} from "@/lib/router-utils";
import { integrationResponseSchema } from "@/lib/schemas";
import {
  baseProcedure,
  createTRPCRouter,
  protectedProcedure,
} from "@/trpc/init";
import { requireExistence } from "@/trpc/middleware";
import {
  dedupeOtherAssetWorkOrders,
  integrationWorkOrderInputSchema,
  otherAssetWorkOrderSelect,
  paginatedWorkOrderListResponseSchema,
  type RelatedTicketLink,
  type RelatedTicketRef,
  type TicketPlanRow,
  ticketBaseInclude,
  ticketCommentResponseSchema,
  ticketDetailInclude,
  topLevelOpenWorkOrderWhere,
  workOrderDetailResponseSchema,
  workOrderListFilterSchema,
  workOrderListInclude,
  workOrderLlmDetailSelect,
  workOrderLlmFilterSchema,
  workOrderLlmSelect,
} from "../types";
import {
  recordAssetActivity,
  recordChildActivity,
  recordCreationActivity,
  recordLinkActivity,
  recordUpdateActivities,
  snapshotBeforeUpdate,
} from "./activities";
import {
  CREATE_TRANSACTION_TIMEOUT_MS,
  cascadeDoneStatus,
  createAssetTicket,
  createAssetTickets,
  deleteAssetTicket,
  lockWithAncestors,
  parentFieldsSelect,
} from "./asset-tickets";
import {
  assertCanOpen,
  getInterruptionCalendar,
  getInterruptionDetail,
  getInterruptionList,
} from "./interruptions";
import { applyReschedule } from "./reschedule";
import {
  linkTickets,
  moveChild,
  patchTicketSets,
  unlinkTickets,
} from "./ticket-sets";

// A lost create-race (or a retry) surfaces as a P2002 unique violation. Duck-typed
// on `code` rather than `instanceof`: across Next.js module boundaries the thrown
// error can be a different copy of PrismaClientKnownRequestError, so `instanceof`
// is unreliable.
function hasPrismaCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

const isUniqueViolation = (error: unknown): boolean =>
  hasPrismaCode(error, "P2002");

async function assertNoTicketCycle(
  tx: TransactionClient,
  parentId: string,
  childId: string,
): Promise<void> {
  const visited = new Set([childId]);
  let ancestorId: string | null = parentId;

  while (ancestorId) {
    if (visited.has(ancestorId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Cannot create a ticket hierarchy cycle",
      });
    }
    visited.add(ancestorId);

    const ancestor: { parentId: string | null } | null =
      await tx.workOrderTicket.findUnique({
        where: { id: ancestorId },
        select: { parentId: true },
      });
    ancestorId = requireExistence(ancestor, "Parent ticket").parentId;
  }
}

const createSearchFilter = (
  search: string,
): Prisma.WorkOrderTicketWhereInput =>
  search
    ? {
        OR: [
          { summary: { contains: search, mode: "insensitive" } },
          { body: { contains: search, mode: "insensitive" } },
        ],
      }
    : {};

// Whitelist of fields the tracking table can sort on. Anything else in the
// `?sort=` param is ignored so we don't blindly forward arbitrary user input
// to Prisma's orderBy.
const parseSort = createSortParser(
  new Set([
    "summary",
    "status",
    "category",
    "scheduledAt",
    "createdAt",
    "updatedAt",
  ] as const),
  [{ updatedAt: "desc" }],
);

// Postgres puts nulls first in a descending sort. Unscheduled work orders stay
// at the end in both directions.
const ticketOrderBy = (
  sort: string,
): Prisma.WorkOrderTicketOrderByWithRelationInput[] =>
  parseSort(sort).map((order) =>
    order.scheduledAt
      ? { scheduledAt: { sort: order.scheduledAt, nulls: "last" } }
      : order,
  );

const ticketLinkedCount = (count: {
  issues: number;
  vulnerabilities: number;
  remediations: number;
  assets: number;
}) => count.issues + count.vulnerabilities + count.remediations + count.assets;

const buildLinkedPreview = (ticket: {
  vulnerabilities: { id: string; displayId: string }[];
  assets: { asset: { id: string; hostname: string | null } }[];
}) => [
  ...ticket.vulnerabilities.map((v) => ({
    id: v.id,
    label: v.displayId,
  })),
  ...ticket.assets.map(({ asset: a }) => ({
    id: a.id,
    label: a.hostname ?? a.id,
  })),
];

type LinkRow = { id: string; reason: string | null; createdAt: Date };

const toRelatedTicketLink = (
  link: LinkRow,
  ticket: RelatedTicketRef,
  planTicketIds: Set<string>,
): RelatedTicketLink => ({
  source: "manual",
  linkId: link.id,
  reason: link.reason,
  samePlan: planTicketIds.has(ticket.id),
  createdAt: link.createdAt,
  ticket,
});

// Merge the plan siblings and both sides of the undirected link table into one
// list: plan siblings first, in plan order, then links oldest first, so a pair
// renders identically on either ticket's page. A sibling that is also linked
// appears once, as the link, because its reason is more specific.
const withRelatedTickets = <
  T extends {
    id: string;
    mitigationPlan: TicketPlanRow;
    linksAsA: (LinkRow & { ticketB: RelatedTicketRef })[];
    linksAsB: (LinkRow & { ticketA: RelatedTicketRef })[];
  },
>(
  row: T,
): Omit<T, "linksAsA" | "linksAsB" | "mitigationPlan"> & {
  relatedTickets: RelatedTicketLink[];
  mitigationPlan: { title: string } | null;
} => {
  const { linksAsA, linksAsB, mitigationPlan, ...rest } = row;
  const siblings =
    mitigationPlan?.workOrders.filter((t) => t.id !== row.id) ?? [];
  const planTicketIds = new Set(siblings.map((t) => t.id));
  const manual = [
    ...linksAsA.map((l) => toRelatedTicketLink(l, l.ticketB, planTicketIds)),
    ...linksAsB.map((l) => toRelatedTicketLink(l, l.ticketA, planTicketIds)),
  ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const linkedIds = new Set(manual.map((l) => l.ticket.id));
  const plan: RelatedTicketLink[] = mitigationPlan
    ? siblings
        .filter((t) => !linkedIds.has(t.id))
        .map((ticket) => ({
          source: "plan",
          linkId: null,
          reason: `Same mitigation plan: ${mitigationPlan.title}`,
          samePlan: true,
          createdAt: mitigationPlan.createdAt,
          ticket,
        }))
    : [];
  return {
    ...rest,
    relatedTickets: [...plan, ...manual],
    mitigationPlan: mitigationPlan && { title: mitigationPlan.title },
  };
};

const toTicketDetail = <
  T extends {
    externalMapping: Parameters<typeof lockedFieldsFor>[0];
  } & Parameters<typeof withRelatedTickets>[0],
>(
  row: T,
) => ({
  ...withRelatedTickets(row),
  lockedFields: lockedFieldsFor(row.externalMapping),
});

type ScheduleWindow = {
  scheduledAt: Date | null;
  scheduledEndTime: Date | null;
};

const assertTimeRange = (
  before: ScheduleWindow,
  edit: Partial<ScheduleWindow>,
) => {
  const {
    scheduledAt: start = before.scheduledAt,
    scheduledEndTime: end = before.scheduledEndTime,
  } = edit;
  const timesChanged =
    edit.scheduledAt !== undefined || edit.scheduledEndTime !== undefined;
  if (timesChanged && end && (!start || end <= start)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "The end time must be after the start time",
    });
  }
};

// getMany rows additionally carry the current user's `seenBy` so we can derive
// the unread-comments indicator.
const seenByFor = (userId: string) =>
  ({
    seenBy: { where: { userId }, select: { seenAt: true } },
  }) satisfies Prisma.WorkOrderTicketInclude;

// A ticket has unread comments when its latest comment is newer than the
// current user's last view (or they've never viewed it).
const hasUnread = (
  lastCommentAt: Date | null,
  seenBy: { seenAt: Date }[],
): boolean => {
  if (!lastCommentAt) return false;
  const seenAt = seenBy[0]?.seenAt;
  return !seenAt || lastCommentAt > seenAt;
};

// Collapse the per-user `seenBy` array into the boolean the table renders.
// `lastCommentAt` is passed explicitly so parents can use a value rolled up
// across their children.
const withUnreadFlag = <T extends { seenBy: { seenAt: Date }[] }>(
  row: T,
  lastCommentAt: Date | null,
): Omit<T, "seenBy"> & { hasUnreadComments: boolean } => {
  const { seenBy, ...rest } = row;
  return { ...rest, hasUnreadComments: hasUnread(lastCommentAt, seenBy) };
};

const badRequest = (message: string) =>
  new TRPCError({ code: "BAD_REQUEST", message });

// The fields a user edits on a ticket. `create` takes them whole, `update`
// takes any subset.
const ticketFieldsSchema = z.object({
  summary: z.string().trim().min(1).max(255),
  body: z.string().max(50_000).nullish(),
  status: z.enum(TicketStatus),
  category: z.enum(TicketCategory),
  priority: z.enum(Priority),
  departmentIds: z
    .array(z.string())
    .describe("Replaces the departments. An empty array clears them."),
  assigneeId: z.string().nullish(),
  scheduledAt: z.coerce.date().nullish(),
  scheduledEndTime: z.coerce
    .date()
    .nullish()
    .describe(
      "Must be after scheduledAt. To clear scheduledAt, clear this too.",
    ),
});

const RESCHEDULE_STATUS = {
  approve: "APPROVED",
  decline: "DECLINED",
  cancel: "CANCELLED",
} as const;

const linkedWorkOrderSelect = {
  id: true,
  summary: true,
  body: true,
  status: true,
  category: true,
  scheduledAt: true,
  departments: {
    select: { id: true, name: true, color: true },
    orderBy: { name: "asc" },
  },
  _count: { select: { comments: true } },
} satisfies Prisma.WorkOrderTicketSelect;

type LinkedWorkOrder = Prisma.WorkOrderTicketGetPayload<{
  select: typeof linkedWorkOrderSelect;
}>;

const withCommentCount = <T extends { _count: { comments: number } }>({
  _count,
  ...ticket
}: T) => ({ ...ticket, commentCount: _count.comments });

const linkedWorkOrdersInputSchema = paginationInputSchema
  .extend({
    assetId: z.string().optional(),
    vulnerabilityId: z.string().optional(),
  })
  .refine(
    (input) => Boolean(input.assetId) !== Boolean(input.vulnerabilityId),
    {
      message: "Pass exactly one of assetId and vulnerabilityId",
    },
  );

export const trackingRouter = createTRPCRouter({
  getMany: protectedProcedure
    .input(paginationInputSchema)
    .query(async ({ input, ctx }) => {
      const { search } = input;

      const where: Prisma.WorkOrderTicketWhereInput = {
        AND: [
          { parentId: null },
          { isDraft: false },
          createSearchFilter(search),
        ],
      };

      const totalCount = await prisma.workOrderTicket.count({ where });
      const meta = buildPaginationMeta(input, totalCount);

      const seenBy = seenByFor(ctx.auth.user.id);
      const tickets = await prisma.workOrderTicket.findMany({
        skip: meta.skip,
        take: meta.take,
        where,
        include: {
          ...ticketBaseInclude,
          ...seenBy,
          children: {
            include: { ...ticketBaseInclude, ...seenBy },
            // Asset sub-tickets are listed on the parent's Linked Assets tab.
            where: { isDraft: false, ticket: null },
            orderBy: { createdAt: "asc" },
          },
        },
        orderBy: ticketOrderBy(input.sort),
      });

      const items = tickets.map((t) => {
        const children = t.children.map((c) =>
          withUnreadFlag(
            {
              ...c,
              linkedCount: ticketLinkedCount(c._count),
              commentCount: c._count.comments,
              linkedPreview: buildLinkedPreview(c),
            },
            c.lastCommentAt,
          ),
        );

        const rolledLinked =
          ticketLinkedCount(t._count) +
          children.reduce((sum, c) => sum + c.linkedCount, 0);
        const rolledComments =
          t._count.comments +
          children.reduce((sum, c) => sum + c.commentCount, 0);

        // Roll up linked items from children so parents with no direct links
        // still show preview chips drawn from their children's scope.
        const seen = new Set<string>();
        const rolledPreview = [
          ...buildLinkedPreview(t),
          ...children.flatMap((c) => c.linkedPreview),
        ].filter((item) => {
          if (seen.has(item.id)) return false;
          seen.add(item.id);
          return true;
        });

        // Roll up the latest comment time across the parent and its children so
        // the parent row flags unread comments anywhere in its subtree.
        const commentTimes = [
          t.lastCommentAt,
          ...t.children.map((c) => c.lastCommentAt),
        ].filter((d): d is Date => d !== null);
        const rolledLastCommentAt = commentTimes.length
          ? new Date(Math.max(...commentTimes.map((d) => d.getTime())))
          : null;

        return withUnreadFlag(
          {
            ...t,
            children,
            linkedCount: rolledLinked,
            commentCount: rolledComments,
            linkedPreview: rolledPreview,
          },
          rolledLastCommentAt,
        );
      });

      return createPaginatedResponse(items, meta);
    }),

  getManyByAssetId: protectedProcedure
    .input(z.object({ assetId: z.string() }))
    .query(async ({ input }) => {
      const asset = await prisma.asset.findUnique({
        where: { id: input.assetId },
        select: { id: true },
      });
      requireExistence(asset, "Asset");

      const tickets = await prisma.workOrderTicket.findMany({
        where: {
          isDraft: false,
          status: { not: TicketStatus.DONE },
          ticket: { assetId: input.assetId },
        },
        select: linkedWorkOrderSelect,
        orderBy: { updatedAt: "desc" },
      });

      return tickets.map(withCommentCount);
    }),

  // One page of the work orders that the asset and vulnerability drawers list.
  // An asset lists its per-asset sub-tickets, so each row carries the status
  // of the work on that asset. A vulnerability lists every other ticket that
  // names it, directly or through one of its issues, a child ticket included.
  getManyLinked: protectedProcedure
    .input(linkedWorkOrdersInputSchema)
    .query(async ({ input }) => {
      const where: Prisma.WorkOrderTicketWhereInput = {
        isDraft: false,
        ...(input.assetId
          ? { ticket: { assetId: input.assetId } }
          : {
              ticket: null,
              OR: [
                { vulnerabilities: { some: { id: input.vulnerabilityId } } },
                {
                  issues: { some: { vulnerabilityId: input.vulnerabilityId } },
                },
              ],
            }),
      };
      const result = await fetchPaginated(prisma.workOrderTicket, input, {
        where,
        select: linkedWorkOrderSelect,
        // TicketStatus declares DONE last, so ascending status lists finished
        // work after open work. The id breaks ties, so a page boundary
        // falls in the same place on every read.
        orderBy: [{ status: "asc" }, { updatedAt: "desc" }, { id: "desc" }],
      });
      // fetchPaginated types its rows as any. The select decides the row.
      const items: LinkedWorkOrder[] = result.items;
      return { ...result, items: items.map(withCommentCount) };
    }),

  getOtherAssetWorkOrders: protectedProcedure
    .input(z.object({ ticketId: z.string() }))
    .query(async ({ input }) => {
      // The scope is exactly what the Linked Assets table shows: AssetTicket
      // rows parented here. A per-asset child ticket therefore has no scope of
      // its own — its asset hangs off the `ticket` relation, not `assets` —
      // which matches the empty Linked Assets table on that page.
      const ticket = requireExistence(
        await prisma.workOrderTicket.findUnique({
          where: { id: input.ticketId },
          select: {
            id: true,
            parentId: true,
            assets: { select: { assetId: true } },
          },
        }),
        "Ticket",
      );

      const assetIds = ticket.assets.map((a) => a.assetId);
      if (assetIds.length === 0) return [];

      // This ticket and its parent are the same piece of work, not a
      // neighbouring one.
      const excludedIds = ticket.parentId
        ? [ticket.id, ticket.parentId]
        : [ticket.id];

      // Driven from AssetTicket's @@index([assetId]): a handful of join rows,
      // then their parents by primary key.
      const rows = await prisma.assetTicket.findMany({
        where: {
          assetId: { in: assetIds },
          // Per-asset status, as the asset page uses: a work order that is
          // Done for this asset but still open elsewhere is not active here.
          ticket: { status: { not: TicketStatus.DONE } },
          parentTicket: {
            id: { notIn: excludedIds },
            isDraft: false,
            status: { not: TicketStatus.DONE },
            // Parent/standalone rows only — never a per-asset child ticket.
            ticket: null,
            // Not one of this ticket's own sub-tickets. Spelled as an explicit
            // OR so rows with a null parentId are unambiguously kept.
            OR: [{ parentId: null }, { parentId: { not: input.ticketId } }],
          },
        },
        select: {
          assetId: true,
          // The per-asset child ticket, so the By asset view can show this
          // asset's own status rather than the work order's overall status.
          ticket: { select: { id: true, status: true } },
          parentTicket: { select: otherAssetWorkOrderSelect },
        },
      });

      return dedupeOtherAssetWorkOrders(rows);
    }),

  // Agent-only (query_platform_data). Not exposed over OpenAPI.
  getManyForLlm: protectedProcedure
    .input(paginationInputSchema.extend(workOrderLlmFilterSchema.shape))
    .query(async ({ input }) => {
      const { search, notificationId, vulnerabilityId, assetId, departmentId } =
        input;
      const filters: Prisma.WorkOrderTicketWhereInput[] = [
        {
          ...topLevelOpenWorkOrderWhere(departmentId),
          ...(input.status?.length && { status: { in: input.status } }),
        },
        createSearchFilter(search),
      ];

      // Most tickets (chat, email, Fleet sync) carry no notification FK, so a
      // ticket that shares a vulnerability with the notification also counts.
      if (notificationId) {
        const vulnerabilityIds =
          await notificationVulnerabilityIds(notificationId);
        filters.push({
          OR: [
            { notificationId },
            { mitigationPlan: { notificationId } },
            { vulnerabilities: { some: { id: { in: vulnerabilityIds } } } },
          ],
        });
      }
      if (vulnerabilityId) {
        filters.push({ vulnerabilities: { some: { id: vulnerabilityId } } });
      }
      if (assetId) {
        filters.push({ assets: { some: { assetId } } });
      }

      const result = await fetchPaginated(prisma.workOrderTicket, input, {
        where: { AND: filters },
        select: {
          ...workOrderLlmSelect,
          notificationId: true,
          mitigationPlan: { select: { notificationId: true } },
        },
        orderBy: { updatedAt: "desc" },
      });

      return {
        ...result,
        items: result.items.map(
          ({ notificationId: directId, mitigationPlan, ...ticket }) => ({
            ...ticket,
            ...(notificationId && {
              relation:
                directId === notificationId ||
                mitigationPlan?.notificationId === notificationId
                  ? ("direct" as const)
                  : ("sharedVulnerability" as const),
            }),
          }),
        ),
      };
    }),

  getOneForLlm: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input }) => {
      const ticket = await prisma.workOrderTicket.findUnique({
        where: { id: input.id },
        select: workOrderLlmDetailSelect,
      });
      const { assets, ...rest } = requireExistence(ticket, "Ticket");
      return {
        ...rest,
        assets: assets.map(({ asset, ticket }) => ({
          ...asset,
          status: ticket.status,
          externalMapping: ticket.externalMapping,
        })),
      };
    }),

  getOne: protectedProcedure
    .input(z.object({ id: z.string() }))
    .meta({
      openapi: {
        method: "GET",
        path: "/work-orders/{id}",
        tags: ["Work Orders"],
        summary: "Get a work-order ticket",
        description:
          "Fetch a single work-order ticket with linked entities, sub-tickets, and comments.",
      },
    })
    .output(workOrderDetailResponseSchema)
    .query(async ({ input }) => {
      const ticket = await prisma.workOrderTicket.findUnique({
        where: { id: input.id },
        include: ticketDetailInclude,
      });
      return toTicketDetail(requireExistence(ticket, "Ticket"));
    }),

  list: protectedProcedure
    .input(paginationInputSchema.extend(workOrderListFilterSchema.shape))
    .meta({
      openapi: {
        method: "GET",
        path: "/work-orders",
        tags: ["Work Orders"],
        summary: "List work-order tickets",
        description:
          "Return a paginated set of work-order tickets matching the given filters, with linked entities (assets, vulnerabilities, remediations) included.",
      },
    })
    .output(paginatedWorkOrderListResponseSchema)
    .query(async ({ input }) => {
      const { search, departmentIds, assigneeIds } = input;
      const filters: Prisma.WorkOrderTicketWhereInput[] = [
        { isDraft: false, ticket: null },
        createSearchFilter(search),
      ];

      if (departmentIds && departmentIds.length > 0) {
        filters.push({
          departments: { some: { id: { in: departmentIds } } },
        });
      }
      if (assigneeIds && assigneeIds.length > 0) {
        filters.push({ assigneeId: { in: assigneeIds } });
      }

      return fetchPaginated(prisma.workOrderTicket, input, {
        where: { AND: filters },
        include: workOrderListInclude,
        orderBy: ticketOrderBy(input.sort),
      });
    }),

  create: protectedProcedure
    .input(
      ticketFieldsSchema.extend({
        status: ticketFieldsSchema.shape.status.default(TicketStatus.TO_DO),
        category: ticketFieldsSchema.shape.category.default(
          TicketCategory.OTHER,
        ),
        priority: ticketFieldsSchema.shape.priority.default(Priority.Unsorted),
        departmentIds: ticketFieldsSchema.shape.departmentIds.default([]),
        assetIds: z
          .array(z.string())
          // The parent and its children are written one at a time in one
          // interactive transaction, see CREATE_TRANSACTION_TIMEOUT_MS.
          .max(50)
          .default([])
          .describe(
            "Assets to link. Each one gets a dedicated child ticket, as attachAsset does.",
          ),
      }),
    )
    .meta({
      openapi: {
        method: "POST",
        path: "/work-orders",
        tags: ["Work Orders"],
        summary: "Create a work-order ticket",
        description:
          "Create a work-order ticket that VIPER tracks, with an optional set of linked assets. Returns the new ticket detail.",
      },
    })
    .output(workOrderDetailResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { assetIds, departmentIds, ...fields } = input;
      assertTimeRange({ scheduledAt: null, scheduledEndTime: null }, fields);

      // Read before the transaction so the children do not each re-read their
      // asset inside it, and so a missing asset is refused before any write.
      const uniqueAssetIds = [...new Set(assetIds)];
      const assets =
        uniqueAssetIds.length > 0
          ? await prisma.asset.findMany({
              where: { id: { in: uniqueAssetIds } },
              select: assetNameSelect,
            })
          : [];
      if (assets.length !== uniqueAssetIds.length) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "An asset does not exist",
        });
      }

      return prisma
        .$transaction(
          async (tx) => {
            const origin = requestOrigin(ctx.auth);
            const stated = { ...fields, body: fields.body?.trim() || null };
            // The children are created with the parent, so its CREATE states
            // them as its assets.
            const parent = await createWithObservation(
              tx,
              {
                entityType: "WORK_ORDER",
                fields: {
                  ...stated,
                  departments: departmentIds,
                  assets: uniqueAssetIds,
                },
                origin,
              },
              async (raw) => {
                const created = await raw.workOrderTicket.create({
                  data: {
                    ...stated,
                    creatorId: ctx.auth.user.id,
                    departments: {
                      connect: departmentIds.map((id) => ({ id })),
                    },
                  },
                  select: { id: true, ...parentFieldsSelect },
                });
                // TODO VW-605 (PR 12): the CREATE replaces this.
                await recordCreationActivity(tx, created.id);
                await createAssetTickets(tx, {
                  parentTicketId: created.id,
                  parent: created,
                  assets,
                  origin,
                  actorId: ctx.auth.user.id,
                });
                return created;
              },
            );

            const created = await tx.workOrderTicket.findUniqueOrThrow({
              where: { id: parent.id },
              include: ticketDetailInclude,
            });
            return toTicketDetail(created);
          },
          { timeout: CREATE_TRANSACTION_TIMEOUT_MS },
        )
        .catch((error) => {
          // A missing department surfaces as a Prisma record-not-found, and a
          // missing assignee as a foreign-key violation.
          if (hasPrismaCode(error, "P2025") || hasPrismaCode(error, "P2003")) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "An assignee or department does not exist",
            });
          }
          throw error;
        });
    }),

  update: protectedProcedure
    .input(ticketFieldsSchema.partial().extend({ id: z.string() }))
    .meta({
      openapi: {
        method: "PATCH",
        path: "/work-orders/{id}",
        tags: ["Work Orders"],
        summary: "Update a work-order ticket",
        description:
          "Partially update a work-order ticket. Omitted fields are unchanged, and null clears a nullable field. For a ticket that syncs with an external platform, a change to a field in `lockedFields`, or to a synced field while the integration is disabled, returns 400. If the platform refuses the edit, the request returns 500 and nothing is saved.",
      },
    })
    .output(workOrderDetailResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { id, departmentIds, ...rest } = input;

      const current = await prisma.workOrderTicket.findUnique({
        where: { id },
        select: editableTicketSelect,
      });
      if (!current) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Ticket not found" });
      }
      // Checked here too, so an invalid window never reaches a platform.
      assertTimeRange(current, rest);
      await pushEditToPlatforms(id, current, rest);

      return prisma.$transaction(async (tx) => {
        // Two partial updates can each set one end of the range. Without the
        // lock, both validate against the same stale snapshot. Done can
        // cascade to the ancestors, so they are locked first, as other
        // writes lock a parent before its children.
        if (rest.status === TicketStatus.DONE) {
          await lockWithAncestors(tx, id);
        } else {
          await lockEntity(tx, "WORK_ORDER", id);
        }
        const before = await snapshotBeforeUpdate(tx, id);
        if (!before) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Ticket not found",
          });
        }

        assertTimeRange(before, rest);

        await applyObservation(tx, {
          entityType: "WORK_ORDER",
          entityId: id,
          kind: "PATCH",
          origin: requestOrigin(ctx.auth),
          fields: rest,
          sets:
            departmentIds === undefined
              ? undefined
              : {
                  names: ["departments"],
                  write: (raw) =>
                    raw.workOrderTicket.update({
                      where: { id },
                      data: {
                        departments: {
                          set: departmentIds.map((dId) => ({ id: dId })),
                        },
                      },
                      select: { id: true },
                    }),
                },
        });

        await recordUpdateActivities(tx, id, ctx.auth.user.id, before, input);
        if (rest.status === TicketStatus.DONE) {
          await cascadeDoneStatus(tx, id, ctx.auth.user.id);
        }

        // Re-fetch so the response includes the freshly-written activity rows.
        const updated = await tx.workOrderTicket.findUniqueOrThrow({
          where: { id },
          include: ticketDetailInclude,
        });
        return toTicketDetail(updated);
      });
    }),

  attachChild: protectedProcedure
    .input(z.object({ parentId: z.string(), childId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      if (input.parentId === input.childId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "A ticket cannot be its own sub-ticket",
        });
      }
      const child = await prisma.workOrderTicket.findUnique({
        where: { id: input.childId },
        select: { parentId: true, ticket: { select: { id: true } } },
      });
      if (!child) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Ticket not found",
        });
      }
      if (child.ticket) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Cannot attach a ticket that's linked to an asset",
        });
      }
      return prisma.$transaction(async (tx) => {
        await assertNoTicketCycle(tx, input.parentId, input.childId);
        // A child that had a parent leaves it, so both parents get a PATCH.
        await moveChild(tx, {
          childId: input.childId,
          from: child.parentId,
          to: input.parentId,
          origin: requestOrigin(ctx.auth),
        });
        const updated = await tx.workOrderTicket.findUniqueOrThrow({
          where: { id: input.childId },
        });
        await recordChildActivity(
          tx,
          input.parentId,
          ctx.auth.user.id,
          input.childId,
          "attached",
        );
        return updated;
      });
    }),

  detachChild: protectedProcedure
    .input(z.object({ ticketId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      return prisma.$transaction(async (tx) => {
        // Snapshot the parent id BEFORE we null it out, since the activity
        // belongs on the parent's timeline.
        const child = requireExistence(
          await tx.workOrderTicket.findUnique({
            where: { id: input.ticketId },
            select: { parentId: true, ticket: { select: { id: true } } },
          }),
          "Ticket",
        );
        if (child.ticket) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Cannot detach an asset-linked ticket here — detach the asset from the Linked Assets tab instead",
          });
        }
        await moveChild(tx, {
          childId: input.ticketId,
          from: child.parentId,
          to: null,
          origin: requestOrigin(ctx.auth),
        });
        const updated = await tx.workOrderTicket.findUniqueOrThrow({
          where: { id: input.ticketId },
        });
        if (child.parentId) {
          await recordChildActivity(
            tx,
            child.parentId,
            ctx.auth.user.id,
            input.ticketId,
            "detached",
          );
        }
        return updated;
      });
    }),

  listAttachableChildren: protectedProcedure
    .input(z.object({ parentId: z.string() }))
    .query(async ({ input }) => {
      const tickets = await prisma.workOrderTicket.findMany({
        where: {
          id: { not: input.parentId },
          ticket: null,
          isDraft: false,
        },
        select: {
          id: true,
          summary: true,
          status: true,
          parent: { select: { id: true, summary: true } },
        },
        orderBy: [
          { parentId: { sort: "asc", nulls: "first" } },
          { summary: "asc" },
        ],
        take: 100,
      });

      // No-parent tickets first (alphabetically by summary), then parented
      // ones (also alphabetically by summary).
      return tickets.sort((a, b) => {
        if (!a.parent && b.parent) return -1;
        if (a.parent && !b.parent) return 1;
        return a.summary.localeCompare(b.summary);
      });
    }),

  linkTicket: protectedProcedure
    .input(
      z.object({
        ticketId: z.string(),
        relatedTicketId: z.string(),
        reason: z.string().trim().max(2000).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (input.ticketId === input.relatedTicketId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "A ticket cannot be related to itself",
        });
      }
      return prisma
        .$transaction(async (tx) => {
          const tickets = await tx.workOrderTicket.findMany({
            where: { id: { in: [input.ticketId, input.relatedTicketId] } },
            select: { id: true, summary: true, isDraft: true },
          });
          const self = tickets.find((t) => t.id === input.ticketId);
          const other = tickets.find((t) => t.id === input.relatedTicketId);
          if (!self || !other) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Ticket not found",
            });
          }
          // A draft is not committed work, so it has nothing to relate yet.
          if (self.isDraft || other.isDraft) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Cannot link a draft work order",
            });
          }
          const reason = input.reason || null;
          const linkId = await linkTickets(tx, {
            ticketIds: [self.id, other.id],
            reason,
            origin: requestOrigin(ctx.auth),
          });
          await recordLinkActivity(
            tx,
            ctx.auth.user.id,
            "linked",
            self,
            other,
            reason,
          );
          return { linkId, ticketIds: [self.id, other.id] };
        })
        .catch((error) => {
          if (isUniqueViolation(error)) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "These tickets are already linked",
            });
          }
          throw error;
        });
    }),

  unlinkTicket: protectedProcedure
    .input(z.object({ linkId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      return prisma.$transaction(async (tx) => {
        const link = requireExistence(
          await tx.workOrderTicketLink.findUnique({
            where: { id: input.linkId },
            select: {
              reason: true,
              ticketA: { select: { id: true, summary: true } },
              ticketB: { select: { id: true, summary: true } },
            },
          }),
          "Link",
        );
        // Unlinking deletes the reason, so each ticket's PATCH keeps it.
        await unlinkTickets(tx, {
          link: {
            id: input.linkId,
            ticketAId: link.ticketA.id,
            ticketBId: link.ticketB.id,
            reason: link.reason,
          },
          origin: requestOrigin(ctx.auth),
        });
        await recordLinkActivity(
          tx,
          ctx.auth.user.id,
          "unlinked",
          link.ticketA,
          link.ticketB,
          link.reason,
        );
        return {
          linkId: input.linkId,
          ticketIds: [link.ticketA.id, link.ticketB.id],
        };
      });
    }),

  // Picker candidates. linkTicket also rejects drafts. Per-asset child tickets
  // are hidden here only to keep the list short.
  listLinkableTickets: protectedProcedure
    .input(z.object({ ticketId: z.string() }))
    .query(async ({ input }) =>
      prisma.workOrderTicket.findMany({
        where: {
          id: { not: input.ticketId },
          ticket: null,
          isDraft: false,
          linksAsA: { none: { ticketBId: input.ticketId } },
          linksAsB: { none: { ticketAId: input.ticketId } },
        },
        select: {
          id: true,
          summary: true,
          status: true,
          externalMapping: { select: { externalId: true } },
        },
        orderBy: [{ summary: "asc" }, { id: "asc" }],
        take: 100,
      }),
    ),

  attachAsset: protectedProcedure
    .input(z.object({ ticketId: z.string(), assetId: z.string() }))
    .meta({
      openapi: {
        method: "POST",
        path: "/work-orders/{ticketId}/assets/{assetId}",
        tags: ["Work Orders"],
        summary: "Attach an asset to a work-order ticket",
        description:
          "Link an existing asset to the given work-order ticket. Creates a dedicated child ticket for the asset. Returns the updated ticket detail. A draft work order returns 400.",
      },
    })
    .output(workOrderDetailResponseSchema)
    .mutation(async ({ input, ctx }) => {
      return prisma
        .$transaction(async (tx) => {
          // A draft gets its per-asset children when it is proposed, in the
          // same transaction, and approval promotes the children it finds.
          // An attach that raced an approval could add a draft child that
          // the approval never saw, which would stay hidden from its asset
          // with no CREATE. As with linkTicket, a draft isn't committed work,
          // so it takes no assets until it is approved. Locked first, so an
          // approval can't promote it between the check and the attach.
          await lockEntity(tx, "WORK_ORDER", input.ticketId);
          const parent = await tx.workOrderTicket.findUnique({
            where: { id: input.ticketId },
            select: { isDraft: true },
          });
          if (requireExistence(parent, "Ticket").isDraft) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Cannot attach an asset to a draft work order",
            });
          }
          const origin = requestOrigin(ctx.auth);
          await patchTicketSets(
            tx,
            { ticketIds: [input.ticketId], set: "assets", origin },
            () =>
              createAssetTicket(tx, {
                parentTicketId: input.ticketId,
                assetId: input.assetId,
                origin,
                actorId: ctx.auth.user.id,
              }),
          );
          // Re-fetch so activities and the just-attached asset are in the
          // response.
          const refetched = await tx.workOrderTicket.findUniqueOrThrow({
            where: { id: input.ticketId },
            include: ticketDetailInclude,
          });
          return toTicketDetail(refetched);
        })
        .catch((error) => {
          if (isUniqueViolation(error)) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Asset is already linked to this ticket",
            });
          }
          throw error;
        });
    }),

  detachAsset: protectedProcedure
    .input(z.object({ ticketId: z.string(), assetId: z.string() }))
    .meta({
      openapi: {
        method: "DELETE",
        path: "/work-orders/{ticketId}/assets/{assetId}",
        tags: ["Work Orders"],
        summary: "Detach an asset from a work-order ticket",
        description:
          "Unlink an asset from the given work-order ticket. The asset itself is not deleted. Returns the updated ticket detail.",
      },
    })
    .output(workOrderDetailResponseSchema)
    .mutation(async ({ input, ctx }) => {
      return prisma.$transaction(async (tx) => {
        const assetTicket = await tx.assetTicket.findUnique({
          where: {
            parentTicketId_assetId: {
              parentTicketId: input.ticketId,
              assetId: input.assetId,
            },
          },
          select: {
            ticketId: true,
            asset: { select: assetNameSelect },
          },
        });
        if (!assetTicket) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Asset is not linked to this ticket",
          });
        }
        await recordAssetActivity(
          tx,
          input.ticketId,
          ctx.auth.user.id,
          input.assetId,
          "detached",
          assetTicket.asset,
        );
        await deleteAssetTicket(tx, {
          parentTicketId: input.ticketId,
          ticketId: assetTicket.ticketId,
          origin: requestOrigin(ctx.auth),
        });
        const refetched = await tx.workOrderTicket.findUniqueOrThrow({
          where: { id: input.ticketId },
          include: ticketDetailInclude,
        });
        return toTicketDetail(refetched);
      });
    }),

  listAttachableAssets: protectedProcedure
    .input(
      z.object({
        ticketId: z
          .string()
          .optional()
          .describe("Omit for a ticket that does not exist yet."),
        search: z.string().optional(),
      }),
    )
    .query(async ({ input }) => {
      const insensitive = {
        contains: input.search,
        mode: "insensitive",
      } as const;
      const matchesSearch = input.search
        ? {
            OR: assetNameSearchTerms(insensitive),
          }
        : {};
      // With a ticket, leave out the assets it already has, so the picker does
      // not repeat the linked assets table. Without one, every asset is a
      // candidate.
      return prisma.asset.findMany({
        where: {
          ...(input.ticketId && {
            assetTickets: { none: { parentTicketId: input.ticketId } },
          }),
          ...matchesSearch,
        },
        select: {
          id: true,
          hostname: true,
          ip: true,
          serialNumber: true,
          manufacturer: { select: { canonicalDisplayName: true } },
          product: {
            select: {
              canonicalDisplayName: true,
              ...deviceTypeLabelSelect,
            },
          },
        },
        orderBy: [{ hostname: "asc" }, { ip: "asc" }],
        take: 100,
      });
    }),

  // Stamp a ticket as seen by the current user (clears its unread-comments
  // indicator). Upserts on (userId, ticketId) so re-fires are cheap.
  markSeen: protectedProcedure
    .input(z.object({ ticketId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const now = new Date();
      await prisma.ticketSeen.upsert({
        where: {
          userId_ticketId: {
            userId: ctx.auth.user.id,
            ticketId: input.ticketId,
          },
        },
        create: {
          userId: ctx.auth.user.id,
          ticketId: input.ticketId,
          seenAt: now,
        },
        update: { seenAt: now },
      });
      return { ticketId: input.ticketId };
    }),

  addComment: protectedProcedure
    .input(
      z.object({
        ticketId: z.string(),
        body: z.string().trim().min(1).max(10_000),
      }),
    )
    .meta({
      openapi: {
        method: "POST",
        path: "/work-orders/{ticketId}/comments",
        tags: ["Work Orders"],
        summary: "Add a comment to a work-order ticket",
        description:
          "Post a comment authored by the authenticated user. Bumps the ticket's lastCommentAt in the same transaction.",
      },
    })
    .output(ticketCommentResponseSchema)
    .mutation(async ({ input, ctx }) => {
      return prisma.$transaction(async (tx) => {
        const comment = await tx.ticketComment.create({
          data: {
            ticketId: input.ticketId,
            authorId: ctx.auth.user.id,
            body: input.body,
          },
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
        });
        await updateIgnoredFields(
          tx,
          "WORK_ORDER",
          { id: input.ticketId },
          { lastCommentAt: comment.createdAt },
        );
        await tx.ticketSeen.upsert({
          where: {
            userId_ticketId: {
              userId: ctx.auth.user.id,
              ticketId: input.ticketId,
            },
          },
          create: {
            userId: ctx.auth.user.id,
            ticketId: input.ticketId,
            seenAt: comment.createdAt,
          },
          update: { seenAt: comment.createdAt },
        });
        return comment;
      });
    }),

  // The signed-in user's department's scheduled device tickets, for the
  // clinician calendar at /tracking/interruptions.
  getInterruptionCalendar: protectedProcedure
    .input(
      z
        .object({ from: z.date(), to: z.date() })
        // A month view spans at most six weeks; stops an unbounded scan.
        .refine(
          ({ from, to }) =>
            to >= from && to.getTime() - from.getTime() <= 43 * 86_400_000,
          "Invalid date range",
        ),
    )
    .query(({ input, ctx }) =>
      getInterruptionCalendar(ctx.auth.user.id, input),
    ),

  getInterruptionList: protectedProcedure.query(({ ctx }) =>
    getInterruptionList(ctx.auth.user.id),
  ),

  getInterruptionDetail: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(({ input, ctx }) =>
      getInterruptionDetail(ctx.auth.user.id, input.id),
    ),

  requestReschedule: protectedProcedure
    .input(
      z.object({
        ticketId: z.string(),
        proposedAt: z.coerce.date(),
        reason: z.string().trim().max(1000).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { ticketId, proposedAt, reason } = input;
      const userId = ctx.auth.user.id;
      await assertCanOpen(userId, ticketId);
      if (proposedAt <= new Date()) {
        throw badRequest("Pick a time in the future");
      }
      return prisma.$transaction(async (tx) => {
        const ticket = await tx.workOrderTicket.findUniqueOrThrow({
          where: { id: ticketId },
          select: { scheduledAt: true },
        });
        if (proposedAt.getTime() === ticket.scheduledAt?.getTime()) {
          throw badRequest("That is already the scheduled time");
        }
        const pending = await tx.rescheduleRequest.count({
          where: { ticketId, status: RescheduleStatus.PENDING },
        });
        if (pending > 0) {
          throw badRequest("A request is already waiting for a decision");
        }
        const request = await tx.rescheduleRequest.create({
          data: {
            ticketId,
            requestedById: userId,
            fromScheduledAt: ticket.scheduledAt,
            proposedAt,
            reason: reason || null,
          },
        });
        await tx.ticketActivity.create({
          data: {
            ticketId,
            userId,
            type: "RESCHEDULE_REQUESTED",
            data: {
              requestId: request.id,
              from: ticket.scheduledAt,
              to: proposedAt,
              reason: request.reason,
            },
          },
        });
      });
    }),

  decideReschedule: protectedProcedure
    .input(
      z.object({
        requestId: z.string(),
        decision: z.enum(["approve", "decline", "cancel"]),
        reason: z.string().trim().max(1000).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.auth.user.id;
      const request = await prisma.rescheduleRequest.findUnique({
        where: { id: input.requestId },
        include: { requestedBy: { select: { id: true, name: true } } },
      });
      if (!request) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Request not found",
        });
      }
      await assertCanOpen(userId, request.ticketId);
      // The requester can only cancel; anyone else approves or declines.
      const cancel = input.decision === "cancel";
      if ((request.requestedById === userId) !== cancel) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: cancel
            ? "Only the requester can cancel a request"
            : "You cannot decide your own request",
        });
      }
      const approve = input.decision === "approve";
      const reason = approve ? null : input.reason || null;
      const status = RESCHEDULE_STATUS[input.decision];
      return prisma.$transaction(async (tx) => {
        const { count } = await tx.rescheduleRequest.updateMany({
          where: { id: request.id, status: RescheduleStatus.PENDING },
          data: {
            status,
            decidedById: userId,
            decidedAt: new Date(),
          },
        });
        if (count !== 1) {
          throw badRequest("This request was already decided");
        }
        if (approve) {
          await applyReschedule(tx, {
            ticketId: request.ticketId,
            scheduledAt: request.proposedAt,
            origin: requestOrigin(ctx.auth),
            actorUserId: userId,
          });
        }
        await tx.ticketActivity.create({
          data: {
            ticketId: request.ticketId,
            userId,
            type: `RESCHEDULE_${status}`,
            data: {
              requestId: request.id,
              from: request.fromScheduledAt,
              to: request.proposedAt,
              requestedBy: request.requestedBy,
              reason,
            },
          },
        });
      });
    }),

  // ─── Work orders proposed by an agent ──────────────────────────────────────

  /**
   * How far has this proposal got? Chat history rehydrates stored tool parts on
   * reload, so without this the card would offer a live Approve button for an
   * order that has already been filed.
   */
  getWorkOrderDraft: protectedProcedure
    .input(z.object({ ticketId: z.string() }))
    .query(async ({ input }) => {
      const ticket = await prisma.workOrderTicket.findUnique({
        where: { id: input.ticketId },
        select: {
          id: true,
          isDraft: true,
          submissionState: true,
          submissionError: true,
          externalMapping: { select: { externalId: true } },
          children: {
            select: { externalMapping: { select: { externalId: true } } },
          },
        },
      });
      if (!ticket) return null;

      return {
        isDraft: ticket.isDraft,
        submissionState: ticket.submissionState,
        submissionError: ticket.submissionError,
        // The mapping lives on the per-asset child, because one platform record
        // exists per asset. The parent carries one only for platforms that file
        // per ticket.
        externalIds: [ticket, ...ticket.children].flatMap((t) =>
          t.externalMapping ? [t.externalMapping.externalId] : [],
        ),
      };
    }),

  /**
   * Approve a proposed work order: promote it out of draft so VIPER tracks it,
   * then, when a platform manages its assets, hand it to the submitter.
   *
   * The filing itself runs as a job. A work order can cover dozens of assets and
   * signing in to a vendor is slow, so doing it here would risk a timeout with
   * orders already dispatched and nothing recorded.
   */
  approveWorkOrder: protectedProcedure
    .input(z.object({ ticketId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const found = await prisma.workOrderTicket.findUnique({
        where: { id: input.ticketId },
        select: {
          id: true,
          isDraft: true,
          mitigationPlanId: true,
          targetIntegrationId: true,
          platformPayload: true,
          submissionState: true,
        },
      });
      const ticket = requireExistence(found, "Work order");

      // A mitigation-plan ticket is drafted and promoted by the plan's own
      // accept flow. Approving one here would publish it without the plan.
      if (ticket.mitigationPlanId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "This work order belongs to a mitigation plan. Accept the plan instead.",
        });
      }

      // Checked before anything is promoted: a rejected payload must leave the
      // proposal exactly as it was, so the card can still offer Approve. It is
      // re-checked here rather than trusted from drafting time, because a stored
      // payload can outlive the rules that accepted it and the client is
      // untrusted.
      if (ticket.targetIntegrationId) {
        const checked = await validatePlatformPayload(
          ticket.targetIntegrationId,
          ticket.platformPayload,
        );
        if (!checked.ok) {
          throw new TRPCError({ code: "BAD_REQUEST", message: checked.reason });
        }
      }

      // Promote once the payload is known to be fileable. A filing that fails
      // after this still leaves a tracked work order, so the user's decision is
      // never lost. The per-asset children carry the parent's draft state, so
      // they are promoted with it.
      if (ticket.isDraft) {
        const origin = {
          source: "AUTOMATION",
          actorUserId: ctx.auth.user.id,
        } as const;
        await prisma.$transaction(
          async (tx) => {
            const drafts = await tx.workOrderTicket.findMany({
              where: { parentId: ticket.id, isDraft: true },
              select: { id: true },
            });
            await promoteDraft(tx, { ticketId: ticket.id, origin });
            for (const child of drafts) {
              await promoteDraft(tx, { ticketId: child.id, origin });
            }
          },
          { timeout: CREATE_TRANSACTION_TIMEOUT_MS },
        );
        // TODO VW-605 (PR 12): the CREATE that promoteDraft wrote replaces this.
        try {
          await recordCreationActivity(prisma, ticket.id);
        } catch (error) {
          console.error("recordCreationActivity (approve) failed", error);
        }
      }

      if (!ticket.targetIntegrationId) {
        // Nothing manages these assets, so VIPER tracks it and that is all.
        return { ticketId: ticket.id, submissionState: ticket.submissionState };
      }

      const { submissionState, error } = await dispatchSubmission(
        ticket.id,
        ctx.auth.user.id,
      );
      // One approver is waiting on this answer, so a failure to queue is theirs
      // to see. The accepted-plan path swallows the same failure, because there
      // one bad ticket must not fail the whole plan.
      if (error) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `Could not start filing the work order: ${error}`,
        });
      }

      return { ticketId: ticket.id, submissionState };
    }),

  processIntegrationCreate: baseProcedure
    .input(integrationWorkOrderInputSchema)
    .meta({
      openapi: {
        method: "POST",
        path: "/workOrders/integrationUpload/{token}",
        tags: ["Work Orders"],
        summary: "Synchronize Work Orders with integration",
        description:
          "Synchronize Work Order tickets on VIPER from a partnered platform",
      },
    })
    .output(integrationResponseSchema)
    .mutation(async ({ input }) => {
      const observedAt = new Date();
      const integrationId = await processIntegrationToken(
        input.token,
        ResourceType.WorkOrder,
      );

      return processIntegrationSync(
        {
          entityType: "WORK_ORDER",
          transformInputItem: async (item: (typeof input)["items"][number]) => {
            const {
              externalId: _externalId,
              upstreamApi: _upstreamApi,
              webUrl: _webUrl,
              scheduledAt,
              ...stated
            } = item;
            const fields = {
              ...stated,
              // A missing start keeps the one that the ticket has, and null
              // clears it.
              scheduledAt:
                scheduledAt == null ? scheduledAt : new Date(scheduledAt),
            };
            return {
              create: { fields },
              update: { fields },
              raw: item,
              // No natural business key for a work order — always create a new
              // ticket when there's no existing external mapping.
              uniqueFieldConditions: [],
            };
          },
        },
        input,
        { integrationId, observedAt },
        ResourceType.WorkOrder,
      );
    }),
});
