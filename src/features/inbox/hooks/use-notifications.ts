"use client";

import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { PAGINATION } from "@/config/constants";
import { getAssetTitle } from "@/features/assets/utils";
import type { LinkedEntity } from "@/lib/linked-entity";
import { useTRPC } from "@/trpc/client";
import type { AffectedAssetsSummary } from "../types";
import { useNotificationsParams } from "./use-notifications-params";

export const useSuspenseNotifications = () => {
  const trpc = useTRPC();
  const [params] = useNotificationsParams();
  return useSuspenseQuery(trpc.notifications.getMany.queryOptions(params));
};

/**
 * One page of the notifications linked to an asset or a vulnerability. The
 * drawer tables show no Assets column, so the page skips the asset counts.
 */
export const useLinkedNotifications = (
  entity: LinkedEntity,
  page: number,
  options: { enabled?: boolean } = {},
) => {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.notifications.getMany.queryOptions({
      ...entity,
      page,
      pageSize: PAGINATION.DEFAULT_PAGE_SIZE,
      withAssetCounts: false,
    }),
    placeholderData: keepPreviousData,
    ...options,
  });
};

export const useSuspenseNotification = (id: string) => {
  const trpc = useTRPC();
  return useSuspenseQuery(trpc.notifications.getOne.queryOptions({ id }));
};

/** Paginated asset rows for one (matching, bucket) on the affected-assets tab. */
export const useAffectedAssetsPage = (args: {
  notificationId: string;
  matchingId: string;
  bucket: keyof AffectedAssetsSummary;
  page: number;
  pageSize: number;
}) => {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.notifications.getAffectedAssetsPage.queryOptions(args),
    placeholderData: keepPreviousData,
  });
};

export const useMarkNotificationRead = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.notifications.markRead.mutationOptions({
      onSuccess: (_data, variables) => {
        queryClient.invalidateQueries(trpc.notifications.getMany.queryFilter());
        queryClient.invalidateQueries(
          trpc.notifications.getOne.queryFilter({
            id: variables.notificationId,
          }),
        );
      },
    }),
  );
};

export const useMarkMatchIncorrect = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.notifications.markMatchIncorrect.mutationOptions({
      onSuccess: (_data, variables) => {
        queryClient.invalidateQueries(trpc.notifications.getMany.queryFilter());
        queryClient.invalidateQueries(
          trpc.notifications.getOne.queryFilter({
            id: variables.notificationId,
          }),
        );
        queryClient.invalidateQueries(
          trpc.notifications.getAffectedAssetUtilization.queryFilter({
            notificationId: variables.notificationId,
          }),
        );
      },
      onError: (error) => {
        toast.error(`Failed to unlink match: ${error.message}`);
      },
    }),
  );
};

export const useUpdateNotification = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.notifications.update.mutationOptions({
      onSuccess: (_data, variables) => {
        queryClient.invalidateQueries(trpc.notifications.getMany.queryFilter());
        queryClient.invalidateQueries(
          trpc.notifications.getOne.queryFilter({ id: variables.id }),
        );
      },
      onError: (error) => {
        toast.error(`Failed to save change: ${error.message}`);
      },
    }),
  );
};

export const useVersionForManufacturerProduct = (args: {
  manufacturerId: string;
  productId: string;
}) => {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.notifications.getVersionForManufacturerProduct.queryOptions(args),
    // A version belongs to a product, so no product means no versions.
    enabled: Boolean(args.manufacturerId && args.productId),
  });
};

export const useAnswerAssetVersion = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.assets.update.mutationOptions({
      onSuccess: (data, variables) => {
        const label = getAssetTitle(data);
        const version = variables.device?.version;
        if (version && "name" in version) {
          toast.success(`${label} set to version ${version.name}`);
        } else if (version && "status" in version) {
          toast.success(
            `${label} marked version ${version.status === "UNSURE" ? "not sure" : "unknown"}`,
          );
        } else {
          toast.success(`${label} updated`);
        }
        queryClient.invalidateQueries({
          queryKey: [["notifications", "getOne"]],
        });
        queryClient.invalidateQueries({
          queryKey: [["notifications", "getAffectedAssetsPage"]],
        });
      },
      onError: (error) => {
        toast.error(`Failed to update version: ${error.message}`);
      },
    }),
  );
};

export const useAffectedfAssetUtilization = (notificationId: string) => {
  const trpc = useTRPC();
  return useQuery(
    trpc.notifications.getAffectedAssetUtilization.queryOptions({
      notificationId,
    }),
  );
};
