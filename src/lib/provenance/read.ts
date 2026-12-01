import "server-only";
import type {
  FieldChange,
  Observation,
  PlatformEnum,
  Prisma,
  ProvenanceEntityType,
} from "@/generated/prisma";
import prisma from "@/lib/db";
import type { EntitySource, EntitySources, ProvenanceClient } from "./types";

type ObservationGroup = Pick<
  Observation,
  "source" | "integrationId" | "integrationName" | "actorUserId"
>;

/**
 * Attaches who has written each entity, and who created it. Call it for the
 * rows that are returned, and not for every row a query loads to sort them.
 */
export async function attachSources<T extends { id: string }>(
  entityType: ProvenanceEntityType,
  items: T[],
): Promise<(T & EntitySources)[]> {
  if (items.length === 0) return [];

  const groups = await prisma.observation.groupBy({
    by: [
      "entityId",
      "kind",
      "source",
      "integrationId",
      "integrationName",
      "actorUserId",
    ],
    where: { entityType, entityId: { in: items.map(({ id }) => id) } },
    _max: { seq: true },
    orderBy: { _max: { seq: "desc" } },
  });
  const toSource = await sourceResolver(groups);

  return items.map((item) => {
    const mine = groups.filter(({ entityId }) => entityId === item.id);
    const created = mine.find(({ kind }) => kind === "CREATE");
    const byKey = new Map<string, EntitySource>();
    for (const source of mine.map(toSource)) {
      const key = sourceKey(source);
      if (!byKey.has(key)) byKey.set(key, source);
    }
    return {
      ...item,
      sources: [...byKey.values()],
      creator: created ? toSource(created) : null,
    };
  });
}

/** Loads the names that the groups need, once each. */
async function sourceResolver(groups: ObservationGroup[]) {
  const ids = (key: "integrationId" | "actorUserId") => [
    ...new Set(groups.flatMap((group) => group[key] ?? [])),
  ];
  const [integrations, users] = await Promise.all([
    prisma.integration.findMany({
      where: { id: { in: ids("integrationId") } },
      select: { id: true, name: true, platform: true },
    }),
    prisma.user.findMany({
      where: { id: { in: ids("actorUserId") } },
      select: { id: true, name: true },
    }),
  ]);
  const integrationById = new Map(integrations.map((row) => [row.id, row]));
  const userById = new Map(users.map((row) => [row.id, row]));

  return (group: ObservationGroup): EntitySource => {
    const { source, integrationId, integrationName, actorUserId } = group;
    switch (source) {
      case "INTEGRATION": {
        const live = integrationById.get(integrationId ?? "");
        return {
          source,
          integrationId: live?.id ?? null,
          // A CHECK constraint sets the name on every integration observation.
          name: live?.name ?? integrationName ?? "",
          platform: live?.platform ?? null,
        };
      }
      case "MANUAL":
      case "API_CLIENT":
        return { source, actor: userById.get(actorUserId ?? "") ?? null };
      case "AUTOMATION":
      case "EMAIL":
        return { source };
    }
  };
}

function sourceKey(source: EntitySource): string {
  switch (source.source) {
    case "INTEGRATION":
      return `INTEGRATION:${source.integrationId ?? source.name}`;
    case "MANUAL":
    case "API_CLIENT":
      return `${source.source}:${source.actor?.id}`;
    default:
      return source.source;
  }
}

/** What one source told us about an entity, as `readObservations` returns it. */
export type ObservationItem = Pick<
  Observation,
  "id" | "kind" | "source" | "integrationId" | "integrationName" | "observedAt"
> & {
  /** Every tracked field the source stated. `{}` on a TOMBSTONE. */
  fields: Record<string, Prisma.JsonValue>;
  /** Null once the user is deleted, and for an integration with no actor. */
  actor: { id: string; name: string; image: string | null } | null;
  /** The live integration. Null once it is deleted, or for other sources. */
  integration: { name: string; platform: PlatformEnum } | null;
};

/**
 * Every observation of an entity, oldest first. What a source says now is
 * read from these: see `sourceSays` in the asset drawer. Also lists the
 * observations that changed nothing, which `readHistory` leaves out.
 */
export async function readObservations(
  client: ProvenanceClient,
  entityType: ProvenanceEntityType,
  entityId: string,
): Promise<ObservationItem[]> {
  const rows = await client.observation.findMany({
    where: { entityType, entityId },
    orderBy: { seq: "asc" },
    select: {
      id: true,
      kind: true,
      source: true,
      integrationId: true,
      integrationName: true,
      observedAt: true,
      fields: true,
      actor: { select: { id: true, name: true, image: true } },
      integration: { select: { name: true, platform: true } },
    },
  });
  return rows.map(({ fields, ...row }) => ({
    ...row,
    fields:
      fields && typeof fields === "object" && !Array.isArray(fields)
        ? (fields as Record<string, Prisma.JsonValue>)
        : {},
  }));
}

/** One write to an entity, with the fields it changed. */
export type HistoryItem = Pick<
  Observation,
  "id" | "kind" | "source" | "integrationName" | "observedAt"
> & {
  /** Null once the user is deleted, and for an integration with no actor. */
  actor: { id: string; name: string; image: string | null } | null;
  /** Why the fields changed. One write gives every field the same reason. */
  reason: string | null;
  changes: Pick<FieldChange, "field" | "oldValue" | "newValue" | "changedAt">[];
};

/**
 * An entity's history, oldest first: each observation that changed a field,
 * with its changes. An observation that changed nothing, like a SNAPSHOT that
 * only repeated the source, isn't in it. Pass the transaction that just wrote
 * the entity, so its rows are read too.
 */
export async function readHistory(
  client: ProvenanceClient,
  entityType: ProvenanceEntityType,
  entityId: string,
): Promise<HistoryItem[]> {
  const changes = await client.fieldChange.findMany({
    where: { entityType, entityId },
    orderBy: { seq: "asc" },
    select: {
      field: true,
      oldValue: true,
      newValue: true,
      reason: true,
      changedAt: true,
      observation: {
        select: {
          id: true,
          kind: true,
          source: true,
          integrationName: true,
          observedAt: true,
          actor: { select: { id: true, name: true, image: true } },
        },
      },
    },
  });

  // An observation's changes are written together, so they are adjacent.
  const history: HistoryItem[] = [];
  for (const { observation, reason, ...change } of changes) {
    const last = history.at(-1);
    if (last?.id === observation.id) {
      last.changes.push(change);
    } else {
      history.push({ ...observation, reason, changes: [change] });
    }
  }
  return history;
}
