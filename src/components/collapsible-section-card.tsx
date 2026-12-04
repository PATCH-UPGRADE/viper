"use client";

import type React from "react";
import {
  CollapsibleCard,
  CollapsibleCardContent,
  CollapsibleCardTrigger,
} from "@/components/ui/collapsible-card";
import { cn } from "@/lib/utils";

export const CollapsibleSectionCard = ({
  title,
  meta,
  action,
  defaultOpen = true,
  open,
  onOpenChange,
  contentClassName,
  children,
}: {
  title: React.ReactNode;
  meta?: React.ReactNode;
  /** Beside the title, or under it when they don't fit on one line. */
  action?: React.ReactNode;
  defaultOpen?: boolean;
  /** For a card whose parent needs to know whether it is open. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  contentClassName?: string;
  children: React.ReactNode;
}) => (
  <CollapsibleCard
    defaultOpen={defaultOpen}
    open={open}
    onOpenChange={onOpenChange}
    className="gap-0 py-0"
  >
    <div className="flex flex-wrap items-center gap-2 pr-5">
      <CollapsibleCardTrigger className="px-5 py-4">
        <span className="text-base font-semibold">{title}</span>
        {meta != null && (
          <span className="text-sm font-normal text-muted-foreground">
            {meta}
          </span>
        )}
      </CollapsibleCardTrigger>
      {action && <div className="ml-auto pl-2">{action}</div>}
    </div>
    <CollapsibleCardContent className={cn("px-5 pt-1 pb-5", contentClassName)}>
      {children}
    </CollapsibleCardContent>
  </CollapsibleCard>
);
