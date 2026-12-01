"use client";

import {
  ActivityTimeline,
  type TimelineActor,
  type TimelineEntry,
  VIPER_ACTOR,
} from "@/components/activity-timeline";
import {
  FieldChange,
  type FieldRenderers,
  FieldValueChange,
  plainFieldRenderer,
  priorityFieldRenderer,
} from "@/components/field-change";
import type { NotificationType } from "@/generated/prisma";
import type { NotificationDetailWithRelations } from "../types";
import { NotificationTypeBadge } from "./notification-type-badge";
import {
  type NotificationActivityRow,
  notificationActivityRows,
} from "./shared";

const notificationFieldRenderers: FieldRenderers = {
  priority: priorityFieldRenderer,
  type: {
    label: "Category",
    render: (value) => (
      <NotificationTypeBadge type={value as NotificationType} />
    ),
  },
  summary: plainFieldRenderer("Summary"),
};

const rowBody = (row: NotificationActivityRow) => {
  switch (row.kind) {
    case "NOTIFICATION_CREATED":
      return (
        <span className="text-foreground">
          Created this notification
          {row.sourceLabel ? ` from ${row.sourceLabel}` : ""}
        </span>
      );
    case "SOURCE_LINKED":
      return (
        <FieldChange
          label="Linked a new source"
          to={
            <span className="font-medium text-foreground">
              {row.sourceLabel}
            </span>
          }
          note={row.reasonWhy}
        />
      );
    case "FIELD_CHANGED":
      return (
        <FieldValueChange
          field={row.field}
          from={row.from}
          to={row.to}
          note={row.reason}
          renderers={notificationFieldRenderers}
        />
      );
  }
};

// The classifier links a source, so a link is VIPER's.
const rowActor = (row: NotificationActivityRow): TimelineActor =>
  row.kind === "SOURCE_LINKED" ? VIPER_ACTOR : row.actor;

export const NotificationActivityTimeline = ({
  notification,
}: {
  notification: NotificationDetailWithRelations;
}) => {
  const entries: TimelineEntry[] = notificationActivityRows(notification).map(
    (row) => ({
      id: row.id,
      kind: `Activity: ${row.kind}`,
      createdAt: row.createdAt,
      actor: rowActor(row),
      body: rowBody(row),
    }),
  );
  return <ActivityTimeline entries={entries} />;
};
