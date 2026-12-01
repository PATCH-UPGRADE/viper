"use client";

import { CheckIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableHeader } from "@/components/ui/table";
import { CategoryColorProvider } from "@/features/tag-colors/context";
import {
  useSuspenseAssetWorkOrders,
  useUpdateTicket,
} from "@/features/tracking/hooks/use-tracking";
import { TicketStatus } from "@/generated/prisma";
import { WorkOrderHeadRow, WorkOrderRow } from "./work-order-row";

const MarkCompleteButton = ({ ticketId }: { ticketId: string }) => {
  const update = useUpdateTicket(ticketId);

  return (
    <Button
      variant="outline"
      size="sm"
      disabled={update.isPending}
      onClick={() => update.mutate({ id: ticketId, status: TicketStatus.DONE })}
    >
      <CheckIcon className="size-3.5" />
      Mark as complete
    </Button>
  );
};

export const AssetWorkOrders = ({ assetId }: { assetId: string }) => {
  const { data: tickets } = useSuspenseAssetWorkOrders(assetId);

  if (tickets.length === 0) {
    return (
      <p className="flex justify-center pt-24 text-muted-foreground">
        No open work orders for this asset
      </p>
    );
  }

  return (
    <CategoryColorProvider>
      <Table>
        <TableHeader>
          <WorkOrderHeadRow withActions />
        </TableHeader>
        <TableBody>
          {tickets.map((ticket) => (
            <WorkOrderRow
              key={ticket.id}
              ticket={ticket}
              action={<MarkCompleteButton ticketId={ticket.id} />}
            />
          ))}
        </TableBody>
      </Table>
    </CategoryColorProvider>
  );
};
