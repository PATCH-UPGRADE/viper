"use client";

import { BugIcon, ComputerIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { DrawerEmptyState } from "@/components/dashboard-drawers";
import {
  EntityContainer,
  ErrorView,
  LoadingView,
} from "@/components/entity-components";
import { StatusFormBase, statusDetails } from "@/components/status-form";
import { MoreVerticalDropdownMenu } from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { VulnerabilityItem } from "@/features/vulnerabilities/components/vulnerabilities";
import { AffectedStatus, type Issue } from "@/generated/prisma";
import { cn } from "@/lib/utils";
import {
  useSuspenseIssue,
  useSuspenseIssuesById,
  useUpdateIssueStatus,
} from "../hooks/use-issues";
import type { IssueWithRelations } from "../types";

export { IssueStatusBadge } from "@/components/status-form";

export const IssueLoading = () => {
  return <LoadingView message="Loading issue..." />;
};

export const IssueError = () => {
  return <ErrorView message="Error loading issue" />;
};

export const IssueContainer = ({ children }: { children: React.ReactNode }) => {
  return <EntityContainer>{children}</EntityContainer>;
};

export const IssueStatusForm = ({
  issue,
  className,
}: {
  issue: {
    id: string;
    effectiveStatus: AffectedStatus;
    hasAssetException?: boolean;
  };
  className?: string;
}) => {
  const updateIssueStatus = useUpdateIssueStatus();
  return (
    <StatusFormBase
      id={issue.id}
      initialStatus={issue.effectiveStatus}
      onUpdate={(input) => updateIssueStatus.mutateAsync(input)}
      className={className}
      readOnly={issue.hasAssetException ?? false}
    />
  );
};

export const IssueDetailPage = ({ id }: { id: string }) => {
  const issue = useSuspenseIssue(id);

  return (
    <>
      <div className="flex flex-row items-center justify-between gap-x-4 mb-4">
        <div className="flex flex-col">
          <h1 className="text-lg md:text-xl font-semibold">Issue</h1>
        </div>
        <IssueStatusForm
          issue={{
            id: issue.data.id,
            effectiveStatus: issue.data.status ?? issue.data.affected.status,
          }}
        />
      </div>
      <p className="text-muted-foreground text-sm">
        This issue applies to a device group, not a single asset.
      </p>
      <h2 className="text-lg font-semibold">Vulnerability</h2>
      <VulnerabilityItem data={issue.data.vulnerability} />
    </>
  );
};

const ACTIVE_ISSUES_SHOWN_MAX = 5;

export const IssuesSidebarList = ({
  issues,
  type,
  assetId,
}: {
  issues: (Issue & { effectiveStatus: AffectedStatus })[];
  type: "assets" | "vulnerabilities";
  assetId?: string;
}) => {
  const issuesQuery = useSuspenseIssuesById({
    ids: issues.map((i) => i.id),
    type,
  });
  const issuesMap = issuesQuery.data.reduce<{
    [key: string]: IssueWithRelations;
  }>((acc, issue) => {
    acc[issue.id] = issue;
    return acc;
  }, {});

  if (issues.length === 0) return null;

  const isIssuesOverflow = issues.length > ACTIVE_ISSUES_SHOWN_MAX;
  const visibleIssues = issues.slice(
    0,
    isIssuesOverflow ? ACTIVE_ISSUES_SHOWN_MAX : issues.length,
  );

  const nonActiveIssuesCount = Object.values(AffectedStatus)
    .filter((status) => status !== AffectedStatus.AFFECTED)
    .map((issueStatus) => ({
      issueStatus,
      count: issues.filter((i) => i.effectiveStatus === issueStatus).length,
    }))
    .filter(({ count }) => count > 0);

  const Icon = type === "vulnerabilities" ? BugIcon : ComputerIcon;

  return (
    <>
      <h4 className="text-xs font-semibold text-muted-foreground mt-4 mb-2">
        Active Issues
      </h4>
      <ul className="flex flex-col gap-2">
        {visibleIssues.map((issue) => {
          const issueData = issuesMap[issue.id];
          if (!issueData) return null;
          return (
            <li key={issue.id}>
              <Link
                href={`/issues/${issue.id}`}
                className="flex py-3 px-4 items-center gap-4 rounded-md border-1 border-accent cursor-pointer hover:bg-muted transition-all"
                aria-label="Navigate to issue"
              >
                <Icon
                  className={cn(
                    "min-w-4 min-h-4 h-4 w-4",
                    type === "vulnerabilities" ? "text-destructive" : "",
                  )}
                  size={16}
                />
                {type === "vulnerabilities" ? (
                  <div className="text-xs flex-1 min-w-0">
                    <p className="text-sm font-semibold">
                      {issueData.affected?.vulnerability?.displayId}
                    </p>
                    {issueData.affected?.vulnerability?.description && (
                      <p
                        className="text-muted-foreground truncate mb-2"
                        title={issueData.affected?.vulnerability.description}
                      >
                        {issueData.affected?.vulnerability.description}
                      </p>
                    )}
                    <IssueStatusForm issue={issue} />
                  </div>
                ) : (
                  <>
                    <div className="flex flex-col gap-1">
                      <p className="font-semibold">Device Group</p>
                    </div>
                    <IssueStatusForm className="ml-auto" issue={issue} />
                  </>
                )}

                <MoreVerticalDropdownMenu
                  contentClassName="w-[200px]"
                  items={[
                    {
                      label: "Go to Issue Details",
                      href: `/issues/${issue.id}`,
                      className: "cursor-pointer",
                    },
                    type === "vulnerabilities" && {
                      label: "Go to Vulnerability Details",
                      href: `/vulnerabilities/${issueData.affected?.vulnerabilityId}`,
                      className: "cursor-pointer",
                    },
                    type === "assets" && assetId
                      ? {
                          label: "Go to Asset Details",
                          href: `/assets/${assetId}`,
                          className: "cursor-pointer",
                        }
                      : false,
                  ]}
                />
              </Link>
            </li>
          );
        })}
      </ul>

      {isIssuesOverflow && assetId && (
        <div className="flex justify-between pt-2">
          <p>
            Viewing {ACTIVE_ISSUES_SHOWN_MAX} of {issues.length} Active Issues
          </p>
          <Link
            className="text-primary hover:underline"
            target="_blank"
            rel="noopener noreferrer"
            href={`/assets/${assetId}`}
          >
            View All Active Issues
          </Link>
        </div>
      )}

      {nonActiveIssuesCount.length > 0 && assetId && (
        <div className="flex flex-col gap-2 pt-2">
          <h5 className="font-bold">Non-Active Issues</h5>
          {nonActiveIssuesCount.map(({ issueStatus, count }) => (
            <Link
              key={issueStatus}
              className="text-primary hover:underline"
              target="_blank"
              rel="noopener noreferrer"
              href={`/assets/${assetId}?issueStatus=${issueStatus}`}
            >
              View {count} {statusDetails[issueStatus].name} Issue
              {count > 1 ? "s" : ""}
            </Link>
          ))}
        </div>
      )}
    </>
  );
};

/** A drawer tab's issues, or an empty state when there are none. */
export const DrawerIssuesList = ({
  issues,
  type,
  assetId,
}: {
  issues: (Issue & { effectiveStatus: AffectedStatus })[];
  type: "assets" | "vulnerabilities";
  assetId?: string;
}) => {
  if (issues.length === 0) {
    return type === "vulnerabilities" ? (
      <DrawerEmptyState icon={BugIcon} message="No vulnerabilities detected" />
    ) : (
      <DrawerEmptyState icon={ComputerIcon} message="No affected assets" />
    );
  }
  return (
    <Suspense fallback={<Skeleton className="h-16 w-full" />}>
      <IssuesSidebarList issues={issues} type={type} assetId={assetId} />
    </Suspense>
  );
};
