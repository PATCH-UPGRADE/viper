"use client";

import { PencilIcon, SlashIcon } from "lucide-react";
import { parseAsStringLiteral, useQueryState } from "nuqs";
import { Suspense, useEffect, useState } from "react";
import {
  EntityContainer,
  ErrorView,
  LoadingView,
} from "@/components/entity-components";
import { Badge } from "@/components/ui/badge";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { BriefingPanel } from "@/features/mitigation/components/accept-plan-drawer/briefing-panel";
import { CategoryColorProvider } from "@/features/tag-colors/context";
import { useFeature } from "@/lib/features/client";
import { cn } from "@/lib/utils";
import {
  useMarkTicketSeen,
  useSuspenseTrackingTicket,
} from "../../hooks/use-tracking";
import { TicketActivityTimeline } from "./activity-timeline";
import { AdditionalDetailsCard } from "./additional-details-card";
import { DescriptionCard } from "./description-card";
import { TicketEditForm } from "./edit-form";
import { LinkedAssetsTabContent } from "./linked-assets";
import { OverviewCard } from "./overview-card";
import { RawJsonListCard } from "./raw-json-list-card";
import { RelatedTicketsSection } from "./related-tickets";
import { ReadOnlyProvider } from "./shared";
import { SubTicketsSection } from "./sub-tickets";

// Re-exports so existing import sites (`./ticket-detail`) keep working.
export { AddCommentForm } from "./add-comment-form";
export { DepartmentMultiSelect } from "./department-multi-select";
export { TicketEditForm } from "./edit-form";
export { LinkedAssetsTable } from "./linked-assets-table";
export { OtherAssetWorkOrdersCard } from "./other-asset-work-orders";

const TAB_VALUES = [
  "details",
  "briefing",
  "assets",
  "remediations",
  "vulnerabilities",
] as const;

const TabCount = ({ n }: { n: number }) => (
  <Badge
    variant="secondary"
    className="ml-1.5 h-5 min-w-5 justify-center rounded-full px-1.5 text-xs font-semibold"
  >
    {n}
  </Badge>
);

const TicketDetailBody = ({
  id,
  embedded,
}: {
  id: string;
  embedded?: boolean;
}) => {
  const { data } = useSuspenseTrackingTicket(id);
  const [isEditing, setIsEditing] = useState(false);
  const { mutate: markSeen } = useMarkTicketSeen();
  // Inside the dashboard's modal the tab stays local, so it can't overwrite
  // the dashboard's own ?tab= in the URL.
  const urlTab = useQueryState(
    "tab",
    parseAsStringLiteral(TAB_VALUES).withDefault("details"),
  );
  const localTab = useState<(typeof TAB_VALUES)[number]>("details");
  const [tab, setTab] = embedded ? localTab : urlTab;
  const mitigationPlanId = useFeature("inbox.mitigation")
    ? data.mitigationPlanId
    : null;

  // Viewing a ticket marks its comments as seen for the current user, clearing
  // the unread-comments indicator. Upserts on (userId, ticketId) per mount.
  useEffect(() => {
    markSeen({ ticketId: id });
  }, [id, markSeen]);

  // A stale ?tab=briefing on a plan-less ticket would render a blank panel.
  useEffect(() => {
    if (tab === "briefing" && !mitigationPlanId) setTab("details");
  }, [tab, mitigationPlanId, setTab]);

  return (
    <EntityContainer
      className={embedded ? "p-0 md:p-0" : undefined}
      header={
        <div className="flex flex-col gap-3">
          {!embedded && (
            <Breadcrumb>
              <BreadcrumbList>
                <BreadcrumbItem>
                  <BreadcrumbLink href="/tracking">Work Orders</BreadcrumbLink>
                </BreadcrumbItem>
                {data.parent && (
                  <>
                    <BreadcrumbSeparator>
                      <SlashIcon className="size-3" />
                    </BreadcrumbSeparator>
                    <BreadcrumbItem>
                      <BreadcrumbLink href={`/tracking/${data.parent.id}`}>
                        {data.parent.summary}
                      </BreadcrumbLink>
                    </BreadcrumbItem>
                  </>
                )}
                <BreadcrumbSeparator>
                  <SlashIcon className="size-3" />
                </BreadcrumbSeparator>
                <BreadcrumbItem>
                  <BreadcrumbPage className="max-w-md truncate">
                    {data.summary}
                  </BreadcrumbPage>
                </BreadcrumbItem>
              </BreadcrumbList>
            </Breadcrumb>
          )}

          <div className="flex items-start gap-3">
            <h1
              className={cn(
                "min-w-0 flex-1 text-xl font-semibold md:text-2xl",
                embedded && "pr-10",
              )}
            >
              {data.summary}
            </h1>
            {!isEditing && !embedded && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setIsEditing(true)}
              >
                <PencilIcon className="size-3.5" />
                Edit
              </Button>
            )}
          </div>
        </div>
      }
    >
      {isEditing ? (
        <TicketEditForm data={data} onCancel={() => setIsEditing(false)} />
      ) : (
        <Tabs
          value={tab}
          onValueChange={(v) => setTab(v as (typeof TAB_VALUES)[number])}
        >
          <TabsList variant="line-primary">
            <TabsTrigger value="details">Details</TabsTrigger>
            {mitigationPlanId && !embedded && (
              <TabsTrigger value="briefing">Briefing</TabsTrigger>
            )}
            <TabsTrigger value="assets">
              Assets
              <TabCount n={data.assets.length} />
            </TabsTrigger>
            <TabsTrigger value="remediations">
              Remediations
              <TabCount n={data.remediations.length} />
            </TabsTrigger>
            <TabsTrigger value="vulnerabilities">
              Vulnerabilities
              <TabCount n={data.vulnerabilities.length} />
            </TabsTrigger>
          </TabsList>

          <TabsContent value="details" className="mt-4 flex flex-col gap-4">
            <OverviewCard data={data} />
            <DescriptionCard data={data} />
            <SubTicketsSection
              parentId={data.id}
              childTickets={data.children}
            />
            <AdditionalDetailsCard assets={data.assets.map((a) => a.asset)} />
            <RelatedTicketsSection
              ticketId={data.id}
              relatedTickets={data.relatedTickets}
            />
            <TicketActivityTimeline
              ticketId={data.id}
              comments={data.comments}
              history={data.history}
              rescheduleRequests={data.rescheduleRequests}
              creation={{
                advisoryTitle: data.notification?.title ?? null,
                displayId: data.vulnerabilities[0]?.displayId ?? null,
                externalId: data.externalMapping?.externalId ?? null,
              }}
            />
          </TabsContent>

          {mitigationPlanId && (
            <TabsContent value="briefing" className="mt-4">
              <BriefingPanel planId={mitigationPlanId} />
            </TabsContent>
          )}

          <TabsContent value="assets" className="mt-4 flex flex-col gap-4">
            <Suspense fallback={<LoadingView message="Loading assets..." />}>
              <LinkedAssetsTabContent
                ticketId={data.id}
                assetTickets={data.assets}
              />
            </Suspense>
          </TabsContent>

          <TabsContent value="remediations" className="mt-4">
            <RawJsonListCard
              items={data.remediations}
              emptyMessage="No remediations linked to this work order."
            />
          </TabsContent>

          <TabsContent value="vulnerabilities" className="mt-4">
            <RawJsonListCard
              items={data.vulnerabilities}
              emptyMessage="No vulnerabilities linked to this work order."
            />
          </TabsContent>
        </Tabs>
      )}
    </EntityContainer>
  );
};

export const TicketDetailContent = (props: {
  id: string;
  embedded?: boolean;
}) => (
  <ReadOnlyProvider value={!!props.embedded}>
    <TicketDetailBody {...props} />
  </ReadOnlyProvider>
);

export const TicketDetailPage = ({
  id,
  embedded,
}: {
  id: string;
  embedded?: boolean;
}) => {
  return (
    <CategoryColorProvider>
      <TicketDetailContent id={id} embedded={embedded} />
    </CategoryColorProvider>
  );
};

export const TicketDetailLoading = () => (
  <LoadingView message="Loading ticket..." />
);
export const TicketDetailError = () => (
  <ErrorView message="Error loading ticket" />
);
