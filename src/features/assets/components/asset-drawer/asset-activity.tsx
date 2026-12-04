"use client";

import { useMemo, useState } from "react";
import {
  ActivityTimelineBody,
  actorFromObservation,
  type TimelineEntry,
} from "@/components/activity-timeline";
import { CollapsibleSectionCard } from "@/components/collapsible-section-card";
import {
  ChangeNote,
  type FieldRenderers,
  FieldValueChange,
  plainFieldRenderer,
} from "@/components/field-change";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { HistoryItem } from "@/lib/provenance/read";
import { plural } from "@/lib/utils";
import {
  type ActivityEntry,
  type AssetSourceView,
  displayAssetValue,
  TRACKED_ASSET_FIELDS,
  type TrackedAssetField,
} from "../../provenance";
import { ProvenanceLoadError } from "./provenance-parts";

/** Newest events shown at first, and added by each "Load more". */
const ACTIVITY_PAGE_SIZE = 5;
const ALL = "all";

type Change = HistoryItem["changes"][number];

// Identifiers are set in a monospace font, as the overview shows them.
const MONO_FIELDS = new Set<TrackedAssetField>([
  "serialNumber",
  "hostname",
  "ip",
  "macAddress",
]);

const assetFieldRenderers: FieldRenderers = Object.fromEntries(
  TRACKED_ASSET_FIELDS.map(({ field, label }) => [
    field,
    plainFieldRenderer(label, { mono: MONO_FIELDS.has(field) }),
  ]),
);

const Changes = ({ changes }: { changes: Change[] }) => (
  <div className="mt-0.5 flex flex-col gap-1">
    {changes.map((change) => (
      <FieldValueChange
        key={change.field}
        field={change.field}
        from={displayAssetValue(change.field, change.oldValue)}
        to={displayAssetValue(change.field, change.newValue)}
        renderers={assetFieldRenderers}
      />
    ))}
  </div>
);

/**
 * One write, with every field it changed. A CREATE folds its fields away,
 * unless the timeline is narrowed to one field. One write gives every field
 * the same reason, so it is shown once.
 */
function WriteBody({
  item,
  changes,
  fieldFiltered,
}: {
  item: HistoryItem;
  changes: Change[];
  fieldFiltered: boolean;
}) {
  return (
    <>
      {item.kind === "CREATE" && !fieldFiltered ? (
        <details>
          <summary className="cursor-pointer text-foreground">
            Created this asset with {changes.length}{" "}
            {plural("field", changes.length)}
          </summary>
          <div className="mt-1.5 pl-0.5">
            <Changes changes={changes} />
          </div>
        </details>
      ) : (
        <Changes changes={changes} />
      )}
      {item.reason && <ChangeNote className="mt-1">{item.reason}</ChangeNote>}
    </>
  );
}

/**
 * The asset's field changes over time, on the same timeline as work order and
 * notification activity. It starts collapsed, at the bottom of the overview,
 * and can be narrowed to one field or one source.
 */
export function AssetActivitySection({
  entries,
  sources,
  onRetry,
}: {
  entries: ActivityEntry[] | undefined;
  sources: AssetSourceView[] | undefined;
  /** Set when the activity failed to load. */
  onRetry?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [field, setField] = useState(ALL);
  const [source, setSource] = useState(ALL);

  const timeline = useMemo<TimelineEntry[]>(
    () =>
      (entries ?? [])
        .filter((entry) => source === ALL || entry.sourceKey === source)
        .flatMap(({ item }) => {
          const changes =
            field === ALL
              ? item.changes
              : item.changes.filter((c) => c.field === field);
          if (changes.length === 0) return [];
          return {
            id: item.id,
            kind:
              item.kind === "CREATE"
                ? "Activity: created"
                : "Activity: changed",
            createdAt: new Date(item.observedAt),
            actor: actorFromObservation(item),
            body: (
              <WriteBody
                item={item}
                changes={changes}
                fieldFiltered={field !== ALL}
              />
            ),
          };
        }),
    [entries, field, source],
  );

  const filters = (
    <div className="flex flex-wrap gap-2 pb-2 sm:pb-0">
      <Select value={field} onValueChange={setField}>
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
      <Select value={source} onValueChange={setSource}>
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
  );

  const count = timeline.length;

  return (
    <CollapsibleSectionCard
      title="Activity"
      meta={entries ? `${count} ${plural("event", count)}` : undefined}
      open={open}
      onOpenChange={setOpen}
      action={open && filters}
    >
      {entries ? (
        <ActivityTimelineBody
          // A new filter starts the paging over.
          key={`${field}:${source}`}
          entries={timeline}
          pageSize={ACTIVITY_PAGE_SIZE}
          empty={
            entries.length === 0
              ? "No activity yet."
              : "No activity matches these filters."
          }
        />
      ) : onRetry ? (
        <ProvenanceLoadError what="activity" onRetry={onRetry} />
      ) : (
        <p className="text-sm text-muted-foreground">Loading activity…</p>
      )}
    </CollapsibleSectionCard>
  );
}
