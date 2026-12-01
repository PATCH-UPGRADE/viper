import {
  actorFromObservation,
  type TimelineActor,
} from "@/components/activity-timeline";
import type { SourceChannel, SourceLinkType } from "@/generated/prisma";
import type { HistoryItem } from "@/lib/provenance/read";
import type { RawEmailPayload } from "../types";

export function emailSenderName(raw: unknown): string | null {
  const from = (raw as RawEmailPayload | null)?.data?.from;
  if (!from) return null;
  const quotedDisplayName = from.split("<")[0]?.trim() ?? "";
  const displayName = quotedDisplayName.replace(/^"(.*)"$/, "$1").trim();
  const bareAddress = from
    .replace(/^[^<]*</, "")
    .replace(/[<>]/g, "")
    .trim();
  return displayName || bareAddress || null;
}

export function emailSubject(raw: unknown): string | null {
  return (raw as RawEmailPayload | null)?.data?.subject ?? null;
}

export function nvdUrl(cveId: string): string {
  return `https://nvd.nist.gov/vuln/detail/${cveId}`;
}

export function attachmentDownloadPath(attachmentId: string): string {
  return `/api/notifications/attachments/${attachmentId}`;
}

export function fileExtensionLabel(filename: string | null): string {
  const extension = filename?.match(/\.([a-z0-9]{1,5})$/i)?.[1];
  return extension ? extension.toUpperCase() : "FILE";
}

export type NotificationActivityRow =
  | {
      kind: "NOTIFICATION_CREATED";
      id: string;
      createdAt: Date;
      actor: TimelineActor;
      /** Who sent the record it was created from, when that isn't the actor. */
      sourceLabel: string | null;
    }
  | {
      kind: "SOURCE_LINKED";
      id: string;
      createdAt: Date;
      sourceLabel: string;
      reasonWhy: string | null;
    }
  | {
      kind: "FIELD_CHANGED";
      id: string;
      createdAt: Date;
      field: string;
      from: string | null;
      to: string;
      reason: string | null;
      actor: TimelineActor;
    };

type ActivitySource = {
  sourceType: SourceLinkType;
  reasonWhy: string | null;
  createdAt: Date;
  sourceRecord: { id: string; channel: SourceChannel; raw: unknown };
};

type ActivityHistoryItem = Pick<
  HistoryItem,
  "id" | "kind" | "source" | "integrationName" | "actor" | "reason" | "changes"
>;

// An integration's actor is already its name, so it needs no label.
const senderLabel = ({ sourceRecord }: ActivitySource): string | null =>
  emailSenderName(sourceRecord.raw) ??
  (sourceRecord.channel === "Integration" ? null : sourceRecord.channel);

const linkedRow = (link: ActivitySource): NotificationActivityRow => ({
  kind: "SOURCE_LINKED",
  id: `source-${link.sourceRecord.id}`,
  createdAt: new Date(link.createdAt),
  sourceLabel:
    emailSenderName(link.sourceRecord.raw) ?? link.sourceRecord.channel,
  reasonWhy: link.reasonWhy,
});

/**
 * A CREATE is one row, and every other write one row per field it changed. The
 * record it was created from is the `Source` link, which labels the CREATE.
 */
const historyRows = (
  item: ActivityHistoryItem,
  createdFrom: ActivitySource | undefined,
): NotificationActivityRow[] => {
  const actor = actorFromObservation(item);
  if (item.kind === "CREATE") {
    return [
      {
        kind: "NOTIFICATION_CREATED",
        id: `history-${item.id}`,
        createdAt: new Date(item.changes[0].changedAt),
        actor,
        sourceLabel: createdFrom ? senderLabel(createdFrom) : null,
      },
    ];
  }
  return item.changes.map((change) => ({
    kind: "FIELD_CHANGED",
    id: `history-${item.id}-${change.field}`,
    createdAt: new Date(change.changedAt),
    field: change.field,
    from: change.oldValue == null ? null : String(change.oldValue),
    to: String(change.newValue ?? ""),
    reason: item.reason,
    actor,
  }));
};

export function notificationActivityRows(notification: {
  sourceLinks: ActivitySource[];
  history: ActivityHistoryItem[];
}): NotificationActivityRow[] {
  const createdFrom = notification.sourceLinks.find(
    (link) => link.sourceType === "Source",
  );
  const linkRows = notification.sourceLinks
    .filter((link) => link.sourceType === "Link")
    .map(linkedRow);
  const changeRows = notification.history.flatMap((item) =>
    historyRows(item, createdFrom),
  );
  return [...changeRows, ...linkRows];
}

type LabelSource = {
  channel: string;
  raw: unknown;
  mapping?: { integration: { name: string } } | null;
};

export function sourceLabel(source: LabelSource) {
  return (
    source.mapping?.integration.name ??
    emailSenderName(source.raw) ??
    source.channel
  );
}
