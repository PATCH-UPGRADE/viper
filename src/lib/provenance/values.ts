import "server-only";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@/generated/prisma";
import type { EntityDefinition, ProvenanceTransaction } from "./types";

// biome-ignore lint/suspicious/noExplicitAny: works for every tracked model
export type AnyEntityDefinition = EntityDefinition<any>;

/**
 * Tracked values by field name, normalized so that they can be compared. A
 * foreign key is its bare id here, and `{ id, label }` once stored. A set is
 * its sorted member ids here, and a list of `{ id, label }` once stored.
 */
export type Values = Record<string, Prisma.JsonValue>;

/** A member of a stored foreign key or set. */
type Labeled = { id: string; label: string };

/**
 * The value as JSON stores it: a Date becomes a string, a key that is
 * undefined goes away, and `""` becomes null in a field where they mean the
 * same.
 */
function normalizeValue(
  def: AnyEntityDefinition,
  field: string,
  value: unknown,
): Prisma.JsonValue {
  if (value === "" && def.emptyIsNull.includes(field)) return null;
  // Throws on an invalid Date, which JSON would turn into null.
  if (value instanceof Date) return value.toISOString();
  return JSON.parse(JSON.stringify(value ?? null));
}

/** A set compares without order or repeats. */
const normalizeSet = (ids: readonly string[]): string[] =>
  [...new Set(ids)].sort();

export const isSet = (def: AnyEntityDefinition, field: string): boolean =>
  Object.hasOwn(def.sets, field);

/** The relations that sets are read from. They aren't columns. */
const setRelations = (def: AnyEntityDefinition): Set<string> =>
  new Set(
    Object.values(def.sets).flatMap(({ relations }) => relations as string[]),
  );

/** The tracked fields that are columns, in the map's order. */
export const trackedColumns = (def: AnyEntityDefinition): string[] => {
  const relations = setRelations(def);
  return Object.keys(def.fields).filter(
    (field) => def.fields[field] === "tracked" && !relations.has(field),
  );
};

/** The tracked column values of a database row. */
export function rowValues(
  def: AnyEntityDefinition,
  row: Record<string, unknown>,
): Values {
  return Object.fromEntries(
    trackedColumns(def).map((field) => [
      field,
      normalizeValue(def, field, row[field]),
    ]),
  );
}

/** The members of each named set, read from the database. */
export async function readSets(
  def: AnyEntityDefinition,
  tx: ProvenanceTransaction,
  id: string,
  sets: Iterable<string>,
): Promise<Values> {
  const values: Values = {};
  for (const set of sets) {
    values[set] = normalizeSet(await def.sets[set].read(tx, id));
  }
  return values;
}

/**
 * Split what a write states into normalized tracked values and raw ignored
 * ones. An undefined value is the same as a missing key. A spread can add a
 * field that the type doesn't have, so unknown fields throw, and so does a
 * relation that a set is read from: the set's own name states it.
 */
export function splitInput(
  def: AnyEntityDefinition,
  input: Record<string, unknown>,
): { stated: Values; ignored: Record<string, unknown> } {
  const relations = setRelations(def);
  for (const field of Object.keys(input)) {
    const isField = Object.hasOwn(def.fields, field) && !relations.has(field);
    if (!isField && !isSet(def, field)) {
      throw new Error(`${def.model} has no field "${field}"`);
    }
  }
  const stated: Values = {};
  const ignored: Record<string, unknown> = {};
  // In the map's order, so the FieldChanges of a write have a stable order.
  for (const [field, mark] of Object.entries(def.fields)) {
    const value = input[field];
    if (value === undefined || relations.has(field)) continue;
    if (mark === "tracked") stated[field] = normalizeValue(def, field, value);
    else ignored[field] = value;
  }
  for (const set of Object.keys(def.sets)) {
    const ids = input[set];
    if (ids !== undefined) stated[set] = normalizeSet(ids as string[]);
  }
  return { stated, ignored };
}

/** The fields of `next` that `previous` doesn't have, or has with another value. */
export const changedFields = (previous: Values, next: Values): string[] =>
  Object.keys(next).filter(
    (field) =>
      !Object.hasOwn(previous, field) ||
      !isDeepStrictEqual(previous[field], next[field]),
  );

export const pick = (values: Values, fields: Iterable<string>): Values =>
  Object.fromEntries([...fields].map((field) => [field, values[field]]));

/**
 * The members that a set gained and lost. A set that wasn't there before has
 * no members.
 */
export function setDelta(
  before: Prisma.JsonValue | undefined,
  after: Prisma.JsonValue,
): { added: string[]; removed: string[] } {
  const was = new Set((before ?? []) as string[]);
  const is = new Set(after as string[]);
  return {
    added: [...is].filter((id) => !was.has(id)),
    removed: [...was].filter((id) => !is.has(id)),
  };
}

/** Stored `Observation.fields`, with each foreign key and set back to ids. */
export function fromStored(
  def: AnyEntityDefinition,
  stored: Prisma.JsonValue,
): Values {
  return Object.fromEntries(
    Object.entries(stored as Prisma.JsonObject).map(([field, value]) => {
      if (isSet(def, field)) {
        return [
          field,
          normalizeSet((value as Labeled[]).map((member) => member.id)),
        ];
      }
      return [
        field,
        def.labels[field] && value !== null
          ? (value as Labeled).id
          : (value ?? null),
      ];
    }),
  );
}

/**
 * Stores values with each foreign key and set member as `{ id, label }`, so
 * that history stays readable after the referenced row is deleted. Looks each
 * label up once, and a set's labels with one query, because a PATCH stores the
 * whole set and a work order can have hundreds of assets.
 */
export function storedForm(
  def: AnyEntityDefinition,
  tx: ProvenanceTransaction,
) {
  const labels = new Map<string, string>();
  const keyOf = (field: string, id: string) => `${field}:${id}`;

  /** The members of a set, with their labels. */
  const members = async (
    field: string,
    ids: readonly string[],
  ): Promise<Labeled[]> => {
    const missing = ids.filter((id) => !labels.has(keyOf(field, id)));
    if (missing.length > 0) {
      const found = await def.sets[field].labels(tx, missing);
      for (const id of missing) {
        labels.set(keyOf(field, id), found.get(id) ?? id);
      }
    }
    return ids.map((id) => ({ id, label: labels.get(keyOf(field, id)) ?? id }));
  };

  /** A foreign key or set member, with its label. */
  const member = async (field: string, id: string): Promise<Labeled> => {
    if (isSet(def, field)) return (await members(field, [id]))[0];
    const key = keyOf(field, id);
    const label = labels.get(key) ?? (await def.labels[field]?.(tx, id)) ?? id;
    labels.set(key, label);
    return { id, label };
  };

  const of = async (
    field: string,
    value: Prisma.JsonValue,
  ): Promise<Prisma.JsonValue> => {
    if (isSet(def, field)) return members(field, value as string[]);
    if (!def.labels[field] || value === null) return value;
    return member(field, value as string);
  };

  const ofAll = async (values: Values): Promise<Prisma.InputJsonObject> => {
    const stored: Record<string, Prisma.JsonValue> = {};
    for (const [field, value] of Object.entries(values)) {
      stored[field] = await of(field, value);
    }
    return stored as Prisma.InputJsonObject;
  };

  return { member, members, of, ofAll };
}
