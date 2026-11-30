"use client";

import {
  type ColumnDef,
  flexRender,
  getCoreRowModel,
  useReactTable,
} from "@tanstack/react-table";
import { InboxIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { DrawerEmptyState } from "@/components/dashboard-drawers";
import {
  FramedTable,
  LoadMoreButton,
  TableErrorRow,
  TableStatusRow,
} from "@/components/paged-table";
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { usePagedRows } from "@/hooks/use-paged-rows";
import type { LinkedEntity } from "@/lib/linked-entity";
import {
  useLinkedNotifications,
  useMarkNotificationRead,
} from "../hooks/use-notifications";
import type { NotificationWithRelations } from "../types";
import { notificationColumns } from "./columns";

// The inbox list's own cells, minus the columns an entity drawer already stands
// for. The headers are plain text: the drawer never sorts.
const linkedColumns: ColumnDef<NotificationWithRelations>[] = [
  "priority",
  "summary",
  "sources",
].flatMap((id) => notificationColumns.filter((column) => column.id === id));

// The summary takes the width the two fixed columns leave.
const HEADER_CLASS: Record<string, string> = {
  priority: "w-[120px]",
  sources: "w-[220px]",
};

/**
 * The notifications linked to the asset or vulnerability a drawer is open on,
 * one page at a time behind a "load more" button. A row opens the notification.
 */
export function LinkedNotificationsTable({
  entity,
  emptyMessage,
}: {
  entity: LinkedEntity;
  emptyMessage: string;
}) {
  const [page, setPage] = useState(1);
  const { data, isLoading, isFetching, isError, refetch } =
    useLinkedNotifications(entity, page);
  const rows = usePagedRows(data);
  const router = useRouter();
  const markRead = useMarkNotificationRead();

  const table = useReactTable({
    data: rows,
    columns: linkedColumns,
    getCoreRowModel: getCoreRowModel(),
    meta: { wrapText: true },
  });

  if (data && data.totalCount === 0) {
    return <DrawerEmptyState icon={InboxIcon} message={emptyMessage} />;
  }

  const open = (id: string) => {
    markRead.mutate({ notificationId: id });
    router.push(`/inbox/${id}`);
  };

  return (
    <>
      <FramedTable>
        <TableHeader>
          {table.getHeaderGroups().map((headerGroup) => (
            <TableRow key={headerGroup.id}>
              {headerGroup.headers.map((header) => (
                <TableHead
                  key={header.id}
                  className={HEADER_CLASS[header.column.id]}
                >
                  {header.column.columnDef.meta?.title}
                </TableHead>
              ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {table.getRowModel().rows.map((row) => (
            <TableRow
              key={row.id}
              tabIndex={0}
              className="cursor-pointer hover:bg-muted/40"
              onClick={() => open(row.original.id)}
              onKeyDown={(event) => {
                if (event.key === "Enter") open(row.original.id);
              }}
            >
              {row.getVisibleCells().map((cell) => (
                <TableCell
                  key={cell.id}
                  className={cell.column.columnDef.meta?.cellClassName}
                >
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </TableCell>
              ))}
            </TableRow>
          ))}
          {isLoading && (
            <TableStatusRow colSpan={linkedColumns.length}>
              Loading inbox items…
            </TableStatusRow>
          )}
          {isError && (
            <TableErrorRow
              colSpan={linkedColumns.length}
              onRetry={() => refetch()}
            >
              Failed to load inbox items.
            </TableErrorRow>
          )}
        </TableBody>
      </FramedTable>
      {data?.hasNextPage && (
        <LoadMoreButton
          loaded={rows.length}
          total={data.totalCount}
          isFetching={isFetching}
          onClick={() => setPage((p) => p + 1)}
        />
      )}
    </>
  );
}
