"use client";

import { EllipsisIcon, PlugIcon } from "lucide-react";
import { useMemo, useState } from "react";
import {
  ActorAvatar,
  actorFromObservation,
} from "@/components/activity-timeline";
import { FieldChange } from "@/components/field-change";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  CollapsibleCard,
  CollapsibleCardContent,
  CollapsibleCardTrigger,
} from "@/components/ui/collapsible-card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { formatScheduled } from "@/lib/date-utils";
import type { HistoryItem } from "@/lib/provenance/read";
import {
  type ActivityEntry,
  ASSET_FIELD_LABELS,
  type AssetSourceView,
  displayAssetValue,
  TRACKED_ASSET_FIELDS,
} from "../../provenance";

/** Newest events shown at first, and added by each "Load more". */
const ACTIVITY_PAGE_SIZE = 5;
const ALL = "all";

type Change = HistoryItem["changes"][number];

const SOURCE_TAGS: Partial<Record<HistoryItem["source"], string>> = {
  AUTOMATION: "AI Agent",
  EMAIL: "AI Agent",
  INTEGRATION: "Integration",
  API_CLIENT: "API",
};

const Value = ({ field, value }: { field: string; value: unknown }) => {
  const text = displayAssetValue(field, value);
  return text ? (
    <span className="break-words font-medium text-foreground">{text}</span>
  ) : (
    <span>None</span>
  );
};

const ChangeLine = ({ change }: { change: Change }) => (
  <FieldChange
    label={ASSET_FIELD_LABELS[change.field] ?? change.field}
    from={
      change.oldValue != null ? (
        <Value field={change.field} value={change.oldValue} />
      ) : undefined
    }
    to={<Value field={change.field} value={change.newValue} />}
  />
);

const Changes = ({ changes }: { changes: Change[] }) => (
  <div className="mt-0.5 flex flex-col gap-1">
    {changes.map((change) => (
      <ChangeLine key={change.field} change={change} />
    ))}
  </div>
);

const TimelineLine = ({ dashed }: { dashed?: boolean }) => (
  <span
    aria-hidden
    className={
      dashed
        ? "-bottom-4 -translate-x-1/2 absolute top-8 left-4 w-0 border-l border-dashed border-muted-foreground/50"
        : "-bottom-4 -translate-x-1/2 absolute top-8 left-4 w-px bg-border"
    }
  />
);

function WriterAvatar({ item }: { item: HistoryItem }) {
  if (item.source === "INTEGRATION") {
    return (
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full border bg-secondary text-secondary-foreground">
        <PlugIcon className="size-4" />
      </span>
    );
  }
  return <ActorAvatar actor={actorFromObservation(item)} />;
}

function ActivityRow({
  item,
  changes,
  fieldFiltered,
  isLast,
}: {
  item: HistoryItem;
  changes: Change[];
  fieldFiltered: boolean;
  isLast: boolean;
}) {
  const actor = actorFromObservation(item);
  const tag = SOURCE_TAGS[item.source];
  const created = item.kind === "CREATE" && !fieldFiltered;
  return (
    <li className="relative flex items-start gap-3 text-sm">
      {!isLast && <TimelineLine />}
      <WriterAvatar item={item} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="font-semibold">{actor.name}</span>
          {tag && (
            <Badge
              variant="secondary"
              className="px-1.5 py-0 text-[10px] font-semibold uppercase tracking-wide"
            >
              {tag}
            </Badge>
          )}
          <span className="text-xs text-muted-foreground">
            {formatScheduled(item.observedAt, "·")}
          </span>
        </div>
        <div className="text-muted-foreground">
          {created ? (
            <details>
              <summary className="cursor-pointer text-foreground">
                Created this asset with {changes.length} field
                {changes.length === 1 ? "" : "s"}
              </summary>
              <div className="mt-1.5 pl-0.5">
                <Changes changes={changes} />
              </div>
            </details>
          ) : (
            <Changes changes={changes} />
          )}
          {item.reason && (
            <p className="mt-1 whitespace-pre-wrap border-l-2 pl-2.5 text-xs italic">
              {item.reason}
            </p>
          )}
        </div>
      </div>
    </li>
  );
}

/**
 * The asset's field changes over time, like work order activity. It starts
 * collapsed, at the bottom of the overview, and can be narrowed to one field
 * or one source.
 */
export function AssetActivitySection({
  entries,
  sources,
}: {
  entries: ActivityEntry[] | undefined;
  sources: AssetSourceView[] | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [field, setField] = useState(ALL);
  const [source, setSource] = useState(ALL);
  const [shown, setShown] = useState(ACTIVITY_PAGE_SIZE);

  const filtered = useMemo(
    () =>
      (entries ?? [])
        .filter((entry) => source === ALL || entry.sourceKey === source)
        .map((entry) => ({
          item: entry.item,
          changes:
            field === ALL
              ? entry.item.changes
              : entry.item.changes.filter((c) => c.field === field),
        }))
        .filter((entry) => entry.changes.length > 0),
    [entries, field, source],
  );

  const filterBy = (set: (value: string) => void) => (value: string) => {
    set(value);
    setShown(ACTIVITY_PAGE_SIZE);
  };

  // A long history shows the newest events, then a gap, then the oldest,
  // which created the asset.
  const hidden = filtered.length - shown - 1;
  const rows =
    hidden > 0 ? [...filtered.slice(0, shown), filtered.at(-1)] : filtered;

  const count = entries ? filtered.length : null;

  return (
    <CollapsibleCard open={open} onOpenChange={setOpen} className="gap-0 py-0">
      <div className="flex flex-wrap items-center gap-2 pr-5">
        <CollapsibleCardTrigger className="w-auto px-5 py-4">
          <span className="text-base font-semibold">Activity</span>
          {count !== null && (
            <span className="text-sm font-normal text-muted-foreground">
              {count} event{count === 1 ? "" : "s"}
            </span>
          )}
        </CollapsibleCardTrigger>
        {open && (
          <div className="ml-auto flex flex-wrap gap-2 pb-2 pl-5 sm:pb-0 sm:pl-0">
            <Select value={field} onValueChange={filterBy(setField)}>
              <SelectTrigger size="sm" aria-label="Filter by field">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All fields</SelectItem>
                {TRACKED_ASSET_FIELDS.map((f) => (
                  <SelectItem key={f.field} value={f.field}>
                    {f.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={source} onValueChange={filterBy(setSource)}>
              <SelectTrigger size="sm" aria-label="Filter by source">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All sources</SelectItem>
                {(sources ?? []).map((s) => (
                  <SelectItem key={s.key} value={s.key}>
                    {s.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
      </div>
      <CollapsibleCardContent className="px-5 pt-1 pb-5">
        {!entries ? (
          <p className="text-sm text-muted-foreground">Loading activity…</p>
        ) : filtered.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {entries.length === 0
              ? "No activity yet."
              : "No activity matches these filters."}
          </p>
        ) : (
          <ul className="flex flex-col gap-4">
            {rows.map((entry, index) => {
              if (!entry) return null;
              const isLast = index === rows.length - 1;
              const row = (
                <ActivityRow
                  key={entry.item.id}
                  item={entry.item}
                  changes={entry.changes}
                  fieldFiltered={field !== ALL}
                  isLast={isLast}
                />
              );
              if (hidden > 0 && index === shown) {
                return [
                  <li
                    key="gap"
                    className="relative flex items-center gap-3 text-sm"
                  >
                    <TimelineLine dashed />
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-full border border-dashed bg-background text-muted-foreground">
                      <EllipsisIcon className="size-4" />
                    </span>
                    <span className="text-muted-foreground">
                      {hidden} earlier event{hidden === 1 ? "" : "s"}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setShown((n) => n + ACTIVITY_PAGE_SIZE)}
                    >
                      Load more
                    </Button>
                  </li>,
                  row,
                ];
              }
              return row;
            })}
          </ul>
        )}
      </CollapsibleCardContent>
    </CollapsibleCard>
  );
}
