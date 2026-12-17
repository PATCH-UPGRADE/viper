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
}: {
  id: string;
  initialStatus: AffectedStatus;
  onUpdate: (input: {
    id: string;
    status: IssueStatus | null;
  }) => Promise<unknown>;
  className?: string;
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

  const statusDetail = statusDetails[status];

  return (
    <DropdownMenu>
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
      <DropdownMenuContent align="end">
        {Object.values(AffectedStatus)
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
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
