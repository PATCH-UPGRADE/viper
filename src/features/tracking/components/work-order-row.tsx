"use client";

import { MessageSquareIcon } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { TableCell, TableHead, TableRow } from "@/components/ui/table";
import type { TicketCategory, TicketStatus } from "@/generated/prisma";
import { formatScheduled } from "@/lib/date-utils";
import { effectiveTicketField, type InheritedTicketValues } from "../types";
import {
  CategoryChip,
  DepartmentChips,
  FromParentHint,
  StatusChip,
} from "./ticket-detail/shared";

export type WorkOrderRowData = {
  id: string;
  summary: string;
  status: TicketStatus;
  category: TicketCategory | null;
  scheduledAt: Date | null;
  parentValues: Pick<InheritedTicketValues, "category" | "scheduledAt"> | null;
  departments: { id: string; name: string; color: string | null }[];
  commentCount: number;
};

export const WORK_ORDER_COLUMN_COUNT = 5;

/**
 * The header of a compact work order table. `withActions` adds the unnamed
 * column that `WorkOrderRow` fills with `action`.
 */
export function WorkOrderHeadRow({ withActions }: { withActions?: boolean }) {
  return (
    <TableRow>
      <TableHead>Summary</TableHead>
      <TableHead>Status</TableHead>
      {withActions && (
        <TableHead>
          <span className="sr-only">Actions</span>
        </TableHead>
      )}
      <TableHead>Dept</TableHead>
      <TableHead>Scheduled</TableHead>
      <TableHead>
        <MessageSquareIcon className="size-3.5" aria-hidden="true" />
        <span className="sr-only">Comments</span>
      </TableHead>
    </TableRow>
  );
}

export function WorkOrderRow({
  ticket,
  action,
}: {
  ticket: WorkOrderRowData;
  action?: ReactNode;
}) {
  const category = effectiveTicketField(ticket, "category");
  const scheduledAt = effectiveTicketField(ticket, "scheduledAt");
  return (
    <TableRow className="hover:bg-muted/40">
      <TableCell className="max-w-[340px] whitespace-normal align-top">
        <div className="flex flex-col gap-1">
          <Link
            href={`/tracking/${ticket.id}`}
            className="font-medium hover:underline"
          >
            {ticket.summary}
          </Link>
          <div className="flex flex-wrap items-center gap-1.5">
            <CategoryChip category={category.value} />
            {category.inherited && <FromParentHint />}
          </div>
        </div>
      </TableCell>
      <TableCell className="align-top">
        <StatusChip status={ticket.status} />
      </TableCell>
      {action !== undefined && (
        <TableCell className="align-top">{action}</TableCell>
      )}
      <TableCell className="align-top">
        <DepartmentChips departments={ticket.departments} />
      </TableCell>
      <TableCell className="align-top text-sm">
        <div className="flex flex-col">
          {formatScheduled(scheduledAt.value) ?? "—"}
          {scheduledAt.inherited && <FromParentHint />}
        </div>
      </TableCell>
      <TableCell className="align-top">
        <div className="flex items-center gap-1 text-muted-foreground">
          <MessageSquareIcon className="size-3.5" />
          <span>{ticket.commentCount}</span>
        </div>
      </TableCell>
    </TableRow>
  );
}
