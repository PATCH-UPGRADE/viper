"use client";

import { useAtom } from "jotai";
import { CheckIcon, CircleAlertIcon, GripVerticalIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { SourceLink } from "@/components/sources";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn, plural } from "@/lib/utils";
import {
  type AssetSourceView,
  type MatrixCell,
  type MatrixRow,
  rowDiffers,
  sourceStatusText,
} from "../../provenance";
import {
  FieldSourceLine,
  ProvenanceLoadError,
  SourceIcon,
  shortAgo,
  sourceOrderAtom,
} from "./provenance-parts";

/** A stable empty order, so the memo below doesn't rerun every render. */
const NO_ORDER: string[] = [];

// ============================================================================
// Cells
// ============================================================================

function SourceLinks({ links }: { links: AssetSourceView["links"] }) {
  if (links.length === 0) return null;
  return (
    <div className="mt-0.5 flex gap-2.5 font-normal">
      {links.map((link) => (
        <SourceLink key={link.href} link={link} />
      ))}
    </div>
  );
}

const cellTip = (cell: MatrixCell) => {
  if (cell.derived) return "Follows this source's Product.";
  const since = `Reported since ${shortAgo(cell.since)}.`;
  if (!cell.differs) return since;
  return cell.applied
    ? `${since} A newer value replaced it.`
    : `${since} This report never changed the asset.`;
};

function Cell({ cell }: { cell: MatrixCell | undefined }) {
  if (!cell) {
    return (
      <td className="border-b border-l px-3 py-2.5 align-top text-muted-foreground">
        <span aria-hidden>—</span>
        <span className="sr-only">Said nothing about this field</span>
      </td>
    );
  }
  return (
    <td
      className={cn(
        "border-b border-l px-3 py-2.5 align-top",
        cell.differs && "bg-amber-50 dark:bg-amber-950/30",
      )}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          {/* Focusable, so keyboard users get the tooltip too. */}
          <div
            // biome-ignore lint/a11y/noNoninteractiveTabindex: it opens a tooltip
            tabIndex={0}
            className="flex min-w-0 gap-1.5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            {cell.differs && (
              <>
                <span className="sr-only">Differs from current: </span>
                <CircleAlertIcon
                  aria-hidden
                  className="mt-0.5 size-3.5 shrink-0 text-amber-700 dark:text-amber-400"
                />
              </>
            )}
            {cell.setsCurrent && (
              <>
                <span className="sr-only">Set the current value: </span>
                <CheckIcon
                  aria-hidden
                  strokeWidth={3}
                  className="mt-0.5 size-3.5 shrink-0 text-green-600"
                />
              </>
            )}
            <div className="min-w-0 break-words">
              {cell.text ?? (
                <span className="text-muted-foreground">Empty</span>
              )}
              {cell.via && (
                <div className="mt-0.5 text-xs text-muted-foreground">
                  {cell.via}
                </div>
              )}
            </div>
          </div>
        </TooltipTrigger>
        <TooltipContent>{cellTip(cell)}</TooltipContent>
      </Tooltip>
    </td>
  );
}

function CurrentCell({ row }: { row: MatrixRow }) {
  return (
    <td className="z-10 w-[180px] min-w-[180px] max-w-[180px] border-r-2 border-b bg-background px-3 py-2.5 align-top sm:sticky sm:left-[130px]">
      <div className="break-words font-medium">
        {row.currentText ?? <span className="text-muted-foreground">—</span>}
      </div>
      <FieldSourceLine
        setter={row.setter}
        fallback={row.isDefault ? "Column default" : undefined}
      />
    </td>
  );
}

// ============================================================================
// Table
// ============================================================================

/**
 * Every tracked field of the asset against what each source says about it.
 * Source columns can be dragged, or moved with the arrow keys on their grip.
 * The Field and Current columns stay pinned while the sources scroll, except
 * on a narrow screen, where together they would leave the sources no room.
 */
export function AssetSourcesTab({
  assetId,
  sources,
  rows,
  onRetry,
}: {
  assetId: string;
  /** Undefined while they load. */
  sources: AssetSourceView[] | undefined;
  rows: MatrixRow[] | undefined;
  /** Set when they failed to load. */
  onRetry?: () => void;
}) {
  const [orders, setOrders] = useAtom(sourceOrderAtom);
  const order = orders[assetId] ?? NO_ORDER;
  const setOrder = (keys: string[]) =>
    setOrders((all) => ({ ...all, [assetId]: keys }));
  const [diffOnly, setDiffOnly] = useState(false);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dropKey, setDropKey] = useState<string | null>(null);

  const ordered = useMemo(() => {
    const list = sources ?? [];
    const rank = (s: AssetSourceView) => {
      const i = order.indexOf(s.key);
      return i === -1 ? order.length + list.indexOf(s) : i;
    };
    return [...list].sort((a, b) => rank(a) - rank(b));
  }, [sources, order]);

  if ((!sources || !rows) && onRetry) {
    return <ProvenanceLoadError what="sources" onRetry={onRetry} />;
  }
  if (!sources || !rows) {
    return (
      <output aria-label="Loading sources" className="flex flex-col gap-3">
        <Skeleton className="h-6 w-72" />
        <Skeleton className="h-72 w-full" />
      </output>
    );
  }
  if (sources.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No source has said anything about this asset.
      </p>
    );
  }

  const differenceCount = rows.filter(rowDiffers).length;
  const visibleRows = diffOnly ? rows.filter(rowDiffers) : rows;

  const move = (key: string, toIndex: number) => {
    const keys = ordered.map((s) => s.key).filter((k) => k !== key);
    keys.splice(Math.max(0, Math.min(keys.length, toIndex)), 0, key);
    setOrder(keys);
  };
  // The dragged column takes the target's place: after it when dragged
  // right, before it when dragged left. The drop line is drawn on that side.
  const dragIndex = ordered.findIndex((s) => s.key === dragKey);
  const dropOn = (targetKey: string) => {
    if (dragKey && dragKey !== targetKey) {
      move(
        dragKey,
        ordered.findIndex((s) => s.key === targetKey),
      );
    }
    setDragKey(null);
    setDropKey(null);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
        <span className="font-medium">
          {sources.length} {plural("source", sources.length)} ·{" "}
          {differenceCount} {plural("field", differenceCount)} with differences
        </span>
        <div
          aria-hidden
          className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-xs text-muted-foreground"
        >
          <span className="inline-flex items-center gap-1">
            <CheckIcon strokeWidth={3} className="size-3.5 text-green-600" />
            Set current value
          </span>
          <span className="inline-flex items-center gap-1">
            <CircleAlertIcon className="size-3.5 text-amber-700 dark:text-amber-400" />
            Differs from current
          </span>
          <span className="inline-flex items-center gap-1">
            <b>—</b> Source says nothing
          </span>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Checkbox
            id="asset-sources-diff-only"
            checked={diffOnly}
            onCheckedChange={(checked) => setDiffOnly(checked === true)}
          />
          <Label
            htmlFor="asset-sources-diff-only"
            className="text-sm font-normal"
          >
            Differences only
          </Label>
        </div>
      </div>

      <div className="max-h-[calc(100svh-260px)] overflow-auto rounded-md border">
        <table
          aria-label="Fields reported by each source"
          className="w-full border-separate border-spacing-0 text-[13px] leading-[18px]"
        >
          <thead>
            <tr>
              <th
                scope="col"
                className="sticky top-0 z-30 w-[130px] min-w-[130px] max-w-[130px] border-b bg-muted px-3 py-2.5 text-left align-top font-medium sm:left-0"
              >
                Field
              </th>
              <th
                scope="col"
                className="sticky top-0 z-30 w-[180px] min-w-[180px] max-w-[180px] border-r-2 border-b bg-muted px-3 py-2.5 text-left align-top font-medium sm:left-[130px]"
              >
                Current
              </th>
              {ordered.map((s, i) => (
                <th
                  key={s.key}
                  scope="col"
                  draggable
                  onDragStart={(e) => {
                    setDragKey(s.key);
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", s.key);
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (dropKey !== s.key) setDropKey(s.key);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    dropOn(s.key);
                  }}
                  onDragEnd={() => {
                    setDragKey(null);
                    setDropKey(null);
                  }}
                  className={cn(
                    "sticky top-0 z-20 w-[210px] min-w-[210px] cursor-grab border-b bg-muted px-3 py-2.5 text-left align-top font-medium",
                    i > 0 && "border-l",
                    dragKey === s.key && "opacity-45",
                    dropKey === s.key &&
                      dragKey !== s.key &&
                      (dragIndex < i
                        ? "shadow-[inset_-3px_0_0_var(--primary)]"
                        : "shadow-[inset_3px_0_0_var(--primary)]"),
                  )}
                >
                  <div className="flex items-start gap-1">
                    <button
                      type="button"
                      aria-label={`Move the ${s.label} column. Use the left and right arrow keys.`}
                      className="-ml-1.5 mt-px inline-flex cursor-grab rounded-sm p-px text-muted-foreground hover:bg-accent"
                      onKeyDown={(e) => {
                        if (e.key === "ArrowLeft") {
                          e.preventDefault();
                          move(s.key, i - 1);
                        }
                        if (e.key === "ArrowRight") {
                          e.preventDefault();
                          move(s.key, i + 1);
                        }
                      }}
                    >
                      <GripVerticalIcon className="size-3.5" />
                    </button>
                    <div className="min-w-0">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <div className="flex min-w-0 items-center gap-1.5 font-semibold">
                            <SourceIcon source={s.source} />
                            <span className="line-clamp-2 break-words">
                              {s.label}
                            </span>
                          </div>
                        </TooltipTrigger>
                        <TooltipContent>
                          {s.label} · {s.typeLabel}
                        </TooltipContent>
                      </Tooltip>
                      <div className="mt-0.5 text-xs font-normal text-muted-foreground">
                        {sourceStatusText(s, shortAgo)}
                      </div>
                      <SourceLinks links={s.links} />
                    </div>
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.length === 0 && (
              <tr>
                <td
                  colSpan={ordered.length + 2}
                  className="p-6 text-center text-muted-foreground"
                >
                  All sources agree with the current values.
                </td>
              </tr>
            )}
            {visibleRows.map((row) => (
              <tr key={row.field}>
                <th
                  scope="row"
                  className="z-10 w-[130px] min-w-[130px] max-w-[130px] border-b bg-background px-3 py-2.5 text-left align-top font-medium sm:sticky sm:left-0"
                >
                  {row.label}
                  {row.derived && (
                    <div className="mt-0.5 text-xs font-normal text-muted-foreground">
                      From Product
                    </div>
                  )}
                </th>
                <CurrentCell row={row} />
                {ordered.map((s) => (
                  <Cell key={s.key} cell={row.cells[s.key]} />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
