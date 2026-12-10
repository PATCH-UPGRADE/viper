"use client";

import { Bot } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import {
  LoadMoreButton,
  TableErrorRow,
  TableStatusRow,
} from "@/components/paged-table";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  MoreVerticalDropdownMenu,
  type MoreVerticalMenuItem,
} from "@/components/ui/dropdown-menu";
import { QuestionTooltip } from "@/components/ui/question-tooltip";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { getAssetDisplayName } from "@/features/assets/utils";
import { usePagedRows } from "@/hooks/use-paged-rows";
import {
  deviceGroupMatchingLabel,
  matchingVersionLabel,
  parseLocation,
} from "@/lib/markdown";
import { displayName } from "@/lib/markdown/device-group";
import { cn } from "@/lib/utils";
import {
  useAffectedAssetsPage,
  useAnswerAssetVersion,
  useVersionForManufacturerProduct,
} from "../hooks/use-notifications";
import type {
  AffectedAssetGroupSummary,
  AffectedAssetsSummary,
  DirectAssetGroupSummary,
  MatchingAssetGroupSummary,
  NotificationDetailWithRelations,
  ResolvedDeviceGroupAsset,
} from "../types";
import DropdownCell from "./DropdownCell";
import { UnlinkMatchDialog, type UnlinkTarget } from "./unlink-match-dialog";

const PAGE_SIZE = 10;

export type Bucket = keyof AffectedAssetsSummary;

// Key buckets by IssueStatu  s
export const BUCKET_META: Record<
  Bucket,
  { title: string; description: string; accent: string }
> = {
  AFFECTED: {
    title: "Needs Attention",
    description: "Assets affected by a vulnerability.",
    accent: "border-l-red-500",
  },
  UNDER_INVESTIGATION: {
    title: "Needs Information",
    description: "Assets under investigation for a vulnerability.",
    accent: "border-l-yellow-500",
  },
  NOT_AFFECTED: {
    title: "Needs Confirmation",
    description: "Assets assessed as not affected.",
    accent: "border-l-green-500",
  },
  NO_ISSUES: {
    title: "Not Yet Triaged",
    description: "Assets with no triage decision yet.",
    accent: "muted-foreground",
  },
};

/** Bucket order for both surfaces. */
export const BUCKET_ORDER = [
  "AFFECTED",
  "UNDER_INVESTIGATION",
  "NOT_AFFECTED",
  "NO_ISSUES",
] as const satisfies readonly Bucket[];

/** The first bucket that has any groups — what the outer accordion opens to. */
export function firstNonEmptyBucket(
  affectedAssets: AffectedAssetsSummary,
  buckets: readonly Bucket[] = BUCKET_ORDER,
): Bucket | undefined {
  return buckets.find((b) => affectedAssets[b].length > 0);
}

// ---------------------------------------------------------------------------
// Asset tables — the shared rows, then one table per kind of group
// ---------------------------------------------------------------------------

/**
 * `full` is the Affected Assets tab (every column); `compact` is the Respond
 * tab's narrow left column — asset, location, and the still-editable version.
 */
export type AssetTableVariant = "full" | "compact";

type AssetColumn<A> = {
  head: string;
  cell: (asset: A) => ReactNode;
  fullOnly: boolean;
  cellClassName?: string;
  headClassName?: string;
};

function AssetRowsTable<A extends ResolvedDeviceGroupAsset>({
  rows,
  manufacturerId,
  productId,
  suggestedVersion = null,
  variant,
  rowMenuItems,
  statusRows,
}: {
  rows: A[];
  manufacturerId: string | null;
  productId: string | null;
  /** The version to offer first, when one rule covers every row. */
  suggestedVersion?: string | null;
  variant: AssetTableVariant;
  rowMenuItems?: (asset: A) => MoreVerticalMenuItem[];
  /** The loading and error rows of a table that pages its rows. */
  statusRows?: (columnCount: number) => ReactNode;
}) {
  // TODO: confrim if there are unnecessary api calls where DGM with same manufacturer/product
  // appears in both AFFECTED and NOT_AFFECTED, or two DGM with same manufacturer/product both
  // AFFECTED but with different version range. If so, make it more efficient by
  // https://github.com/PATCH-UPGRADE/viper/pull/171#discussion_r3631431484
  const { data: knownVersions } = useVersionForManufacturerProduct({
    manufacturerId: manufacturerId ?? "",
    productId: productId ?? "",
  });

  const options = useMemo(() => {
    const names = (knownVersions ?? []).map((v) => v.canonicalDisplayName);
    return suggestedVersion && !names.includes(suggestedVersion)
      ? [suggestedVersion, ...names]
      : names;
  }, [knownVersions, suggestedVersion]);

  const answerVersion = useAnswerAssetVersion();

  const isFull = variant === "full";

  const columns: AssetColumn<A>[] = [
    {
      head: "Asset",
      fullOnly: false,
      cellClassName: "font-mono text-xs",
      cell: (asset) => (
        <span className="inline-flex items-center gap-1">
          {/* The group header names the device, so the id names a row
              better than the shared device type does. */}
          {getAssetDisplayName({ ...asset, product: null })}
          {asset.statusNotes && (
            <QuestionTooltip>
              <span className="whitespace-pre-line">{asset.statusNotes}</span>
            </QuestionTooltip>
          )}
        </span>
      ),
    },
    {
      head: "Version",
      fullOnly: false,
      headClassName: "w-60",
      cellClassName: "w-60",
      cell: (asset) => (
        <DropdownCell
          value={asset.version}
          versionStatus={asset.versionStatus}
          options={options}
          onAnswer={(answer) =>
            answerVersion.mutateAsync({
              id: asset.id,
              device: {
                manufacturer: { id: asset.manufacturerId ?? "" },
                ...(asset.productId
                  ? { product: { id: asset.productId } }
                  : {}),
                version:
                  "version" in answer
                    ? { name: answer.version }
                    : { status: answer.versionStatus },
              },
            })
          }
          isPending={answerVersion.isPending}
          // The version answer needs the manufacturer of the asset.
          disabled={!asset.manufacturerId}
        />
      ),
    },
    {
      head: "IP Address",
      fullOnly: true,
      cell: (asset) => asset.ip ?? "—",
    },
    {
      head: "Location",
      fullOnly: false,
      cell: (asset) => parseLocation(asset.location) || "—",
    },
    { head: "Status", fullOnly: true, cell: (asset) => asset.status ?? "—" },
    {
      head: "",
      fullOnly: true,
      headClassName: "w-10",
      cell: (asset) => (
        <MoreVerticalDropdownMenu
          items={[
            { label: "View asset detail", href: `/assets/${asset.id}` },
            ...(rowMenuItems?.(asset) ?? []),
          ]}
        />
      ),
    },
  ];

  const visibleColumns = columns.filter((c) => isFull || !c.fullOnly);
  // Keep the header, the body, and the loading/error colSpan in step.
  const columnCount = visibleColumns.length;

  return (
    <Table>
      <TableHeader>
        <TableRow>
          {visibleColumns.map((col, i) => (
            <TableHead
              key={col.head || `col-${i}`}
              className={col.headClassName}
            >
              {col.head}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((asset) => (
          <TableRow key={asset.id}>
            {visibleColumns.map((col, i) => (
              <TableCell
                key={col.head || `col-${i}`}
                className={col.cellClassName}
              >
                {col.cell(asset)}
              </TableCell>
            ))}
          </TableRow>
        ))}
        {statusRows?.(columnCount)}
      </TableBody>
    </Table>
  );
}

/** The assets of one (matching, bucket): fetches page 1, then "Load more". */
export function MatchingAssetTable({
  notificationId,
  group,
  bucket,
  variant = "full",
}: {
  notificationId: string;
  group: MatchingAssetGroupSummary;
  bucket: Bucket;
  variant?: AssetTableVariant;
}) {
  const [page, setPage] = useState(1);
  const matching = group.deviceGroupMatching;

  const { data, isLoading, isFetching, isError, refetch } =
    useAffectedAssetsPage({
      notificationId,
      matchingId: matching.id,
      bucket,
      page,
      pageSize: PAGE_SIZE,
    });
  const rows = usePagedRows(data);

  return (
    <>
      <AssetRowsTable
        rows={rows}
        manufacturerId={matching.manufacturerId}
        productId={matching.productId}
        suggestedVersion={displayName(matching.version)}
        variant={variant}
        statusRows={(columnCount) => (
          <>
            {isLoading && rows.length === 0 && (
              <TableStatusRow colSpan={columnCount}>
                Loading assets…
              </TableStatusRow>
            )}
            {isError && rows.length === 0 && (
              <TableErrorRow colSpan={columnCount} onRetry={() => refetch()}>
                Failed to load assets.
              </TableErrorRow>
            )}
          </>
        )}
      />
      {(data?.hasNextPage ?? false) && (
        <LoadMoreButton
          loaded={rows.length}
          total={group.assetCount}
          isFetching={isFetching}
          onClick={() => setPage((p) => p + 1)}
        />
      )}
    </>
  );
}

/** The assets of one product that the sources name themselves. Each row can be unlinked. */
function DirectAssetTable({
  notificationId,
  group,
  variant,
}: {
  notificationId: string;
  group: DirectAssetGroupSummary;
  variant: AssetTableVariant;
}) {
  const [unlinking, setUnlinking] = useState<UnlinkTarget | null>(null);
  const [first] = group.directAssets;

  return (
    <>
      <AssetRowsTable
        rows={group.directAssets}
        manufacturerId={first?.manufacturerId ?? null}
        productId={first?.productId ?? null}
        variant={variant}
        rowMenuItems={(asset) => [
          {
            label: "Unlink from notification",
            variant: "destructive",
            onClick: () =>
              setUnlinking({
                targetType: "SourceRecordAssetMapping",
                id: asset.mappingId,
                label: getAssetDisplayName({ ...asset, product: null }),
                noun: "asset",
              }),
          },
        ]}
      />
      <UnlinkMatchDialog
        notificationId={notificationId}
        target={unlinking}
        onClose={() => setUnlinking(null)}
      />
    </>
  );
}

const isDirectGroup = (
  group: AffectedAssetGroupSummary,
): group is DirectAssetGroupSummary => "directAssets" in group;

/** The accordion value of a group: unique inside one bucket. */
const groupKey = (group: AffectedAssetGroupSummary): string =>
  isDirectGroup(group)
    ? `direct:${group.manufacturer?.id}:${group.product?.id}`
    : group.deviceGroupMatching.id;

// ---------------------------------------------------------------------------
// Bucket accordion — outer item per bucket, inner item per group
// ---------------------------------------------------------------------------

export function BucketAccordion({
  bucket,
  notificationId,
  groups,
  variant = "full",
  expandGroups = false,
}: {
  bucket: Bucket;
  notificationId: string;
  groups: AffectedAssetGroupSummary[];
  variant?: AssetTableVariant;
  expandGroups?: boolean;
}) {
  if (groups.length === 0) return null;

  const { title, description, accent } = BUCKET_META[bucket];
  const totalAssets = groups.reduce((sum, g) => sum + g.assetCount, 0);

  return (
    <Card className={cn("border-l-4 py-0 gap-0 overflow-clip", `${accent}`)}>
      <AccordionItem value={bucket} className="border-b-0">
        <AccordionTrigger className="items-center px-4">
          <div className="flex w-full items-center justify-between gap-4">
            <div className="flex flex-col gap-0.5 text-left">
              <span className="font-semibold">{title}</span>
              <span className="text-xs font-normal text-muted-foreground">
                {description}
              </span>
            </div>
            <span className="shrink-0 text-sm text-muted-foreground">
              <b className="text-foreground">{totalAssets}</b>{" "}
              {totalAssets === 1 ? "asset" : "assets"}
            </span>
          </div>
        </AccordionTrigger>

        <AccordionContent className="pb-0">
          <Accordion
            type="multiple"
            defaultValue={expandGroups ? groups.map(groupKey) : undefined}
            className="flex flex-col"
          >
            {groups.map((group) => {
              const key = groupKey(group);
              const view = isDirectGroup(group)
                ? {
                    title: displayName(group.product) ?? "Unknown product",
                    subtitle: [
                      displayName(group.manufacturer),
                      "Named in the source",
                    ],
                    notes: [],
                    table: (
                      <DirectAssetTable
                        notificationId={notificationId}
                        group={group}
                        variant={variant}
                      />
                    ),
                  }
                : {
                    title: displayName(group.deviceGroupMatching.product),
                    subtitle: [
                      displayName(group.deviceGroupMatching.manufacturer),
                      matchingVersionLabel(group.deviceGroupMatching),
                    ],
                    notes: Object.entries(group.notesByVuln),
                    table: (
                      <MatchingAssetTable
                        notificationId={notificationId}
                        group={group}
                        bucket={bucket}
                        variant={variant}
                      />
                    ),
                  };
              const { title, subtitle, notes } = view;
              return (
                <AccordionItem
                  key={`${notificationId}-${bucket}-${key}`}
                  value={key}
                >
                  <AccordionTrigger className="items-center bg-muted px-4">
                    <div className="flex w-full items-center justify-between gap-4">
                      <div className="flex min-w-0 flex-col gap-0.5 text-left">
                        <span className="font-semibold">{title}</span>
                        <span className="text-xs font-normal text-muted-foreground">
                          {subtitle.filter(Boolean).join(" · ")}
                        </span>
                      </div>
                      <Badge variant="secondary" className="shrink-0">
                        {group.assetCount}
                      </Badge>
                    </div>
                  </AccordionTrigger>
                  <AccordionContent className="px-4">
                    {notes.length > 0 && (
                      <div className="flex gap-2 items-start my-2">
                        <Bot
                          className="mt-0.5 size-4 shrink-0"
                          aria-label="CDST rationale"
                        />
                        <ul
                          className={cn(
                            "space-y-1 text-sm text-muted-foreground italic",
                            notes.length > 1 ? "list-disc pl-5" : "",
                          )}
                        >
                          {notes.map(([vulnId, note]) => (
                            <li key={vulnId}>{note}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {view.table}
                  </AccordionContent>
                </AccordionItem>
              );
            })}
          </Accordion>
        </AccordionContent>
      </AccordionItem>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// "Not in your inventory" summary card
// ---------------------------------------------------------------------------

export function NotInInventoryCard({
  deviceGroupsMatchings,
}: {
  deviceGroupsMatchings: NotificationDetailWithRelations["deviceGroupsMatchings"];
}) {
  const [showMissing, setShowMissing] = useState(false);
  const withoutAssets = deviceGroupsMatchings.filter((m) => m.assetCount === 0);
  const withAssetsCount = deviceGroupsMatchings.length - withoutAssets.length;

  if (withoutAssets.length === 0) return null;

  return (
    <Card className="gap-2">
      <CardHeader>
        <CardTitle className="text-sm font-normal">
          This advisory applies to <b>{withAssetsCount} of your products</b>.
          The vendor bulletin listed <b>{deviceGroupsMatchings.length}</b>.
        </CardTitle>
      </CardHeader>
      <CardContent>
        <Collapsible open={showMissing} onOpenChange={setShowMissing}>
          <CollapsibleTrigger chevron className="text-sm hover:text-foreground">
            {showMissing ? "Hide" : "Show"} the {withoutAssets.length} products
            not in your inventory
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
              {withoutAssets.map((mapping) => (
                <li key={mapping.id}>
                  {deviceGroupMatchingLabel(mapping.deviceGroupMatching)}
                </li>
              ))}
            </ol>
          </CollapsibleContent>
        </Collapsible>
      </CardContent>
    </Card>
  );
}
