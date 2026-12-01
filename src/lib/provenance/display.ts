// How provenance is named and read for display. Safe to import from client
// components and from the server: no database access, no `server-only`.

import { CSV_UPLOAD_DISPLAY_NAME } from "@/features/integrations/platforms/csv-upload/contract";
import type { PlatformEnum, ProvenanceSource } from "@/generated/prisma";
import type { EntitySource } from "./types";

/**
 * A stored foreign key or set member. History keeps the label so it stays
 * readable after the referenced row is deleted. See `storedForm`.
 */
export type Labeled = { id: string; label: string };

export const isLabeled = (value: unknown): value is Labeled =>
  !!value &&
  typeof value === "object" &&
  typeof (value as Labeled).id === "string";

/** The id of a stored foreign key, or null. */
export const labeledId = (value: unknown): string | null =>
  isLabeled(value) ? value.id : null;

/** The label of a stored foreign key, or null. */
export const labelOf = (value: unknown): string | null =>
  isLabeled(value) ? value.label : null;

/** Who wrote an observation whose user has since been deleted. */
export const DELETED_USER_NAME = "Deleted user";

/** What kind of source wrote an observation, as every view names it. */
export const SOURCE_TYPE_LABELS: Record<ProvenanceSource, string> = {
  INTEGRATION: "Integration",
  MANUAL: "User",
  API_CLIENT: "API key",
  AUTOMATION: "Automation",
  EMAIL: "Email",
};

/** The order sources are listed in: integrations first. */
export const SOURCE_ORDER: readonly ProvenanceSource[] = [
  "INTEGRATION",
  "MANUAL",
  "API_CLIENT",
  "AUTOMATION",
  "EMAIL",
];

/** The name of the person behind a MANUAL or API_CLIENT write. */
export const personName = (actor: { name: string } | null): string =>
  actor?.name ?? DELETED_USER_NAME;

/** How a source is labeled: its name, and what kind of source it is. */
export interface SourceLabel {
  /** "teamplay Fleet", "Ada Lovelace", "VIPER Automation". */
  name: string;
  /** "Integration", "API key", or "Integration (removed)" once it's deleted. */
  type: string;
}

/**
 * A source's name and type, the same on every view that lists sources: the
 * dashboard's Sources column, the drawer's source list and columns, and the
 * line under a field that says who set it. Every spreadsheet upload is named
 * as one source, as `sourceKey` counts them.
 *
 * The activity timeline names who made a write with `actorFromObservation`
 * instead, which shows VIPER's own writes as its AI agent.
 */
export function sourceLabel(source: EntitySource): SourceLabel {
  const type = SOURCE_TYPE_LABELS[source.source];
  switch (source.source) {
    case "INTEGRATION":
      return {
        name:
          source.platform === "CSV_UPLOAD"
            ? CSV_UPLOAD_DISPLAY_NAME
            : source.name,
        type: source.integrationId ? type : `${type} (removed)`,
      };
    case "MANUAL":
    case "API_CLIENT":
      return { name: personName(source.actor), type };
    case "AUTOMATION":
      return { name: "VIPER Automation", type };
    case "EMAIL":
      return { name: "VIPER Inbox", type };
  }
}

/** What `sourceKey` reads to tell one source of an entity from another. */
export interface SourceIdentity {
  source: ProvenanceSource;
  /** Null once the integration is deleted, and for other sources. */
  integrationId?: string | null;
  /** The integration's name, for one that has been deleted. */
  integrationName?: string | null;
  /** Null once the integration is deleted, and for other sources. */
  platform?: PlatformEnum | null;
  /** The person or API key behind a MANUAL or API_CLIENT write. */
  actorId?: string | null;
}

/**
 * Which source an observation counts as, the same on every view: the
 * dashboard's blocks, the drawer's columns and the activity filter.
 *
 * - Each integration is one source. Every spreadsheet upload creates its own
 *   integration, but together they are one source, as on the Integrations
 *   page. A deleted upload has lost its platform, so it stands alone.
 * - Each person and each API key is one source. An API key usually stands for
 *   another system, so two keys can disagree.
 * - VIPER's automations are one source, and so is the inbox.
 */
export function sourceKey(o: SourceIdentity): string {
  switch (o.source) {
    case "INTEGRATION":
      return o.platform === "CSV_UPLOAD"
        ? "INTEGRATION:CSV_UPLOAD"
        : `INTEGRATION:${o.integrationId ?? o.integrationName ?? ""}`;
    case "MANUAL":
    case "API_CLIENT":
      return `${o.source}:${o.actorId ?? "deleted"}`;
    case "AUTOMATION":
    case "EMAIL":
      return o.source;
  }
}

/** `sourceKey` of a source that `attachSources` returned. */
export function entitySourceKey(source: EntitySource): string {
  switch (source.source) {
    case "INTEGRATION":
      return sourceKey({
        source: source.source,
        integrationId: source.integrationId,
        integrationName: source.name,
        platform: source.platform,
      });
    case "MANUAL":
    case "API_CLIENT":
      return sourceKey({ source: source.source, actorId: source.actor?.id });
    default:
      return sourceKey(source);
  }
}
