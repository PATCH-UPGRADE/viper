import "server-only";
import { TRPCError } from "@trpc/server";
import { loadIntegrationContext } from "@/features/integrations/core/context";
import { registry } from "@/features/integrations/core/registry";
import { openSession } from "@/features/integrations/core/session";
import {
  inheritedApplyAs,
  pulledWorkOrderFields,
} from "@/features/integrations/core/sync/work-order-sources";
import type {
  EditableWorkOrderField,
  PulledWorkOrder,
  WorkOrderPatch,
} from "@/features/integrations/core/types";
import type {
  PlatformEnum,
  Priority,
  Prisma,
  TicketCategory,
} from "@/generated/prisma";
import prisma, { type TransactionClient } from "@/lib/db";
import type { IntegrationOrigin } from "@/lib/provenance/types";
import { applyObservation } from "@/lib/provenance/write";
import { type LockedField, lockedFieldMessage } from "../locked-fields";

// Edits to a work order that a platform also holds.
//
// Nothing here knows a platform. The ticket's mapping names the integration,
// and its work order module says what it accepts (`update`, `pushedFields`)
// and what it owns (`lockedFields`).

/** The fields that a ticket's platform owns, so a VIPER user cannot edit them. */
export const lockedFieldsFor = (
  mapping: { integration: { name: string; platform: PlatformEnum } } | null,
): LockedField[] =>
  mapping
    ? (
        registry[mapping.integration.platform]?.workOrders?.lockedFields ?? []
      ).map((field) => ({ field, managedBy: mapping.integration.name }))
    : [];

/** The ticket columns that `patchFor` compares. */
export const editableTicketSelect = {
  summary: true,
  body: true,
  status: true,
  category: true,
  priority: true,
  scheduledAt: true,
  scheduledEndTime: true,
} as const satisfies Prisma.WorkOrderTicketSelect;

type TicketFields = Prisma.WorkOrderTicketGetPayload<{
  select: typeof editableTicketSelect;
}>;

// A stored category or priority can be null, on an asset sub-ticket. An edit
// always states one.
type TicketEdit = Partial<
  Omit<TicketFields, "category" | "priority"> & {
    category: TicketCategory;
    priority: Priority;
  }
>;

const sameTime = (a: Date | null, b: Date | null) =>
  (a?.getTime() ?? null) === (b?.getTime() ?? null);

/**
 * The editable fields that this edit changes. A caller can send a field with
 * its current value, and an unchanged field must not reach a platform.
 */
export function patchFor(
  current: TicketFields,
  edit: TicketEdit,
): WorkOrderPatch {
  const patch: WorkOrderPatch = {};
  if (edit.summary !== undefined && edit.summary !== current.summary) {
    patch.summary = edit.summary;
  }
  if (edit.body !== undefined && (edit.body ?? "") !== (current.body ?? "")) {
    patch.description = edit.body ?? "";
  }
  if (edit.status !== undefined && edit.status !== current.status) {
    patch.status = edit.status;
  }
  if (edit.category !== undefined && edit.category !== current.category) {
    patch.category = edit.category;
  }
  if (edit.priority !== undefined && edit.priority !== current.priority) {
    patch.priority = edit.priority;
  }
  if (
    edit.scheduledAt !== undefined &&
    !sameTime(edit.scheduledAt, current.scheduledAt)
  ) {
    patch.scheduledAt = edit.scheduledAt?.toISOString() ?? null;
  }
  if (
    edit.scheduledEndTime !== undefined &&
    !sameTime(edit.scheduledEndTime, current.scheduledEndTime)
  ) {
    patch.scheduledEndTime = edit.scheduledEndTime?.toISOString() ?? null;
  }
  return patch;
}

const pick = (
  patch: WorkOrderPatch,
  fields: readonly EditableWorkOrderField[],
): WorkOrderPatch =>
  Object.fromEntries(
    Object.entries(patch).filter(([field]) =>
      fields.includes(field as EditableWorkOrderField),
    ),
  );

/**
 * Refuse an edit to a field the ticket's platform owns, then send the rest of
 * the edit to that platform.
 *
 * Call it before the edit is saved. If the platform refuses, nothing is saved,
 * so VIPER never shows a value the platform does not have. If the save fails
 * after the push, the next pull brings the platform's value back. The call is
 * outside the database transaction, so the HTTP request never holds the row
 * lock.
 *
 * Returns what the platform said after it took the edit, for
 * `recordPushedEdit`, or null if nothing was pushed.
 *
 * A disabled integration keeps its locks, and VIPER refuses an edit to a field
 * that it pushes. A pull reads only records that changed on the platform, so a
 * value saved in VIPER only stays different from the platform.
 */
export async function pushEditToPlatforms(
  ticketId: string,
  current: TicketFields,
  edit: TicketEdit,
): Promise<PushedEdit | null> {
  const patch = patchFor(current, edit);
  if (Object.keys(patch).length === 0) return null;

  const mapping = await prisma.externalWorkOrderMapping.findUnique({
    where: { itemId: ticketId },
    select: {
      externalId: true,
      integration: {
        select: { id: true, name: true, platform: true, enabled: true },
      },
    },
  });
  if (!mapping) return null;

  const lock = lockedFieldsFor(mapping).find((l) => l.field in patch);
  if (lock) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: lockedFieldMessage(lock.field, lock.managedBy),
    });
  }

  const { externalId, integration } = mapping;
  const module = registry[integration.platform]?.workOrders;
  if (!module?.update) return null;
  const pushed = pick(patch, module.pushedFields ?? []);
  if (Object.keys(pushed).length === 0) return null;

  if (!integration.enabled) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${integration.name} is disabled, so VIPER cannot send this change. Enable the integration, or make the change in ${integration.name}.`,
    });
  }

  let response: { raw: unknown; config: unknown };
  try {
    const {
      module: connector,
      config,
      creds,
    } = await loadIntegrationContext(integration.id);
    const session = openSession(connector, {
      integrationId: integration.id,
      config,
      creds,
    });
    const { raw } = await module.update(session, externalId, pushed, config);
    response = { raw, config };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: `${integration.name} did not accept the change, so VIPER saved nothing: ${reason}`,
      cause: error,
    });
  }

  // The time of the response, and not of the edit.
  const observedAt = new Date();
  const item = module.toCanonical?.(response.raw, response.config);
  if (!item) return null;
  return {
    origin: {
      source: "INTEGRATION",
      integrationId: integration.id,
      integrationName: integration.name,
      observedAt,
    },
    item,
    fields: Object.keys(pushed) as EditableWorkOrderField[],
  };
}

/** What a platform said after it took an edit. */
export interface PushedEdit {
  origin: IntegrationOrigin;
  item: PulledWorkOrder;
  /** The fields that the edit sent to the platform. */
  fields: EditableWorkOrderField[];
}

/**
 * Records what the platform said after it took an edit, as its SNAPSHOT. A
 * pull is compared to the platform's newest SNAPSHOT, so without it the next
 * pull would state the pushed values as the platform's own change.
 *
 * Call it after the person's PATCH, in the same transaction. The PATCH has
 * already applied the edited values, so only what else the platform changed
 * gets a FieldChange, credited to the platform.
 *
 * A SNAPSHOT applies only what changed since the platform's last one. A
 * platform can answer with a value it had before, for a field that it didn't
 * take or changed back, and the SNAPSHOT wouldn't apply it. So the platform's
 * value of each field the edit sent is also applied with a PATCH, which is
 * compared to the ticket, and writes nothing when the platform took the edit.
 */
export async function recordPushedEdit(
  tx: TransactionClient,
  ticketId: string,
  { origin, item, fields }: PushedEdit,
): Promise<void> {
  const stated = pulledWorkOrderFields(item);
  // The same rule as a pull, or the next pull finds an override and keeps it.
  // The caller must lock the ancestors before the ticket: this locks the parent.
  const applyAs = await inheritedApplyAs(tx, { id: ticketId }, stated);
  await applyObservation(tx, {
    entityType: "WORK_ORDER",
    entityId: ticketId,
    kind: "SNAPSHOT",
    origin,
    fields: stated,
    applyAs,
    raw: item.raw,
  });

  const kept = Object.fromEntries(
    fields.flatMap((field) => {
      const name = field === "description" ? "body" : field;
      const value = stated[name as keyof typeof stated];
      return value === undefined ? [] : [[name, value]];
    }),
  ) as Partial<typeof stated>;
  await applyObservation(tx, {
    entityType: "WORK_ORDER",
    entityId: ticketId,
    kind: "PATCH",
    origin,
    fields: kept,
  });
}
