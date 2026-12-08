"use client";

import {
  BadgeCheckIcon,
  BotIcon,
  CalendarIcon,
  ExternalLinkIcon,
  UserIcon,
} from "lucide-react";
import Link from "next/link";
import type React from "react";
import { PriorityBadge } from "@/components/priority-badge";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { getChipClass } from "@/features/tag-colors/palette";
import { formatDate, formatScheduled, relativeTime } from "@/lib/date-utils";
import { effectiveTicketField, type TicketDetail } from "../../types";
import {
  CategoryChip,
  FromParentHint,
  StatusChip,
  useReadOnly,
} from "./shared";

const FieldLabel = ({ children }: { children: React.ReactNode }) => (
  <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
    {children}
  </span>
);

const MetaField = ({
  label,
  fromParent = false,
  children,
}: {
  label: string;
  fromParent?: boolean;
  children: React.ReactNode;
}) => (
  <div className="flex flex-col gap-1.5">
    <FieldLabel>{label}</FieldLabel>
    <div className="text-sm">{children}</div>
    {fromParent && <FromParentHint />}
  </div>
);

const SourceHeader = ({ data }: { data: TicketDetail }) => {
  const readOnly = useReadOnly();
  const mapping = data.externalMapping;
  const source = data.sourceLinks[0]?.sourceRecord;
  const sourceLabel = effectiveTicketField(data, "sourceLabel");
  const label = sourceLabel.value ?? mapping?.integration.name;
  const externalRef = mapping?.externalId ?? source?.externalId;

  // `webUrl` is filled in on read by the platform module that owns the mapping,
  // so the link never needs a stored URL or a per-platform branch here.
  const referenceUrl = mapping?.webUrl ?? null;

  // A manually created work order has no source. Do not render the block.
  if (!label && !externalRef) return null;

  return (
    <div className="flex flex-col gap-1.5">
      <FieldLabel>Source</FieldLabel>
      <div className="flex items-center gap-3 rounded-lg border bg-muted/60 px-3 py-2.5">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-blue-50 text-blue-600 dark:bg-blue-950/50 dark:text-blue-400">
          <BadgeCheckIcon className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">{label}</p>
          {sourceLabel.inherited && (
            <p>
              <FromParentHint />
            </p>
          )}
          {mapping?.lastSynced && (
            <p className="text-xs text-muted-foreground">
              Last synced {relativeTime(mapping.lastSynced)}
            </p>
          )}
        </div>
        {externalRef &&
          referenceUrl &&
          (readOnly ? (
            <span className="shrink-0 font-mono text-xs text-muted-foreground">
              {externalRef}
            </span>
          ) : (
            <Link
              href={referenceUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex shrink-0 items-center gap-1.5 rounded-md border bg-background px-2.5 py-1 font-mono text-xs hover:bg-muted"
            >
              {externalRef}
              <ExternalLinkIcon className="size-3.5 text-muted-foreground" />
            </Link>
          ))}
      </div>
    </div>
  );
};

const CreatedFooter = ({ data }: { data: TicketDetail }) => {
  const readOnly = useReadOnly();
  // An integration work order belongs to the automation. Do not show its
  // creator, if it has one.
  const fromAutomation =
    !!effectiveTicketField(data, "sourceLabel").value ||
    data.externalMapping !== null ||
    data.sourceLinks.length > 0;
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 border-t pt-3 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-1">
        Created by{" "}
        {fromAutomation || !data.creator ? (
          <span className="inline-flex items-center gap-1">
            <BotIcon className="size-3.5" />
            VIPER Automation
          </span>
        ) : (
          data.creator.name
        )}
      </span>
      <span>·</span>
      <span>{formatDate(data.createdAt)}</span>
      {data.notification && (
        <>
          <span>·</span>
          <span>from</span>
          {readOnly ? (
            <span className="font-medium text-foreground">
              {data.notification.title ?? "advisory"}
            </span>
          ) : (
            <Link
              href={`/inbox/${data.notification.id}`}
              className="font-medium text-foreground hover:underline"
            >
              {data.notification.title ?? "advisory"}
            </Link>
          )}
        </>
      )}
    </div>
  );
};

export const OverviewCard = ({ data }: { data: TicketDetail }) => {
  const priority = effectiveTicketField(data, "priority");
  const scheduledAt = effectiveTicketField(data, "scheduledAt");
  const category = effectiveTicketField(data, "category");
  return (
    <Card className="flex flex-col gap-5 p-5">
      <SourceHeader data={data} />

      <div className="grid grid-cols-1 gap-x-6 gap-y-5 sm:grid-cols-2 lg:grid-cols-3">
        <MetaField label="Priority" fromParent={priority.inherited}>
          {priority.value ? (
            <PriorityBadge priority={priority.value} />
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </MetaField>

        <MetaField label="Assignee">
          <div className="flex items-center gap-1.5">
            <UserIcon className="size-3.5 text-muted-foreground" />
            <span>{data.assignee?.name ?? "Unassigned"}</span>
            {data.assignee?.department && (
              <span className="text-muted-foreground">
                · {data.assignee.department.name}
              </span>
            )}
          </div>
        </MetaField>

        <MetaField label="Departments">
          {data.departments.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {data.departments.map((d) => (
                <Badge
                  key={d.id}
                  variant="outline"
                  className={getChipClass(d.color)}
                >
                  {d.name}
                </Badge>
              ))}
            </div>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </MetaField>

        <MetaField label="Scheduled for" fromParent={scheduledAt.inherited}>
          <div className="flex items-center gap-1.5">
            <CalendarIcon className="size-3.5 text-muted-foreground" />
            {formatScheduled(scheduledAt.value) ?? "—"}
          </div>
        </MetaField>

        <MetaField label="Scheduled end">
          {formatScheduled(data.scheduledEndTime) ?? "—"}
        </MetaField>

        <MetaField label="Category" fromParent={category.inherited}>
          <CategoryChip category={category.value} />
        </MetaField>

        <MetaField label="Status">
          <StatusChip status={data.status} />
        </MetaField>
      </div>

      <CreatedFooter data={data} />
    </Card>
  );
};
