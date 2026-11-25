"use client";

import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { TableCell, TableRow } from "@/components/ui/table";

/** A full-width muted row, for a loading or an error message under the rows. */
export function TableStatusRow({
  colSpan,
  children,
}: {
  colSpan: number;
  children: ReactNode;
}) {
  return (
    <TableRow>
      <TableCell colSpan={colSpan} className="text-sm text-muted-foreground">
        {children}
      </TableCell>
    </TableRow>
  );
}

export function TableErrorRow({
  colSpan,
  onRetry,
  children,
}: {
  colSpan: number;
  onRetry: () => void;
  children: ReactNode;
}) {
  return (
    <TableStatusRow colSpan={colSpan}>
      <span className="inline-flex items-center gap-2">
        {children}
        <Button variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </span>
    </TableStatusRow>
  );
}

/** The button under a "load more" table. It reads "Load more (n of total)". */
export function LoadMoreButton({
  loaded,
  total,
  isFetching,
  onClick,
}: {
  loaded: number;
  total: number;
  isFetching: boolean;
  onClick: () => void;
}) {
  return (
    <div className="mt-3 flex justify-center">
      <Button variant="ghost" size="sm" disabled={isFetching} onClick={onClick}>
        {isFetching ? "Loading…" : `Load more (${loaded} of ${total})`}
      </Button>
    </div>
  );
}
