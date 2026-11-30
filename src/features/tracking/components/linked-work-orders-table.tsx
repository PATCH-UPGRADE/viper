"use client";

import { ListChecksIcon } from "lucide-react";
import { type ReactNode, Suspense, useState } from "react";
import { DrawerEmptyState } from "@/components/dashboard-drawers";
import {
  FramedTable,
  LoadMoreButton,
  TableErrorRow,
  TableStatusRow,
} from "@/components/paged-table";
import { TableBody, TableHeader } from "@/components/ui/table";
import { CategoryColorProvider } from "@/features/tag-colors/context";
import { usePagedRows } from "@/hooks/use-paged-rows";
import type { LinkedEntity } from "@/lib/linked-entity";
import { useLinkedWorkOrders } from "../hooks/use-tracking";
import {
  WORK_ORDER_COLUMN_COUNT,
  WorkOrderHeadRow,
  WorkOrderRow,
} from "./work-order-row";

/**
 * The work orders linked to the asset or vulnerability a drawer is open on,
 * one page at a time behind a "load more" button. `footer` renders under the
 * table, and under the empty state too, so a call to action stays reachable.
 */
export function LinkedWorkOrdersTable({
  entity,
  emptyMessage,
  footer,
}: {
  entity: LinkedEntity;
  emptyMessage: string;
  footer?: ReactNode;
}) {
  const [page, setPage] = useState(1);
  const { data, isLoading, isFetching, isError, refetch } = useLinkedWorkOrders(
    entity,
    page,
  );
  const rows = usePagedRows(data);

  if (data && data.totalCount === 0) {
    const empty = (
      <DrawerEmptyState icon={ListChecksIcon} message={emptyMessage} />
    );
    if (!footer) return empty;
    return (
      <>
        <div className="min-h-60">{empty}</div>
        {footer}
      </>
    );
  }

  const loadingRow = (
    <TableStatusRow colSpan={WORK_ORDER_COLUMN_COUNT}>
      Loading work orders…
    </TableStatusRow>
  );

  return (
    <>
      {/* The color provider suspends on its first read. Without a boundary here,
          the drawer falls back to the page's, and the page appears to reload. */}
      <Suspense fallback={<WorkOrderTable>{loadingRow}</WorkOrderTable>}>
        <CategoryColorProvider>
          <WorkOrderTable>
            {rows.map((ticket) => (
              <WorkOrderRow key={ticket.id} ticket={ticket} />
            ))}
            {isLoading && loadingRow}
            {isError && (
              <TableErrorRow
                colSpan={WORK_ORDER_COLUMN_COUNT}
                onRetry={() => refetch()}
              >
                Failed to load work orders.
              </TableErrorRow>
            )}
          </WorkOrderTable>
        </CategoryColorProvider>
      </Suspense>
      {data?.hasNextPage && (
        <LoadMoreButton
          loaded={rows.length}
          total={data.totalCount}
          isFetching={isFetching}
          onClick={() => setPage((p) => p + 1)}
        />
      )}
      {footer}
    </>
  );
}

function WorkOrderTable({ children }: { children: ReactNode }) {
  return (
    <FramedTable>
      <TableHeader>
        <WorkOrderHeadRow />
      </TableHeader>
      <TableBody>{children}</TableBody>
    </FramedTable>
  );
}
