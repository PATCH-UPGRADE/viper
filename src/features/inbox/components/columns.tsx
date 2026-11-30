// TODO(VW-499): Fix changes after VW-427
"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { MailIcon, RssIcon } from "lucide-react";
import { PriorityBadge } from "@/components/priority-badge";
import { Badge } from "@/components/ui/badge";
import { SortableHeader } from "@/components/ui/data-table";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card";
import { Pill } from "@/components/ui/pill";
import { relativeTime } from "@/lib/date-utils";
import { deviceGroupMatchingLabel } from "@/lib/markdown";
import { cn } from "@/lib/utils";
import type { NotificationWithRelations, RawEmailPayload } from "../types";
import { NotificationTypeBadge } from "./notification-type-badge";

// ---------------------------------------------------------------------------
// Source display helper
// ---------------------------------------------------------------------------

function SourceDisplay({
  source,
}: {
  source: NotificationWithRelations["sourceLinks"][number]["sourceRecord"];
}) {
  const isEmail = source.channel === "Email";
  const raw = isEmail ? (source.raw as unknown as RawEmailPayload) : null;

  // An email is known by its sender. Everything else is known by the
  // integration an operator configured, which beats the bare channel name.
  const label = isEmail
    ? (raw?.data?.from ?? "Email")
    : (source.mapping?.integration.name ?? source.channel);

  return (
    <span className="flex flex-col gap-0.5">
      <span className="flex items-center gap-1 text-sm">
        {isEmail ? (
          <MailIcon className="size-3 shrink-0 text-muted-foreground" />
        ) : (
          <RssIcon className="size-3 shrink-0 text-muted-foreground" />
        )}
        <span className="truncate max-w-[200px]">{label}</span>
      </span>
      <span className="text-xs text-muted-foreground">
        {relativeTime(source.observedAt)}
      </span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Column definitions
// ---------------------------------------------------------------------------

export const notificationColumns: ColumnDef<NotificationWithRelations>[] = [
  {
    id: "priority",
    accessorKey: "priority",
    meta: { title: "Priority", headerClassName: "w-36" },
    header: ({ column }) => (
      <SortableHeader header="Priority" column={column} />
    ),
    cell: ({ row }) => {
      const { priority, priorityReasonWhy, reads } = row.original;
      const isUnread = reads.length === 0;
      const badge = priority ? (
        <PriorityBadge priority={priority} />
      ) : (
        <span className="text-muted-foreground">—</span>
      );
      return (
        <span className="flex items-center gap-1.5">
          {isUnread && (
            <span className="size-2 rounded-full bg-primary shrink-0" />
          )}
          {priorityReasonWhy ? (
            <HoverCard openDelay={200}>
              <HoverCardTrigger asChild>{badge}</HoverCardTrigger>
              <HoverCardContent className="w-72 text-sm">
                {priorityReasonWhy}
              </HoverCardContent>
            </HoverCard>
          ) : (
            badge
          )}
        </span>
      );
    },
  },

  {
    id: "summary",
    meta: { title: "Summary" },
    header: "Summary",
    cell: ({ row, table }) => {
      const { title, summary, type, createdAt, updatedAt, reads } =
        row.original;
      const displayText = title ?? summary ?? "—";
      const isUnread = reads.length === 0;
      const wrap = table.options.meta?.wrapText;
      return (
        <div className="flex flex-col gap-0.5 min-w-0">
          <p
            className={cn(
              "text-sm",
              wrap ? "whitespace-normal" : "truncate max-w-lg",
              isUnread && "font-semibold",
            )}
            title={wrap ? undefined : displayText}
          >
            {displayText}
          </p>
          <div className="flex items-center gap-1 text-xs text-muted-foreground flex-wrap">
            <NotificationTypeBadge type={type} />
            <span>•</span>
            <span>{relativeTime(createdAt)}</span>
            <span>•</span>
            <span>updated {relativeTime(updatedAt)}</span>
          </div>
        </div>
      );
    },
  },

  {
    id: "assets",
    meta: { title: "Assets" },
    header: "Assets",
    cell: ({ row }) => {
      const { deviceGroupsMatchings } = row.original;
      const visibleMatchings = deviceGroupsMatchings.flatMap((m) =>
        m.assetCount ? [{ ...m, assetCount: m.assetCount }] : [],
      );
      if (visibleMatchings.length === 0) {
        return <span className="text-muted-foreground text-sm">—</span>;
      }
      return (
        <div className="flex flex-wrap gap-1">
          {visibleMatchings.map((mapping) => {
            const label = deviceGroupMatchingLabel(mapping.deviceGroupMatching);
            const count = mapping.assetCount;
            return (
              <Pill key={mapping.id} title={label} count={count}>
                {label}
              </Pill>
            );
          })}
        </div>
      );
    },
  },

  {
    id: "sources",
    meta: { title: "Sources" },
    header: "Sources",
    cell: ({ row }) => {
      const sources = row.original.sourceLinks.map((link) => link.sourceRecord);
      if (sources.length === 0) {
        return <span className="text-muted-foreground text-sm">—</span>;
      }

      const [first, ...rest] = sources;
      return (
        <div className="flex items-center gap-1.5">
          <SourceDisplay source={first} />
          {rest.length > 0 && (
            <HoverCard openDelay={200}>
              <HoverCardTrigger asChild>
                <Badge
                  variant="secondary"
                  className="cursor-default shrink-0 text-xs self-start"
                >
                  +{rest.length}
                </Badge>
              </HoverCardTrigger>
              <HoverCardContent className="w-80 p-3">
                <div className="flex flex-col gap-2">
                  <p className="text-xs font-medium text-muted-foreground">
                    Additional sources
                  </p>
                  {rest.map((source) => {
                    const raw =
                      source.channel === "Email"
                        ? (source.raw as unknown as RawEmailPayload)
                        : null;
                    return (
                      <div
                        key={source.id}
                        className="flex items-center justify-between gap-3"
                      >
                        <span className="flex items-center gap-1 text-sm min-w-0">
                          {source.channel === "Email" && (
                            <MailIcon className="size-3 shrink-0 text-muted-foreground" />
                          )}
                          <span className="truncate">
                            {raw?.data?.from ?? source.channel}
                          </span>
                        </span>
                        <span className="text-xs text-muted-foreground shrink-0">
                          {relativeTime(source.observedAt)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </HoverCardContent>
            </HoverCard>
          )}
        </div>
      );
    },
  },
];
