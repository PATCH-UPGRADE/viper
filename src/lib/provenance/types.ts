import type {
  PlatformEnum,
  Prisma,
  ProvenanceSource,
} from "@/generated/prisma";
import type { ExtendedPrismaClient, TransactionClient } from "@/lib/db";

// ============================================================================
// Origin
// ============================================================================

export type IntegrationOrigin = {
  source: "INTEGRATION";
  integrationId: string;
  integrationName: string;
  /** One value for a whole sync, so its observations can be found together. */
  observedAt: Date;
  actorUserId?: string;
};

/** Where a write came from. */
export type ObservationOrigin =
  | IntegrationOrigin
  | {
      source: "MANUAL" | "API_CLIENT" | "AUTOMATION" | "EMAIL";
      actorUserId: string;
      observedAt?: Date; // defaults to now
    };

// ============================================================================
// Reading
// ============================================================================

/** Someone or something that has written an observation of an entity. */
export type EntitySource =
  | {
      source: Extract<ProvenanceSource, "INTEGRATION">;
      /** Null once the integration is deleted. */
      integrationId: string | null;
      /** Its current name, or the one it had if it is deleted. */
      name: string;
      /** Null once the integration is deleted. */
      platform: PlatformEnum | null;
    }
  | {
      source: Extract<ProvenanceSource, "MANUAL" | "API_CLIENT">;
      /** Null once the user is deleted. */
      actor: { id: string; name: string } | null;
    }
  | { source: Extract<ProvenanceSource, "AUTOMATION" | "EMAIL"> };

export interface EntitySources {
  /** Newest first. */
  sources: EntitySource[];
  /** Null when the entity has no CREATE observation. */
  creator: EntitySource | null;
}

// ============================================================================
// Transaction
// ============================================================================

/**
 * A transaction, and not the client itself. A row lock ends with its
 * transaction, so outside of one it would protect nothing.
 */
export type ProvenanceTransaction = TransactionClient & {
  $transaction?: never;
};

/** A client or a transaction, for a write that needs no lock. */
export type ProvenanceClient = ExtendedPrismaClient | TransactionClient;

// ============================================================================
// Field maps
// ============================================================================

/**
 * - `tracked`: a fact that a source or person asserted. Changing it writes a
 *   FieldChange.
 * - `ignored`: internal, computed, or not worth a history. It is left out of
 *   observations, and a write that includes it still saves it.
 */
export type FieldMark = "tracked" | "ignored";

type ModelPayload<M extends Prisma.ModelName> =
  Prisma.TypeMap["model"][M]["payload"];

export type ModelScalars<M extends Prisma.ModelName> =
  ModelPayload<M>["scalars"];

/** A mark for every column and relation of a model. */
export type FieldMap<M extends Prisma.ModelName> = Record<
  keyof ModelPayload<M>["scalars"] | keyof ModelPayload<M>["objects"],
  FieldMark
>;

export type FieldWithMark<F, Mark extends FieldMark> = {
  [K in keyof F]: F[K] extends Mark ? K : never;
}[keyof F];

/**
 * A set-valued field, like the assets of a ticket. It has one name in the
 * history, and its members are compared by id and without order.
 */
export interface SetDefinition<M extends Prisma.ModelName> {
  /** The relations its members are read from. Each is marked `tracked`. */
  relations: readonly (keyof ModelPayload<M>["objects"])[];
  /** The ids of its members. */
  read(tx: ProvenanceTransaction, id: string): Promise<string[]>;
  /** The names of members, by id, in one query. A missing one has none. */
  labels(
    tx: ProvenanceTransaction,
    ids: readonly string[],
  ): Promise<Map<string, string>>;
}

/** What the write functions need to know about a tracked model. */
export interface EntityDefinition<M extends Prisma.ModelName> {
  model: M;
  fields: FieldMap<M>;
  /** Set-valued fields, by the name the history uses. */
  sets: Record<string, SetDefinition<M>>;
  /**
   * Whether a row is a draft. A draft that was never promoted, so has no
   * CREATE, is written without any rows.
   */
  isDraft?(row: Record<string, unknown>): boolean;
  /** Fields that are only valid together, so they are applied together. */
  groups: Record<string, readonly (keyof ModelScalars<M>)[]>;
  /** JSON columns, which Prisma clears with DbNull and not with null. */
  jsonFields: readonly (keyof ModelScalars<M>)[];
  /** Nullable text columns where "" means the same as null. */
  emptyIsNull: readonly (keyof ModelScalars<M>)[];
  /** For each foreign key field: the name of the row an id points at. */
  labels: {
    [K in keyof ModelScalars<M>]?: (
      tx: ProvenanceTransaction,
      id: string,
    ) => Promise<string | undefined>;
  };
  /** Fields to clear, because what is applied makes their values invalid. */
  cleared?(
    golden: Record<string, Prisma.JsonValue>,
    applied: Record<string, Prisma.JsonValue>,
  ): (keyof ModelScalars<M>)[];
  /** Locks the row until the transaction ends. */
  lock(tx: ProvenanceTransaction, id: string): Promise<unknown>;
  /** The lock of a transaction that deletes the row. */
  lockForDelete(tx: ProvenanceTransaction, id: string): Promise<unknown>;
  /** Reads at least the tracked columns. */
  read(
    tx: ProvenanceTransaction,
    id: string,
  ): Promise<Record<string, unknown> | null>;
  update(
    tx: ProvenanceTransaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<unknown>;
  /** Writes ignored columns only. See `updateIgnoredFields`. */
  updateMany(
    client: ProvenanceClient,
    where: Record<string, unknown>,
    data: Record<string, unknown>,
  ): Promise<{ count: number }>;
}
