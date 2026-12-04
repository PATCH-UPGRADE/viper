import "server-only";
import { type ObservationKind, Prisma } from "@/generated/prisma";
import type { RawTransactionClient } from "@/lib/db";
import { asRaw } from "@/lib/db-raw";
import { requireExistence } from "@/trpc/middleware";
import {
  type ApplyUnit,
  type CreateInputs,
  ENTITIES,
  type EntityInputs,
  type TrackedEntityType,
} from "./entities";
import type {
  IntegrationOrigin,
  ObservationOrigin,
  ProvenanceTransaction,
} from "./types";
import {
  type AnyEntityDefinition,
  changedFields,
  fromStored,
  isSet,
  pick,
  readSets,
  rowValues,
  setDelta,
  splitInput,
  storedForm,
  trackedColumns,
  type Values,
} from "./values";

/**
 * The only way to create, update or delete a tracked entity. Each function
 * writes the golden record and its history in the caller's transaction.
 *
 * A draft that was never promoted has no history: these functions write it
 * without any rows, until `promoteDraft` writes its CREATE.
 */

interface WriteParams {
  entityType: TrackedEntityType;
  entityId: string;
  origin: ObservationOrigin;
  sourceRecordId?: string;
  raw?: Prisma.InputJsonValue;
  reason?: string;
}

export type ApplyObservationParams<E extends TrackedEntityType> = {
  entityType: E;
  entityId: string;
  /** Everything the source said, even what this write path may not apply. */
  fields: EntityInputs[E];
  /** The fields and field groups that may be applied. Defaults to all. */
  apply?: readonly ApplyUnit<E>[];
  /**
   * The value to write for an applied field, where it isn't the stated one: a
   * location whose stated parts are merged into the one the asset has.
   */
  applyAs?: EntityInputs[E];
  /** The document this came from, when a SourceRecord holds it. */
  sourceRecordId?: string;
  /** The exact payload. Only for a work order from an integration. */
  raw?: Prisma.InputJsonValue;
  /** Why the fields changed. Stored on each FieldChange. */
  reason?: string;
} & (
  | { kind: "SNAPSHOT"; origin: IntegrationOrigin }
  | { kind: "PATCH"; origin: ObservationOrigin }
);

/**
 * Records what a source said about an entity, and applies what changed.
 *
 * A SNAPSHOT is compared to what the same integration said last, so a stale
 * source that repeats itself doesn't overwrite a newer value. A PATCH is
 * compared to the golden record.
 */
export async function applyObservation<E extends TrackedEntityType>(
  tx: ProvenanceTransaction,
  params: ApplyObservationParams<E>,
): Promise<void> {
  const write = startWrite(tx, params);
  const { def } = write;
  const { stated, ignored } = splitInput(def, { ...params.fields });
  // TODO VW-605 (PR 10): attach, detach and link change a set with a PATCH.
  const set = Object.keys(stated).find((field) => isSet(def, field));
  if (set) throw new Error(`"${set}" can't be applied yet`);

  await def.lock(tx, write.entityId);
  const row = await readRow(write);
  const golden = rowValues(def, row);
  // An untracked draft is compared to its golden record, like a PATCH.
  const isTracked = !(await isUntrackedDraft(write, row));
  const isSnapshot = params.kind === "SNAPSHOT" && isTracked;

  const previous = isSnapshot ? await lastStated(write, params.origin) : golden;
  const changed = changedFields(previous ?? {}, stated);

  const isDuplicate = isSnapshot
    ? previous !== null &&
      changed.length === 0 &&
      Object.keys(previous).length === Object.keys(stated).length
    : changed.length === 0;
  if (isDuplicate) {
    await updateGolden(write, ignored);
    return;
  }

  const applyAs = splitInput(def, { ...params.applyAs }).stated;
  const applied = pick(
    { ...stated, ...applyAs },
    fieldsToApply(def, stated, changed, params.apply),
  );
  for (const field of def.cleared?.(golden, applied) ?? []) {
    applied[field as string] = null;
  }
  const delta = pick(applied, changedFields(golden, applied));
  if (!isTracked) {
    await updateGolden(write, { ...delta, ...ignored });
    return;
  }

  const observationId = await insertObservation(
    write,
    params.kind,
    params.kind === "SNAPSHOT" ? stated : pick(stated, changed),
  );
  await updateGolden(write, { ...delta, ...ignored });
  await insertFieldChanges(write, observationId, golden, delta);
}

/**
 * Creates an entity and its CREATE observation. `create` writes the row, and
 * `fields` is what the source stated about it: each field it set to a value
 * gets a FieldChange, and each member of a set gets its own. Ignored fields in
 * `fields` are left out of the history, so `create` has to write them too, and
 * so does a set's members. A new draft gets no rows.
 */
export async function createWithObservation<
  E extends TrackedEntityType,
  Row extends { id: string },
>(
  tx: ProvenanceTransaction,
  params: {
    entityType: E;
    fields: CreateInputs[E];
    origin: ObservationOrigin;
    sourceRecordId?: string;
    raw?: Prisma.InputJsonValue;
    reason?: string;
  },
  create: (raw: RawTransactionClient) => Promise<Row>,
): Promise<Row> {
  const row = await create(asRaw(tx));

  const write = startWrite(tx, { ...params, entityId: row.id });
  const { def } = write;
  const { stated } = splitInput(def, { ...params.fields });
  const created = await readRow(write);
  if (def.isDraft?.(created)) return row;

  const sets = Object.keys(stated).filter((field) => isSet(def, field));
  const golden = {
    ...rowValues(def, created),
    ...(await readSets(def, tx, row.id, sets)),
  };
  const set = Object.keys(stated).filter((field) => golden[field] !== null);

  const observationId = await insertObservation(write, "CREATE", stated);
  await insertFieldChanges(write, observationId, {}, pick(golden, set));
  return row;
}

/**
 * Promotes a draft work order. Its CREATE is written from the draft's values,
 * so its column defaults and sets count as stated. A ticket that already has a
 * CREATE, because it was promoted before and put back in draft, only leaves
 * draft: there is one CREATE per entity.
 */
export async function promoteDraft(
  tx: ProvenanceTransaction,
  params: { ticketId: string; origin: ObservationOrigin },
): Promise<void> {
  const { ticketId: entityId, origin } = params;
  const write = startWrite(tx, { entityType: "WORK_ORDER", entityId, origin });
  const { def } = write;
  const promote = (raw: RawTransactionClient) =>
    raw.workOrderTicket.update({
      where: { id: entityId },
      data: { isDraft: false },
      select: { id: true },
    });

  // Two approvals at once would otherwise both see no CREATE.
  await def.lock(tx, entityId);
  if (await hasCreate(write)) {
    await promote(asRaw(tx));
    return;
  }

  const draft = await readRow(write);
  const fields = {
    ...pickRow(draft, trackedColumns(def)),
    ...(await readSets(def, tx, entityId, Object.keys(def.sets))),
  } as CreateInputs["WORK_ORDER"];
  await createWithObservation(
    tx,
    { entityType: "WORK_ORDER", fields, origin },
    promote,
  );
}

/** Deletes an entity and writes its TOMBSTONE. Its history stays. */
export async function deleteWithObservation<E extends TrackedEntityType, Row>(
  tx: ProvenanceTransaction,
  params: {
    entityType: E;
    entityId: string;
    origin: ObservationOrigin;
    sourceRecordId?: string;
  },
  remove: (raw: RawTransactionClient) => Promise<Row>,
): Promise<Row> {
  const write = startWrite(tx, params);
  await write.def.lockForDelete(tx, params.entityId);
  const row = await readRow(write);
  if (!(await isUntrackedDraft(write, row))) {
    await insertObservation(write, "TOMBSTONE", {});
  }
  return remove(asRaw(tx));
}

/** One write to one entity: its params, and what they resolve to. */
type Write = WriteParams & {
  tx: ProvenanceTransaction;
  def: AnyEntityDefinition;
  stored: ReturnType<typeof storedForm>;
};

function startWrite(tx: ProvenanceTransaction, params: WriteParams): Write {
  const def: AnyEntityDefinition = ENTITIES[params.entityType];
  const { entityType, entityId, origin, sourceRecordId, raw, reason } = params;
  return {
    entityType,
    entityId,
    origin,
    sourceRecordId,
    raw,
    reason,
    tx,
    def,
    stored: storedForm(def, tx),
  };
}

/** The golden record. Lock it first, so two writers can't read the same one. */
async function readRow({
  def,
  tx,
  entityId,
}: Write): Promise<Record<string, unknown>> {
  return requireExistence(await def.read(tx, entityId), def.model);
}

const pickRow = (row: Record<string, unknown>, fields: string[]) =>
  Object.fromEntries(fields.map((field) => [field, row[field]]));

async function hasCreate({ tx, entityType, entityId }: Write) {
  const created = await tx.observation.findFirst({
    where: { entityType, entityId, kind: "CREATE" },
    select: { id: true },
  });
  return created !== null;
}

/** A draft that was never promoted, so it has no history. */
async function isUntrackedDraft(
  write: Write,
  row: Record<string, unknown>,
): Promise<boolean> {
  return (write.def.isDraft?.(row) ?? false) && !(await hasCreate(write));
}

/** What an integration said last about the entity, or null if it never did. */
async function lastStated(
  { def, tx, entityType, entityId }: Write,
  { source, integrationId }: IntegrationOrigin,
): Promise<Values | null> {
  const last = await tx.observation.findFirst({
    where: {
      entityType,
      entityId,
      source,
      integrationId,
      kind: { in: ["CREATE", "SNAPSHOT"] },
    },
    orderBy: { seq: "desc" },
    select: { fields: true },
  });
  return last ? fromStored(def, last.fields) : null;
}

/**
 * The stated fields to apply: each changed one that this write path may apply,
 * with the rest of its field group.
 */
function fieldsToApply(
  def: AnyEntityDefinition,
  stated: Values,
  changed: string[],
  apply: readonly string[] | undefined,
): string[] {
  const unitOf = (field: string) =>
    Object.keys(def.groups).find((group) =>
      def.groups[group].includes(field),
    ) ?? field;

  const changedUnits = new Set(changed.map(unitOf));
  return Object.keys(stated).filter((field) => {
    const unit = unitOf(field);
    return changedUnits.has(unit) && (!apply || apply.includes(unit));
  });
}

async function updateGolden(
  { def, tx, entityId }: Write,
  data: Record<string, unknown>,
): Promise<void> {
  // An update without data would still bump updatedAt.
  if (Object.keys(data).length === 0) return;
  const columns = Object.entries(data).map(([field, value]) => [
    field,
    value === null && def.jsonFields.includes(field) ? Prisma.DbNull : value,
  ]);
  await def.update(tx, entityId, Object.fromEntries(columns));
}

async function insertObservation(
  { tx, entityType, entityId, origin, sourceRecordId, raw, stored }: Write,
  kind: ObservationKind,
  fields: Values,
): Promise<string> {
  const { id } = await tx.observation.create({
    data: {
      entityType,
      entityId,
      kind,
      source: origin.source,
      ...(origin.source === "INTEGRATION" && {
        integrationId: origin.integrationId,
        integrationName: origin.integrationName,
      }),
      actorUserId: origin.actorUserId,
      observedAt: origin.observedAt,
      sourceRecordId,
      fields: await stored.ofAll(fields),
      raw,
    },
    select: { id: true },
  });
  return id;
}

async function insertFieldChanges(
  { tx, def, entityType, entityId, reason, stored }: Write,
  observationId: string,
  before: Values,
  after: Values,
): Promise<void> {
  if (Object.keys(after).length === 0) return;
  const base = { entityType, entityId, reason, observationId };
  const toColumn = async (field: string, value: Prisma.JsonValue) =>
    (await stored.of(field, value)) ?? Prisma.DbNull;

  const data: Prisma.FieldChangeCreateManyInput[] = [];
  for (const [field, value] of Object.entries(after)) {
    if (isSet(def, field)) {
      // One row per member: newValue only means attached, oldValue detached.
      const { added, removed } = setDelta(before[field], value);
      const member = async (id: string) =>
        (await stored.member(field, id)) as Prisma.InputJsonObject;
      for (const id of added) {
        data.push({
          ...base,
          field,
          oldValue: Prisma.DbNull,
          newValue: await member(id),
        });
      }
      for (const id of removed) {
        data.push({
          ...base,
          field,
          oldValue: await member(id),
          newValue: Prisma.DbNull,
        });
      }
      continue;
    }
    data.push({
      entityType,
      entityId,
      field,
      oldValue: await toColumn(field, before[field] ?? null),
      newValue: await toColumn(field, value),
      reason,
      observationId,
    });
  }
  if (data.length > 0) await tx.fieldChange.createMany({ data });
}
