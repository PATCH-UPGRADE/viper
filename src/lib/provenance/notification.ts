import "server-only";
import type { Prisma } from "@/generated/prisma";
import type { TransactionClient } from "@/lib/db";
import { asRaw } from "@/lib/db-raw";
import type {
  EntityDefinition,
  FieldMap,
  FieldWithMark,
  ModelScalars,
} from "./types";

const fields = {
  type: "tracked",
  title: "tracked",
  summary: "tracked",
  priority: "tracked",

  // Why the priority is what it is. Triage's PATCH of `priority` stores it as
  // the FieldChange's reason. A CREATE has none, because a reason covers
  // every field of a write.
  priorityReasonWhy: "ignored",
  // LLM output that triage rewrites as a whole.
  hospitalImpact: "ignored",
  // Nothing writes it.
  details: "ignored",

  // Set by the database, or computed.
  id: "ignored",
  createdAt: "ignored",
  updatedAt: "ignored",

  // The observation's sourceRecordId says which record created it.
  sourceLinks: "ignored",

  // Rows of other models that point at the notification.
  reads: "ignored",
  matchFeedback: "ignored",
  mitigationPlans: "ignored",
  workOrderTickets: "ignored",
  questions: "ignored",
} as const satisfies FieldMap<"Notification">;

type TrackedColumn = FieldWithMark<typeof fields, "tracked">;

export const notificationEntity = {
  model: "Notification",
  fields,
  sets: {},
  groups: {},
  jsonFields: ["details", "hospitalImpact"],
  emptyIsNull: ["title", "summary"],
  labels: {},
  // Not FOR UPDATE: that also blocks inserting rows that point at the
  // notification, like its source links.
  lock: (tx, id) =>
    tx.$queryRaw`SELECT 1 FROM notification WHERE id = ${id} FOR NO KEY UPDATE`,
  lockForDelete: (tx, id) =>
    tx.$queryRaw`SELECT 1 FROM notification WHERE id = ${id} FOR UPDATE`,
  read: (tx, id) =>
    tx.notification.findUnique({
      where: { id },
      omit: { details: true, hospitalImpact: true },
    }),
  update: (tx, id, data) =>
    asRaw(tx).notification.update({
      where: { id },
      data: data as Prisma.NotificationUncheckedUpdateInput,
      select: { id: true },
    }),
  updateMany: (client, where, data) =>
    asRaw(client as TransactionClient).notification.updateMany({
      where: where as Prisma.NotificationWhereInput,
      data: data as Prisma.NotificationUncheckedUpdateManyInput,
    }),
} as const satisfies EntityDefinition<"Notification">;

/**
 * The fields of a notification that a source states. A missing key means it
 * said nothing about that field, and null says the field is empty.
 */
export type NotificationInput = Partial<
  Pick<ModelScalars<"Notification">, TrackedColumn | "priorityReasonWhy">
> & { hospitalImpact?: Prisma.InputJsonValue };
