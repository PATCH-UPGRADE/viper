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
  type EntityWhere,
  type IgnoredInput,
  type SetName,
  type TrackedEntityType,
} from "./entities";
import type {
  IntegrationOrigin,
  ObservationOrigin,
  ProvenanceClient,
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
   * location whose stated parts are merged into the one the asset has. It also
   * replaces the value of a stated ignored field.
   */
  applyAs?: EntityInputs[E];
  /** The document this came from, when a SourceRecord holds it. */
  sourceRecordId?: string;
  /** The exact payload. Only for a work order from an integration. */
  raw?: Prisma.InputJsonValue;
  /** Why the fields changed. Stored on each FieldChange. */
  reason?: string;
} & (
  | { kind: "SNAPSHOT"; origin: IntegrationOrigin; sets?: never }
  | { kind: "PATCH"; origin: ObservationOrigin; sets?: SetChange<E> }
);

/**
 * The sets that a PATCH changes. Their rows are in other tables, so `write`
 * changes them, after the entity is locked. Each named set is read before and
 * after it runs, and the PATCH holds each one that changed, whole.
 */
export interface SetChange<E extends TrackedEntityType> {
  names: readonly SetName<E>[];
  write: (raw: RawTransactionClient) => Promise<unknown>;
}

/**
 * Records what a source said about an entity, and applies what changed.
 *
 * A SNAPSHOT is compared to what the same integration said last, so a stale
 * source that repeats itself doesn't overwrite a newer value. A PATCH is
 * compared to the golden record. Returns whether a tracked field or set of the
 * golden record changed.
 */
export async function applyObservation<E extends TrackedEntityType>(
  tx: ProvenanceTransaction,
  params: ApplyObservationParams<E>,
): Promise<boolean> {
  const write = startWrite(tx, params);
  const { def } = write;
  const { stated, ignored: statedIgnored } = splitInput(def, {
    ...params.fields,
  });
  const applyAs = splitInput(def, { ...params.applyAs });
  const ignored = Object.fromEntries(
    Object.entries(statedIgnored).map(([field, value]) => [
      field,
      field in applyAs.ignored ? applyAs.ignored[field] : value,
    ]),
  );
  const set = Object.keys(stated).find((field) => isSet(def, field));
  if (set) throw new Error(`"${set}" is changed through \`sets\``);
  const setNames = params.sets?.names ?? [];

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

  let delta: Values = {};
  if (!isDuplicate) {
    const applied = pick(
      { ...stated, ...applyAs.stated },
      fieldsToApply(def, stated, changed, params.apply),
    );
    for (const field of def.cleared?.(golden, applied) ?? []) {
      applied[field as string] = null;
    }
    delta = pick(applied, changedFields(golden, applied));
  }

  const setsBefore = await readSets(def, tx, write.entityId, setNames);
  await params.sets?.write(asRaw(tx));
  const setsAfter = await readSets(def, tx, write.entityId, setNames);
  const setDeltas = pick(setsAfter, changedFields(setsBefore, setsAfter));
  const hasSetChange = Object.keys(setDeltas).length > 0;
  const hasChange = Object.keys(delta).length > 0 || hasSetChange;

  if (!isTracked || (isDuplicate && !hasSetChange)) {
    await updateGolden(write, { ...delta, ...ignored });
    return hasChange;
  }

  const observationId = await insertObservation(write, params.kind, {
    ...(params.kind === "SNAPSHOT" ? stated : pick(stated, changed)),
    ...setDeltas,
  });
  await updateGolden(write, { ...delta, ...ignored });
  await insertFieldChanges(
    write,
    observationId,
    { ...golden, ...setsBefore },
    { ...delta, ...setDeltas },
  );
  return hasChange;
}

/**
 * Locks an entity's row as a write does, so that a caller can read it before
 * it decides what to write. The write takes the same lock again.
 */
export async function lockEntity(
  tx: ProvenanceTransaction,
  entityType: TrackedEntityType,
  entityId: string,
): Promise<void> {
  await ENTITIES[entityType].lock(tx, entityId);
}

/**
 * Writes ignored columns, which have no history, so it writes no rows. It
 * accepts only ignored fields, also at runtime, because a spread or a variable
 * can add a field that the type doesn't allow. Returns how many rows changed.
 */
export async function updateIgnoredFields<E extends TrackedEntityType>(
  client: ProvenanceClient,
  entityType: E,
  where: EntityWhere[E],
  data: IgnoredInput<E>,
): Promise<number> {
  const def: AnyEntityDefinition = ENTITIES[entityType];
  const columns = Object.entries(data).map(([field, value]) => {
    if (!Object.hasOwn(def.fields, field) || def.fields[field] !== "ignored") {
      throw new Error(`${def.model}.${field} isn't an ignored field`);
    }
    return [
      field,
      value === null && def.jsonFields.includes(field) ? Prisma.DbNull : value,
    ];
  });
  const { count } = await def.updateMany(
    client,
    where,
    Object.fromEntries(columns),
  );
  return count;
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

/**
 * Deletes draft work orders that were never promoted, which have no history,
 * and returns how many. Every ticket that `where` matches must be one. A ticket
 * that isn't a draft, or a draft with a CREATE, makes it throw before it
 * deletes anything, because deleting it would leave a history with no
 * TOMBSTONE.
 */
export async function deleteDrafts(
  tx: ProvenanceTransaction,
  where: EntityWhere["WORK_ORDER"],
): Promise<number> {
  const def = ENTITIES.WORK_ORDER;
  const matches = await tx.workOrderTicket.findMany({
    where,
    select: { id: true },
  });
  const ids = matches.map((ticket) => ticket.id).sort();
  if (ids.length === 0) return 0;

  // The lock that DELETE takes, in id order. A promotion waits for it, so a
  // draft can't get a CREATE between the check and the delete.
  for (const id of ids) await def.lockForDelete(tx, id);
  const tickets = await tx.workOrderTicket.findMany({
    where: { id: { in: ids } },
    select: { id: true, isDraft: true },
  });
  const created = await tx.observation.findFirst({
    where: { entityType: "WORK_ORDER", entityId: { in: ids }, kind: "CREATE" },
    select: { entityId: true },
  });
  const tracked =
    tickets.find((ticket) => !ticket.isDraft)?.id ?? created?.entityId;
  if (tracked) {
    throw new Error(
      `Work order ${tracked} has a history, so it isn't deleted as a draft`,
    );
  }

  const { count } = await asRaw(tx).workOrderTicket.deleteMany({
    where: { id: { in: tickets.map((ticket) => ticket.id) } },
  });
  return count;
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
      const labeled = await stored.members(field, [...added, ...removed]);
      for (const [index, labeledMember] of labeled.entries()) {
        const member = labeledMember as Prisma.InputJsonObject;
        const isAdded = index < added.length;
        data.push({
          ...base,
          field,
          oldValue: isAdded ? Prisma.DbNull : member,
          newValue: isAdded ? member : Prisma.DbNull,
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
