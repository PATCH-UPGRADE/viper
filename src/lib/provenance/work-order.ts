import "server-only";
import { assetNameSelect, getAssetDisplayName } from "@/features/assets/utils";
import type { Prisma } from "@/generated/prisma";
import type { TransactionClient } from "@/lib/db";
import { asRaw } from "@/lib/db-raw";
import type {
  EntityDefinition,
  FieldMap,
  FieldWithMark,
  ModelScalars,
  ProvenanceTransaction,
} from "./types";

const fields = {
  summary: "tracked",
  body: "tracked",
  status: "tracked",
  category: "tracked",
  priority: "tracked",
  assigneeId: "tracked",
  scheduledAt: "tracked",
  scheduledEndTime: "tracked",

  // Unsure if these fields are sticking around in their current form, so not
  // having them be tracked. Plus nobody writes them.
  sourceLabel: "ignored",
  suggestedAssignee: "ignored",
  priorityReasonWhy: "ignored",

  // The CREATE observation says who made it.
  creatorId: "ignored",
  // A draft has no history until it is promoted, see `isDraft` below.
  isDraft: "ignored",

  // Internal state of the submission job.
  targetIntegrationId: "ignored",
  platformPayload: "ignored",
  submissionState: "ignored",
  submissionError: "ignored",
  submittedAt: "ignored",

  // Set when VIPER creates the ticket.
  mitigationPlanId: "ignored",
  notificationId: "ignored",
  chatToolCallId: "ignored",

  // Set by the database, or computed.
  id: "ignored",
  createdAt: "ignored",
  updatedAt: "ignored",
  lastCommentAt: "ignored",

  // Sets, with one FieldChange per member. See `sets` below.
  departments: "tracked",
  assets: "tracked",
  children: "tracked",
  linksAsA: "tracked",
  linksAsB: "tracked",

  // Tracked on the parent, as one of its children or assets.
  parentId: "ignored",
  parent: "ignored",
  ticket: "ignored",

  // Tracked through their foreign key, or not at all.
  assignee: "ignored",
  creator: "ignored",
  mitigationPlan: "ignored",
  notification: "ignored",
  targetIntegration: "ignored",

  issues: "ignored",
  vulnerabilities: "ignored",
  remediations: "ignored",
  deviceGroups: "ignored",

  // Rows of other models that point at the ticket.
  sourceLinks: "ignored",
  comments: "ignored",
  seenBy: "ignored",
  activities: "ignored",
  externalMapping: "ignored",
  rescheduleRequests: "ignored",
} as const satisfies FieldMap<"WorkOrderTicket">;

type TrackedColumn = Extract<
  FieldWithMark<typeof fields, "tracked">,
  keyof ModelScalars<"WorkOrderTicket">
>;

const groups = {
  schedule: ["scheduledAt", "scheduledEndTime"],
} as const satisfies Record<string, readonly TrackedColumn[]>;

const ticketSummaries = async (
  tx: ProvenanceTransaction,
  ids: readonly string[],
) =>
  new Map(
    (
      await tx.workOrderTicket.findMany({
        where: { id: { in: [...ids] } },
        select: { id: true, summary: true },
      })
    ).map((ticket) => [ticket.id, ticket.summary]),
  );

const sets = {
  departments: {
    relations: ["departments"],
    read: async (tx, id) =>
      (
        await tx.department.findMany({
          where: { tickets: { some: { id } } },
          select: { id: true },
        })
      ).map((department) => department.id),
    labels: async (tx, ids) =>
      new Map(
        (
          await tx.department.findMany({
            where: { id: { in: [...ids] } },
            select: { id: true, name: true },
          })
        ).map((department) => [department.id, department.name]),
      ),
  },
  // Members are assets. Attaching one creates a sub-ticket, which is a member
  // here and not in `children`.
  assets: {
    relations: ["assets"],
    read: async (tx, id) =>
      (
        await tx.assetTicket.findMany({
          where: { parentTicketId: id },
          select: { assetId: true },
        })
      ).map((assetTicket) => assetTicket.assetId),
    labels: async (tx, ids) =>
      new Map(
        (
          await tx.asset.findMany({
            where: { id: { in: [...ids] } },
            select: assetNameSelect,
          })
        ).map((asset) => [asset.id, getAssetDisplayName(asset)]),
      ),
  },
  children: {
    relations: ["children"],
    read: async (tx, id) =>
      (
        await tx.workOrderTicket.findMany({
          where: { parentId: id, ticket: { is: null } },
          select: { id: true },
        })
      ).map((child) => child.id),
    labels: ticketSummaries,
  },
  // A link is a row with the ticket on either side. Members are the tickets on
  // the other side.
  links: {
    relations: ["linksAsA", "linksAsB"],
    read: async (tx, id) =>
      (
        await tx.workOrderTicketLink.findMany({
          where: { OR: [{ ticketAId: id }, { ticketBId: id }] },
          select: { ticketAId: true, ticketBId: true },
        })
      ).map((link) =>
        link.ticketAId === id ? link.ticketBId : link.ticketAId,
      ),
    labels: ticketSummaries,
  },
} as const satisfies EntityDefinition<"WorkOrderTicket">["sets"];

export const workOrderEntity = {
  model: "WorkOrderTicket",
  fields,
  sets,
  isDraft: (row) => row.isDraft === true,
  groups,
  jsonFields: ["platformPayload"],
  emptyIsNull: ["body"],
  labels: {
    assigneeId: async (tx, id) =>
      (await tx.user.findUnique({ where: { id }, select: { name: true } }))
        ?.name,
  },
  // A source can state only a start, which must not move past the end.
  cleared: ({ scheduledEndTime: end }, applied) => {
    const start = applied.scheduledAt;
    if (start === undefined || "scheduledEndTime" in applied || !end) return [];
    const isValid =
      start !== null && new Date(end as string) > new Date(start as string);
    return isValid ? [] : ["scheduledEndTime"];
  },
  // Not FOR UPDATE: that also blocks inserting rows that point at the ticket,
  // so two transactions that each add a mapping first would deadlock.
  lock: (tx, id) =>
    tx.$queryRaw`SELECT 1 FROM work_order_ticket WHERE id = ${id} FOR NO KEY UPDATE`,
  // The lock that DELETE takes. Upgrading to it later would deadlock with a
  // transaction that adds a mapping and then locks the ticket.
  lockForDelete: (tx, id) =>
    tx.$queryRaw`SELECT 1 FROM work_order_ticket WHERE id = ${id} FOR UPDATE`,
  read: (tx, id) =>
    tx.workOrderTicket.findUnique({
      where: { id },
      omit: { platformPayload: true },
    }),
  update: (tx, id, data) =>
    asRaw(tx).workOrderTicket.update({
      where: { id },
      data: data as Prisma.WorkOrderTicketUncheckedUpdateInput,
      select: { id: true },
    }),
  updateMany: (client, where, data) =>
    asRaw(client as TransactionClient).workOrderTicket.updateMany({
      where: where as Prisma.WorkOrderTicketWhereInput,
      data: data as Prisma.WorkOrderTicketUncheckedUpdateManyInput,
    }),
} as const satisfies EntityDefinition<"WorkOrderTicket">;

/**
 * The fields of a work order that a source states. A missing key means it said
 * nothing about that field, and null says the field is empty.
 */
export type WorkOrderInput = Partial<
  Pick<
    ModelScalars<"WorkOrderTicket">,
    TrackedColumn | "sourceLabel" | "suggestedAssignee"
  >
>;

/** The members of each set that a new ticket states, by id. */
export type WorkOrderSets = { [S in keyof typeof sets]?: string[] };
