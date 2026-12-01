"use client";

import { format, isSameDay } from "date-fns";
import type { ReactNode } from "react";
import {
  ActivityTimeline,
  actorFromObservation,
  actorFromUser,
  type TimelineActor,
  type TimelineEntry,
} from "@/components/activity-timeline";
import {
  type FieldRenderers,
  FieldValueChange,
  priorityFieldRenderer,
} from "@/components/field-change";
import { priorityConfig } from "@/components/priority-badge";
import { Badge } from "@/components/ui/badge";
import { getChipClass } from "@/features/tag-colors/palette";
import type {
  Priority,
  TicketCategory,
  TicketStatus,
} from "@/generated/prisma";
import { formatSlot } from "@/lib/date-utils";
import { ALL_CHILD_TICKETS_DONE, type TicketDetail } from "../../types";
import { AddCommentForm } from "./add-comment-form";
import { categoryLabels, StatusChip } from "./shared";

type Comment = TicketDetail["comments"][number];
type HistoryItem = TicketDetail["history"][number];
type Change = HistoryItem["changes"][number];
type Reschedule = TicketDetail["rescheduleRequests"][number];

/** What the "created" entry names. It is read live from the ticket. */
export type CreationContext = {
  advisoryTitle: string | null;
  displayId: string | null;
  externalId: string | null;
};

/** A foreign key or a set member, as a FieldChange stores it. */
type Labeled = { id: string; label: string };

const labelOf = (value: unknown) => (value as Labeled | null)?.label ?? null;
const dateOf = (value: unknown) =>
  value == null ? null : new Date(value as string | Date);

const DATE_AND_TIME = "MMM d, yyyy 'at' h:mm a";

// "from 9:00 AM to 10:00 AM on Oct 26, 2026", or full dates on both sides.
const timeChange = (from: Date, to: Date) =>
  isSameDay(from, to)
    ? `from ${format(from, "h:mm a")} to ${format(to, "h:mm a")} on ${format(to, "MMM d, yyyy")}`
    : `from ${format(from, DATE_AND_TIME)} to ${format(to, DATE_AND_TIME)}`;

const SetField = ({ label, value }: { label: string; value: string }) => (
  <span>
    <span className="font-medium text-foreground">{label}</span> was set to{" "}
    <span className="font-medium text-foreground">{value}</span>
  </span>
);

// A CREATE's changes are the values it set, shown as one entry.
const CreatedBody = ({
  item,
  creation,
}: {
  item: HistoryItem;
  creation: CreationContext;
}) => {
  const stated = new Map(item.changes.map((c) => [c.field, c.newValue]));
  const category = stated.get("category") as TicketCategory | undefined;
  const priority = stated.get("priority") as Priority | undefined;

  const generatedParts: string[] = [];
  if (creation.advisoryTitle) {
    generatedParts.push(
      `advisory ${creation.advisoryTitle}${creation.displayId ? ` (${creation.displayId})` : ""}`,
    );
  }
  if (item.source === "INTEGRATION" && creation.externalId) {
    generatedParts.push(
      `${item.integrationName} record ${creation.externalId}`,
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <span className="text-foreground">
        Created this work order
        {item.source === "EMAIL" ? " from an email" : ""}
      </span>
      {generatedParts.length > 0 && (
        <span className="text-xs">
          Generated from {generatedParts.join(" · ")}
        </span>
      )}
      {category && category in categoryLabels && (
        <SetField label="Category" value={categoryLabels[category]} />
      )}
      {priority && priority in priorityConfig && (
        <SetField label="Priority" value={priorityConfig[priority].label} />
      )}
    </div>
  );
};

const ticketFieldRenderers: FieldRenderers = {
  status: {
    label: "Status",
    render: (value) => <StatusChip status={value as TicketStatus} />,
  },
  category: {
    label: "Category",
    render: (value) => (
      <Badge variant="outline">{categoryLabels[value as TicketCategory]}</Badge>
    ),
  },
  priority: priorityFieldRenderer,
};

// How each set names its members being attached and detached.
const setVerbs: Record<
  string,
  { added: string; removed: string; render: (label: string) => ReactNode }
> = {
  departments: {
    added: "added",
    removed: "removed",
    render: (label) => <Badge variant="outline">{label}</Badge>,
  },
  assets: {
    added: "attached asset",
    removed: "detached asset",
    render: (label) => (
      <span className="font-medium font-mono text-xs">{label}</span>
    ),
  },
  children: {
    added: "attached sub-ticket",
    removed: "detached sub-ticket",
    render: (label) => <span className="font-medium">{label}</span>,
  },
  links: {
    added: "linked related ticket",
    removed: "unlinked related ticket",
    render: (label) => <span className="font-medium">{label}</span>,
  },
};

const SetChangeBody = ({
  field,
  changes,
  reason,
}: {
  field: string;
  changes: Change[];
  reason: string | null;
}) => {
  const verbs = setVerbs[field];
  // newValue only means attached, and oldValue only detached.
  const added = changes.flatMap((c) => (c.newValue as Labeled | null) ?? []);
  const removed = changes.flatMap((c) => (c.oldValue as Labeled | null) ?? []);
  const members = (labeled: Labeled[]) =>
    labeled.map(({ id, label }, i) => (
      <span key={id}>
        {i > 0 && ", "}
        {verbs.render(label)}
      </span>
    ));
  return (
    <>
      {added.length > 0 && (
        <>
          {verbs.added} {members(added)}
        </>
      )}
      {added.length > 0 && removed.length > 0 && " · "}
      {removed.length > 0 && (
        <>
          {verbs.removed} {members(removed)}
        </>
      )}
      {field === "links" && reason && (
        <span className="text-muted-foreground"> — {reason}</span>
      )}
    </>
  );
};

// One write's change to one column.
const renderColumnChange = (
  change: Change,
  item: HistoryItem,
): ReactNode | null => {
  const { field, oldValue, newValue } = change;
  switch (field) {
    case "status":
    case "category":
    case "priority":
      return (
        <FieldValueChange
          field={field}
          from={oldValue as string | null}
          to={newValue as string}
          note={
            item.reason === ALL_CHILD_TICKETS_DONE
              ? "All of its sub-tickets are done."
              : null
          }
          renderers={ticketFieldRenderers}
        />
      );
    case "assigneeId": {
      const from = labelOf(oldValue);
      const to = labelOf(newValue);
      if (!from && to) return <>assigned {to}</>;
      if (from && !to) return <>unassigned {from}</>;
      if (from && to)
        return (
          <>
            reassigned from {from} to {to}
          </>
        );
      return "changed assignee";
    }
    case "scheduledAt": {
      const from = dateOf(oldValue);
      const to = dateOf(newValue);
      if (!from && to) return <>scheduled for {format(to, DATE_AND_TIME)}</>;
      if (from && !to) return "cleared the scheduled time";
      if (from && to) return `rescheduled ${timeChange(from, to)}`;
      return "changed the scheduled time";
    }
    case "scheduledEndTime": {
      const from = dateOf(oldValue);
      const to = dateOf(newValue);
      // An end that moved by as much as the start is part of one reschedule,
      // and the start's entry already shows it.
      const start = item.changes.find((c) => c.field === "scheduledAt");
      const startFrom = dateOf(start?.oldValue);
      const startTo = dateOf(start?.newValue);
      if (
        from &&
        to &&
        startFrom &&
        startTo &&
        to.getTime() - from.getTime() ===
          startTo.getTime() - startFrom.getTime()
      ) {
        return null;
      }
      if (!from && to)
        return <>set the end time to {format(to, DATE_AND_TIME)}</>;
      if (from && !to) return "cleared the end time";
      if (from && to) return `changed the end time ${timeChange(from, to)}`;
      return "changed the end time";
    }
    case "summary":
      return "edited the summary";
    case "body": {
      const action =
        !oldValue && newValue
          ? "added"
          : oldValue && !newValue
            ? "removed"
            : "edited";
      return <>{action} the description</>;
    }
    default:
      return <>changed {field}</>;
  }
};

// The members of a set that one write changed share an entry.
const renderFieldChange = (
  field: string,
  changes: Change[],
  item: HistoryItem,
): ReactNode | null =>
  field in setVerbs ? (
    <SetChangeBody field={field} changes={changes} reason={item.reason} />
  ) : (
    renderColumnChange(changes[0], item)
  );

const SAME_WRITE_MS = 1000;

/**
 * The PATCHes that approving a reschedule wrote. The request's own entry shows
 * them, so they are hidden. A PATCH matches when the approver wrote it, it set
 * the proposed time, and it was written with the decision. A missed match
 * shows both entries, which is still correct.
 */
const approvalPatches = (
  history: HistoryItem[],
  requests: Reschedule[],
): Set<string> => {
  const matched = new Set<string>();
  for (const request of requests) {
    if (request.status !== "APPROVED" || !request.decidedAt) continue;
    const proposed = new Date(request.proposedAt).toISOString();
    const decidedAt = new Date(request.decidedAt).getTime();
    const patch = history.find(
      (item) =>
        item.kind === "PATCH" &&
        !matched.has(item.id) &&
        item.actor !== null &&
        item.actor.id === request.decidedBy?.id &&
        item.changes.some(
          (c) =>
            c.field === "scheduledAt" &&
            c.newValue === proposed &&
            Math.abs(new Date(c.changedAt).getTime() - decidedAt) <
              SAME_WRITE_MS,
        ),
    );
    if (patch) matched.add(patch.id);
  }
  return matched;
};

/** One entry for a CREATE, and otherwise one per field of each write. */
const writeEntries = (
  item: HistoryItem,
  creation: CreationContext,
): TimelineEntry[] => {
  const actor = actorFromObservation(item);
  const createdAt = new Date(item.changes[0].changedAt);
  if (item.kind === "CREATE") {
    return [
      {
        id: `h-${item.id}`,
        kind: "Activity: created",
        createdAt,
        actor,
        body: <CreatedBody item={item} creation={creation} />,
      },
    ];
  }

  const byField = new Map<string, Change[]>();
  for (const change of item.changes) {
    byField.set(change.field, [...(byField.get(change.field) ?? []), change]);
  }
  return [...byField].flatMap(([field, changes]) => {
    const body = renderFieldChange(field, changes, item);
    if (body === null) return [];
    return {
      id: `h-${item.id}-${field}`,
      kind: `Activity: ${field}`,
      createdAt,
      actor,
      body,
    };
  });
};

const deletedUser: TimelineActor = { name: "Deleted user", isAgent: false };

const rescheduleEntries = (request: Reschedule): TimelineEntry[] => {
  const to = formatSlot(request.proposedAt);
  const requested: TimelineEntry = {
    id: `r-${request.id}`,
    kind: "Activity: reschedule requested",
    createdAt: new Date(request.createdAt),
    actor: actorFromUser(request.requestedBy),
    body: (
      <>
        Requested a reschedule to {to}
        {request.reason && (
          <span className="text-muted-foreground"> — {request.reason}</span>
        )}
      </>
    ),
  };
  if (request.status === "PENDING" || !request.decidedAt) return [requested];

  const decided = (body: ReactNode): TimelineEntry => ({
    id: `r-${request.id}-decided`,
    kind: `Activity: reschedule ${request.status.toLowerCase()}`,
    createdAt: new Date(request.decidedAt as Date),
    actor: request.decidedBy ? actorFromUser(request.decidedBy) : deletedUser,
    body,
  });
  switch (request.status) {
    case "APPROVED":
      return [
        requested,
        decided(
          <>
            Reschedule approved in VIPER. Moved to {to}, asked for by{" "}
            {request.requestedBy.name}.
          </>,
        ),
      ];
    case "DECLINED":
      return [
        requested,
        decided(
          <>
            Reschedule declined in VIPER.
            {request.decisionReason ? ` ${request.decisionReason}` : null}
          </>,
        ),
      ];
    case "CANCELLED":
      return [
        requested,
        decided(
          <>
            Cancelled the reschedule request to {to}
            {request.decisionReason && (
              <span className="text-muted-foreground">
                {" "}
                — {request.decisionReason}
              </span>
            )}
          </>,
        ),
      ];
  }
};

/** The ticket's history and reschedule requests, as timeline entries. */
export const historyEntries = ({
  history,
  rescheduleRequests,
  creation,
}: {
  history: HistoryItem[];
  rescheduleRequests: Reschedule[];
  creation: CreationContext;
}): TimelineEntry[] => {
  const hidden = approvalPatches(history, rescheduleRequests);
  // Newest first: one write's entries share a time, and the timeline keeps the
  // order of entries with the same time.
  return [
    ...[...history]
      .reverse()
      .filter((item) => !hidden.has(item.id))
      .flatMap((item) => writeEntries(item, creation)),
    ...rescheduleRequests.flatMap(rescheduleEntries),
  ];
};

const CommentBody = ({ comment }: { comment: Comment }) => (
  <div className="flex flex-col gap-1">
    {comment.author.department && (
      <Badge
        variant="outline"
        className={`w-fit ${getChipClass(comment.author.department.color)}`}
      >
        {comment.author.department.name}
      </Badge>
    )}
    <p className="whitespace-pre-wrap text-foreground">{comment.body}</p>
  </div>
);

export const commentEntry = (comment: Comment): TimelineEntry => ({
  id: `c-${comment.id}`,
  kind: "Comment",
  createdAt: new Date(comment.createdAt),
  actor: actorFromUser(comment.author),
  body: <CommentBody comment={comment} />,
});

export const TicketActivityTimeline = ({
  ticketId,
  comments,
  ...writes
}: {
  ticketId: string;
  comments: Comment[];
  history: HistoryItem[];
  rescheduleRequests: Reschedule[];
  creation: CreationContext;
}) => {
  const entries = [...historyEntries(writes), ...comments.map(commentEntry)];

  return (
    <ActivityTimeline
      entries={entries}
      composer={<AddCommentForm ticketId={ticketId} />}
    />
  );
};
