"use client";

import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { AffectedStatus, IssueStatus } from "@/generated/prisma";

export const statusDetails = {
  [IssueStatus.NOT_AFFECTED]: {
    name: "Not Affected",
    color: "bg-gray-500",
  },
  [AffectedStatus.AFFECTED]: { name: "Active", color: "bg-red-500" },
  [AffectedStatus.FIXED]: { name: "Remediated", color: "bg-green-500" },
  [AffectedStatus.UNDER_INVESTIGATION]: {
    name: "Under Investigation",
    color: "bg-yellow-500",
  },
};

export const IssueStatusBadge = ({ status }: { status: AffectedStatus }) => {
  const statusDetail = statusDetails[status];
  return <Badge className={statusDetail.color}>{statusDetail.name}</Badge>;
};

export const StatusFormBase = ({
  id,
  initialStatus,
  onUpdate,
  className,
  readOnly = false,
}: {
  id: string;
  initialStatus: AffectedStatus;
  onUpdate: (input: {
    id: string;
    status: IssueStatus | null;
  }) => Promise<{ affected: { status: AffectedStatus } }>;
  className?: string;
  readOnly?: boolean;
}) => {
  const [status, setStatus] = useState<AffectedStatus>(initialStatus);
  const lastSubmittedStatusRef = useRef<AffectedStatus>(initialStatus);
  const requestIdRef = useRef(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the saved status changes
  useEffect(() => {
    setStatus(initialStatus);
    lastSubmittedStatusRef.current = status;
  }, [initialStatus]);

  useEffect(() => {
    if (status === initialStatus || status === lastSubmittedStatusRef.current) {
      return;
    }
    if (
      status !== AffectedStatus.NOT_AFFECTED &&
      status !== AffectedStatus.FIXED
    ) {
      return;
    }
    const requestId = ++requestIdRef.current;
    const updateStatus = async () => {
      lastSubmittedStatusRef.current = status;
      try {
        const decision =
          status === AffectedStatus.NOT_AFFECTED ||
          status === AffectedStatus.FIXED
            ? status
            : null;
        await onUpdate({ id, status: decision });
      } catch {
        if (requestId !== requestIdRef.current) {
          return;
        }
        setStatus(initialStatus);
        lastSubmittedStatusRef.current = initialStatus;
      }
    };
    updateStatus();
  }, [status, id, initialStatus, onUpdate]);

  const clearDecision = async () => {
    const requestId = ++requestIdRef.current;
    try {
      const updated = await onUpdate({ id, status: null });
      if (requestId !== requestIdRef.current) return;
      lastSubmittedStatusRef.current = updated.affected.status;
      setStatus(updated.affected.status);
    } catch {}
  };

  const statusDetail = statusDetails[status];
  if (readOnly) {
    return (
      <Tooltip>
        <TooltipTrigger asChild className={className}>
          <Badge className={statusDetail.color}>{statusDetail.name}</Badge>
        </TooltipTrigger>
        <TooltipContent>
          This asset has its own status (an exception), so it can't be changed
          here.
        </TooltipContent>
      </Tooltip>
    );
  }

  return (
    <Tooltip>
      <DropdownMenu>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger
            asChild
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            className={className}
          >
            <Badge className={statusDetail.color}>
              {statusDetail.name} <ChevronDown className="ml-2" />
            </Badge>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <DropdownMenuContent align="end">
          {Object.values(IssueStatus)
            .filter((s) => s !== status)
            .map((s) => (
              <DropdownMenuItem
                onSelect={() => setStatus(s)}
                onClick={(e) => {
                  e.stopPropagation();
                }}
                key={s}
              >
                <IssueStatusBadge status={s} />
              </DropdownMenuItem>
            ))}
          <DropdownMenuItem
            onSelect={clearDecision}
            onClick={(e) => {
              e.stopPropagation();
            }}
          >
            <Badge variant="outline">Clear decision</Badge>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <TooltipContent>
        Applies to all assets in this device group
      </TooltipContent>
    </Tooltip>
  );
};
