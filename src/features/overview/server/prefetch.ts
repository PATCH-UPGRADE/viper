import "server-only";
import { prefetchDebrief } from "@/features/debrief/server/prefetch";
import { isEnabled } from "@/lib/features/server";
import { prefetch, trpc } from "@/trpc/server";

export const prefetchOverview = () => {
  if (isEnabled("debrief")) prefetchDebrief();
  prefetch(trpc.overview.suggestedNotifications.queryOptions());
  prefetch(trpc.overview.recentUpdates.queryOptions());
  return prefetch(trpc.overview.suggestedWorkOrders.queryOptions());
};
