import { Suspense } from "react";
import { ReportingErrorBoundary } from "@/components/reporting-error-boundary";
import {
  NotificationDetailError,
  NotificationDetailLoading,
  NotificationDetailPage,
} from "@/features/inbox/components/notification-detail";
import { prefetchNotification } from "@/features/inbox/server/prefetch";
import { prefetchMitigationPlans } from "@/features/mitigation/server/prefetch";
import { prefetchCategoryColors } from "@/features/tag-colors/server/prefetch";
import { requireAuth } from "@/lib/auth-utils";
import { isEnabled } from "@/lib/features/server";
import { HydrateClient } from "@/trpc/server";

interface PageProps {
  params: Promise<{ id: string }>;
}

const Page = async ({ params }: PageProps) => {
  await requireAuth();
  const { id } = await params;
  await Promise.all([
    prefetchNotification(id),
    isEnabled("inbox.mitigation") ? prefetchMitigationPlans(id) : undefined,
    prefetchCategoryColors(),
  ]);

  return (
    <HydrateClient>
      <ReportingErrorBoundary fallback={<NotificationDetailError />}>
        <Suspense fallback={<NotificationDetailLoading />}>
          <NotificationDetailPage id={id} />
        </Suspense>
      </ReportingErrorBoundary>
    </HydrateClient>
  );
};

export default Page;
