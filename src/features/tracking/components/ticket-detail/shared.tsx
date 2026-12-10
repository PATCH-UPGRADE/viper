"use client";

import {
  BanIcon,
  CircleCheckIcon,
  CircleHelpIcon,
  SquareCheckBigIcon,
  TriangleAlertIcon,
} from "lucide-react";
import Link from "next/link";
import { createContext, type ReactNode, useContext } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  type AssetNameSource,
  getAssetDisplayName,
} from "@/features/assets/utils";
import { useCategoryColor } from "@/features/tag-colors/context";
import { getChipClass } from "@/features/tag-colors/palette";
import type { TicketCategory, TicketStatus } from "@/generated/prisma";
import { cn } from "@/lib/utils";
import type { Availability, TicketDetail } from "../../types";

export const statusLabels: Record<TicketStatus, string> = {
  TO_DO: "To Do",
  IN_PROGRESS: "In Progress",
  REQUIRES_APPROVAL: "Requires Approval",
  DONE: "Done",
};

export const statusHue: Record<TicketStatus, string> = {
  TO_DO: "gray",
  IN_PROGRESS: "blue",
  REQUIRES_APPROVAL: "yellow",
  DONE: "green",
};

const statusOrder = Object.keys(statusLabels) as TicketStatus[];

export const categoryLabels: Record<TicketCategory, string> = {
  PATCH: "Patch",
  CONFIG_CHANGE: "Config Change",
  VULN_REMEDIATION: "Vuln Remediation",
  ADVISORY_RESPONSE: "Advisory Response",
  CLINICAL_REVIEW: "Clinical Review",
  FIRMWARE_UPDATE: "Firmware Update",
  NETWORK_REMEDIATION: "Network Remediation",
  NEW_ASSET_PROCUREMENT: "New Asset Procurement",
  MAINTENANCE: "Maintenance",
  OTHER: "Other",
};

export const availabilityLabels: Record<Availability, string> = {
  AVAILABLE: "Available during maintenance",
  PARTIAL: "Partially available during maintenance",
  UNAVAILABLE: "Unavailable during maintenance",
};

// Chip hue and icon per availability; unset means the work order does not say.
const availabilityLook = {
  AVAILABLE: ["green", CircleCheckIcon],
  PARTIAL: ["amber", TriangleAlertIcon],
  UNAVAILABLE: ["red", BanIcon],
  UNKNOWN: ["zinc", CircleHelpIcon],
} as const;

export const availabilityStyle = (availability: Availability | null) => {
  const [hue, Icon] = availabilityLook[availability ?? "UNKNOWN"];
  return {
    Icon,
    className: getChipClass(hue),
    label: availability
      ? availabilityLabels[availability]
      : "Availability not confirmed",
  };
};

export const UnreadDot = () => (
  <span className="size-2 shrink-0 rounded-full bg-primary">
    <span className="sr-only">Not opened by you</span>
  </span>
);

const CategoryBadge = ({ category }: { category: TicketCategory }) => {
  const color = useCategoryColor(category);
  return (
    <Badge variant="outline" className={getChipClass(color)}>
      {categoryLabels[category]}
    </Badge>
  );
};

export const CategoryChip = ({
  category,
}: {
  category: TicketCategory | null;
}) =>
  category ? (
    <CategoryBadge category={category} />
  ) : (
    <span className="text-muted-foreground">—</span>
  );

/** Marks a value that an asset sub-ticket shows from its parent ticket. */
export const FromParentHint = () => (
  <span className="text-xs text-muted-foreground">from parent ticket</span>
);

export const StatusChip = ({
  status,
  className,
}: {
  status: TicketStatus;
  className?: string;
}) => (
  <Badge
    variant="outline"
    className={cn(getChipClass(statusHue[status]), className)}
  >
    {statusLabels[status]}
  </Badge>
);

// True inside the clinician dashboard's modal: links show as plain text and
// the controls that change a ticket are left out.
const ReadOnlyContext = createContext(false);
export const ReadOnlyProvider = ReadOnlyContext.Provider;
export const useReadOnly = () => useContext(ReadOnlyContext);

// Row linking to another ticket. `action` is the optional hover-reveal button
// (see RowHoverAction). `leading` sits before the summary on the first line;
// `details` is an optional second line. `assigneeName` undefined hides the
// assignee column; null shows "Unassigned".
export const TicketRefRow = ({
  id,
  summary,
  status,
  assigneeName,
  icon = (
    <SquareCheckBigIcon className="size-4 shrink-0 text-muted-foreground" />
  ),
  leading,
  details,
  action,
}: {
  id: string;
  summary: string;
  status: TicketStatus;
  assigneeName?: string | null;
  icon?: ReactNode;
  leading?: ReactNode;
  details?: ReactNode;
  action?: ReactNode;
}) => {
  const readOnly = useReadOnly();
  const rowClass = cn(
    "flex min-w-0 flex-1 items-center gap-3",
    action &&
      !readOnly &&
      "transition-[padding] group-hover:pr-8 group-focus-within:pr-8",
  );
  const content = (
    <>
      {icon}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          {leading}
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-sm font-medium",
              !readOnly && "group-hover:underline",
            )}
          >
            {summary}
          </span>
        </div>
        {details && (
          <div className="flex min-w-0 items-center gap-2">{details}</div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-3">
        {assigneeName !== undefined && (
          <span className="text-xs text-muted-foreground">
            {assigneeName ?? "Unassigned"}
          </span>
        )}
        <StatusChip status={status} />
      </div>
    </>
  );

  return (
    <li className="group relative flex items-center py-2.5">
      {readOnly ? (
        <div className={rowClass}>{content}</div>
      ) : (
        <Link href={`/tracking/${id}`} className={rowClass}>
          {content}
        </Link>
      )}
      {action}
    </li>
  );
};

// Icon button for TicketRefRow's `action` slot. It hides until hover or focus,
// but only where a pointer can hover. On a touch screen it stays visible,
// because there is no hover to reveal it.
export const RowHoverAction = ({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) =>
  useReadOnly() ? null : (
    <Button
      variant="ghost"
      size="icon"
      className="absolute right-0 top-1/2 size-7 -translate-y-1/2 transition [@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
    >
      {children}
    </Button>
  );

// Trigger + option list for a ticket-status Select. Callers still own the
// <Select value={...} onValueChange={...}> wrapper — this only standardizes
// the trigger's coloring/labeling and the option list, since edit-form.tsx
// (labeled via id) and linked-assets-table.tsx (labeled via aria-label,
// no visible <Label>) need different labeling but the same options/colors.
export const TicketStatusSelectTrigger = ({
  status,
  id,
  size,
  colored = false,
}: {
  status: TicketStatus;
  id?: string;
  size?: "sm" | "default";
  colored?: boolean;
}) => (
  <>
    <SelectTrigger
      id={id}
      size={size}
      aria-label={id ? undefined : "Ticket status"}
      className={colored ? getChipClass(statusHue[status]) : undefined}
    >
      <SelectValue />
    </SelectTrigger>
    <SelectContent>
      {statusOrder.map((s) => (
        <SelectItem key={s} value={s}>
          {statusLabels[s]}
        </SelectItem>
      ))}
    </SelectContent>
  </>
);

export const DepartmentChips = ({
  departments,
}: {
  departments: { id: string; name: string; color: string | null }[];
}) => {
  if (departments.length === 0) {
    return <span className="text-muted-foreground">—</span>;
  }

  return (
    <div className="flex flex-wrap gap-1">
      {departments.map((department) => (
        <Badge
          key={department.id}
          variant="outline"
          className={getChipClass(department.color)}
        >
          {department.name}
        </Badge>
      ))}
    </div>
  );
};

export type DetailAssetTicket = TicketDetail["assets"][number];

// To Do → In Progress → Requires Approval → Done (doesn't mutate the input).
export const sortAssetTicketsByStatus = (
  assetTickets: DetailAssetTicket[],
): DetailAssetTicket[] =>
  [...assetTickets].sort(
    (a, b) =>
      statusOrder.indexOf(a.ticket.status) -
      statusOrder.indexOf(b.ticket.status),
  );

export const countAssetTicketsByStatus = (
  assetTickets: DetailAssetTicket[],
): { status: TicketStatus; count: number }[] =>
  statusOrder
    .map((status) => ({
      status,
      count: assetTickets.filter((a) => a.ticket.status === status).length,
    }))
    .filter((c) => c.count > 0);

export const assetLabel = (asset: AssetNameSource) =>
  getAssetDisplayName(asset);

export const locationLabel = (location: unknown): string | null => {
  if (!location || typeof location !== "object") return null;
  const loc = location as Record<string, unknown>;
  const parts = [loc.building, loc.floor, loc.room].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  return parts.length > 0 ? parts.join(" · ") : null;
};

export const formatLocation = (location: unknown): string =>
  locationLabel(location) ?? "—";
