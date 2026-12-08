import "server-only";
import type {
  ConfidenceLevel,
  MatchFeedbackTargetType,
  Prisma,
  SourceChannel,
} from "@/generated/prisma";
import prisma, { type TransactionClient } from "@/lib/db";
import { matchingIdentitySelect } from "@/lib/router-utils";
import {
  type EmailHeaders,
  type PayloadLink,
  type RawEmailPayload,
  SOURCE_RECORD_MAPPING_KEYS,
  type SourceRecordMappingKind,
} from "../types";

// What a notification is about lives on its source records. These helpers turn
// the per-record mapping rows into the one list a notification shows.

type Mapping = { confidence: ConfidenceLevel | null };

/**
 * One row per linked entity across every source record of a notification.
 *
 * A Rejected row on any record hides the entity from the whole notification,
 * so a later record that names the entity again does not revive it. Of the
 * rows that remain, the first one seen stands for the entity.
 */
export function collectMappings<M extends Mapping>(
  rows: M[],
  targetId: (row: M) => string,
): M[] {
  const rejected = new Set(
    rows.filter((row) => row.confidence === "Rejected").map(targetId),
  );
  const seen = new Set<string>();
  const out: M[] = [];
  for (const row of rows) {
    const key = targetId(row);
    if (rejected.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

type MappingRow<K extends SourceRecordMappingKind> = Mapping &
  Record<(typeof SOURCE_RECORD_MAPPING_KEYS)[K], string>;

/** The mappings of one kind that a notification shows, after rejections. */
export function linked<
  K extends SourceRecordMappingKind,
  L extends { sourceRecord: Record<K, MappingRow<K>[]> },
>(sourceLinks: L[], kind: K): L["sourceRecord"][K][number][] {
  const key = SOURCE_RECORD_MAPPING_KEYS[kind];
  const rows = sourceLinks.flatMap(
    (link) => link.sourceRecord[kind] as L["sourceRecord"][K][number][],
  );
  return collectMappings(rows, (row) => (row as MappingRow<K>)[key]);
}

function emailHeaders(channel: SourceChannel, raw: unknown): EmailHeaders {
  const email =
    channel === "Email" ? (raw as Partial<RawEmailPayload> | null) : null;
  return {
    emailFrom: email?.from ?? null,
    emailSubject: email?.subject ?? null,
  };
}

/**
 * The links as a payload sends them. The mapping rows go, because the payload
 * already carries the collapsed lists. `raw` goes too: it is the whole inbound
 * document, and the UI reads only the sender and the subject of an email.
 */
export function payloadLinks<
  L extends { sourceRecord: { channel: SourceChannel; raw: unknown } },
>(sourceLinks: L[]): PayloadLink<L>[] {
  return sourceLinks.map(({ sourceRecord, ...link }) => {
    const { raw, ...rest }: Record<string, unknown> = { ...sourceRecord };
    for (const kind of Object.keys(SOURCE_RECORD_MAPPING_KEYS)) {
      delete rest[kind];
    }
    return {
      ...link,
      sourceRecord: { ...rest, ...emailHeaders(sourceRecord.channel, raw) },
    } as PayloadLink<L>;
  });
}

/** The id of each linked entity of one kind, after rejections, in link order. */
export function linkedIds<
  K extends SourceRecordMappingKind,
  L extends { sourceRecord: Record<K, MappingRow<K>[]> },
>(sourceLinks: L[], kind: K): string[] {
  const key = SOURCE_RECORD_MAPPING_KEYS[kind];
  return linked(sourceLinks, kind).map((row) => (row as MappingRow<K>)[key]);
}

/**
 * The vulnerability, remediation and device group ids on a record. Cheap
 * enough for any query, so a caller that needs the entities loads each one
 * once by id afterwards, instead of once per record that names it.
 *
 * The rows are ordered, and so are the links in `linkedIdsSelect`, so the ids
 * come out in the same order on every run and a prompt built from them is
 * deterministic.
 */
export const linkedIdsRecordSelect = {
  vulnerabilities: {
    orderBy: { id: "asc" },
    select: { vulnerabilityId: true, confidence: true },
  },
  remediations: {
    orderBy: { id: "asc" },
    select: { remediationId: true, confidence: true },
  },
  deviceGroupMatchings: {
    orderBy: { id: "asc" },
    select: { deviceGroupMatchingId: true, confidence: true },
  },
} satisfies Prisma.SourceRecordSelect;

export const linkedIdsSelect = {
  orderBy: { createdAt: "asc" },
  select: { sourceRecord: { select: linkedIdsRecordSelect } },
} satisfies Prisma.Notification$sourceLinksArgs;

/**
 * The ids of every kind a notification links, after rejections. Null when the
 * notification does not exist. `notificationVulnerabilityIds` is the cheaper
 * query for a caller that needs one kind.
 */
export async function notificationLinkedIds(notificationId: string) {
  const notification = await prisma.notification.findUnique({
    where: { id: notificationId },
    select: { sourceLinks: linkedIdsSelect },
  });
  if (!notification) return null;
  const links = notification.sourceLinks;
  return {
    vulnerabilityIds: linkedIds(links, "vulnerabilities"),
    remediationIds: linkedIds(links, "remediations"),
    deviceGroupMatchingIds: linkedIds(links, "deviceGroupMatchings"),
  };
}

/** A mapping row that sits on a record which feeds this notification. */
export const inNotification = (notificationId: string) => ({
  sourceRecord: { links: { some: { notificationId } } },
});

/** The matchings a notification names, with the identity that resolves them to assets. */
export const linkedMatchingIdentitySelect = {
  select: {
    sourceRecord: {
      select: {
        deviceGroupMatchings: {
          select: {
            deviceGroupMatchingId: true,
            confidence: true,
            deviceGroupMatching: { select: matchingIdentitySelect },
          },
        },
      },
    },
  },
} satisfies Prisma.Notification$sourceLinksArgs;

/** `linkedMatchingIdentitySelect`, with the assets the notification names itself. */
export const linkedAssetSourcesSelect = {
  select: {
    sourceRecord: {
      select: {
        ...linkedMatchingIdentitySelect.select.sourceRecord.select,
        assets: { select: { assetId: true, confidence: true } },
      },
    },
  },
} satisfies Prisma.Notification$sourceLinksArgs;

/** The vulnerabilities a notification is about, after rejections. */
export async function notificationVulnerabilityIds(
  notificationId: string,
): Promise<string[]> {
  const rows = await prisma.sourceRecordVulnerabilityMapping.findMany({
    where: inNotification(notificationId),
    select: { vulnerabilityId: true, confidence: true },
  });
  return collectMappings(rows, (row) => row.vulnerabilityId).map(
    (row) => row.vulnerabilityId,
  );
}

/**
 * Reject one entity on every source record of a notification.
 *
 * `targetId` names one mapping row. The same entity can sit on several records
 * of the notification, and a user who unlinks it means the notification, so
 * every row for that entity is rejected. Only device group, vulnerability and
 * asset links can be unlinked; the other target types record feedback only.
 */
export async function rejectLinkedMapping(
  tx: TransactionClient,
  input: {
    targetType: MatchFeedbackTargetType;
    targetId: string;
    notificationId: string;
  },
): Promise<void> {
  const { targetType, targetId, notificationId } = input;
  const scope = inNotification(notificationId);
  const one = { id: targetId, ...scope };
  const data = { confidence: "Rejected" as const };

  if (targetType === "SourceRecordDeviceGroupMapping") {
    const row = await tx.sourceRecordDeviceGroupMapping.findFirstOrThrow({
      where: one,
      select: { deviceGroupMatchingId: true },
    });
    await tx.sourceRecordDeviceGroupMapping.updateMany({
      where: { deviceGroupMatchingId: row.deviceGroupMatchingId, ...scope },
      data,
    });
  } else if (targetType === "SourceRecordVulnerabilityMapping") {
    const row = await tx.sourceRecordVulnerabilityMapping.findFirstOrThrow({
      where: one,
      select: { vulnerabilityId: true },
    });
    await tx.sourceRecordVulnerabilityMapping.updateMany({
      where: { vulnerabilityId: row.vulnerabilityId, ...scope },
      data,
    });
  } else if (targetType === "SourceRecordAssetMapping") {
    const row = await tx.sourceRecordAssetMapping.findFirstOrThrow({
      where: one,
      select: { assetId: true },
    });
    await tx.sourceRecordAssetMapping.updateMany({
      where: { assetId: row.assetId, ...scope },
      data,
    });
  }
}

/**
 * The notifications that link one entity: a record of the notification names
 * it, and no record of the notification rejects it. This is `collectMappings`
 * as a `where`, so a page of notifications can be read straight from the
 * database. `record` builds the mapping clause, with the rejection added to
 * the row when the second clause asks for it.
 */
function notificationWhereLinking(
  record: (rejected: {
    confidence?: "Rejected";
  }) => Prisma.SourceRecordWhereInput,
): Prisma.NotificationWhereInput {
  return {
    AND: [
      { sourceLinks: { some: { sourceRecord: record({}) } } },
      {
        sourceLinks: {
          none: { sourceRecord: record({ confidence: "Rejected" }) },
        },
      },
    ],
  };
}

export const notificationWhereForVulnerability = (
  vulnerabilityId: string,
): Prisma.NotificationWhereInput =>
  notificationWhereLinking((rejected) => ({
    vulnerabilities: { some: { vulnerabilityId, ...rejected } },
  }));

/**
 * The notifications that link an asset, by name or through a device group
 * matching that applies to it. `matchingIds` come from
 * `findStrictMatchingIdsForDevice`.
 * A rejected matching hides only itself: the asset still shows when another
 * matching of the notification applies to it.
 */
export const notificationWhereForAsset = (
  assetId: string,
  matchingIds: string[],
): Prisma.NotificationWhereInput => ({
  OR: [
    notificationWhereLinking((rejected) => ({
      assets: { some: { assetId, ...rejected } },
    })),
    ...matchingIds.map((deviceGroupMatchingId) =>
      notificationWhereLinking((rejected) => ({
        deviceGroupMatchings: { some: { deviceGroupMatchingId, ...rejected } },
      })),
    ),
  ],
});
