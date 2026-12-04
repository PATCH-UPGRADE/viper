import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useDeferredValue, useState } from "react";
import { toast } from "sonner";
import {
  NEW_VULNERABLE_ASSETS_POLL_INTERVAL_MS,
  RECENT_ASSET_WINDOW_MS,
} from "@/config/constants";
import { useTRPC } from "@/trpc/client";
import type { AssetsVulnsInput } from "../types";
import { getAssetTitle } from "../utils";
import { useAssetsParams } from "./use-asset-params";

/**
 * Hook to fetch all assets using suspense
 */
export const useSuspenseAssets = () => {
  const trpc = useTRPC();
  const [params] = useAssetsParams();

  return useSuspenseQuery(trpc.assets.getManyInternal.queryOptions(params));
};

/**
 * Queries with deferred params, so a page or search change keeps the list
 * mounted (and the table shows "Loading...") instead of suspending the page.
 */
export const useSuspenseAssetsDashboard = () => {
  const trpc = useTRPC();
  const [params] = useAssetsParams();
  const deferredParams = useDeferredValue(params);

  const { data, isFetching } = useSuspenseQuery(
    trpc.assets.getManyDashboardInternal.queryOptions(deferredParams),
  );
  return { data, isFetching: isFetching || params !== deferredParams };
};

export const useNewVulnerableAssets = (
  recentAssetWindowMs: number = RECENT_ASSET_WINDOW_MS,
) => {
  const trpc = useTRPC();
  const [params] = useAssetsParams();
  const [createdAfter] = useState(
    () => new Date(Date.now() - recentAssetWindowMs),
  );
  return useQuery({
    ...trpc.assets.getRecentVulnerableInternal.queryOptions({
      pageSize: params.pageSize,
      createdAfter,
    }),
    refetchInterval: NEW_VULNERABLE_ASSETS_POLL_INTERVAL_MS,
  });
};

export const useSuspenseAssetIssueMetrics = () => {
  const trpc = useTRPC();
  return useSuspenseQuery(trpc.assets.getIssueMetricsInternal.queryOptions());
};

/**
 * The assets a workflow node covers, with their vulnerabilities. Not a
 * suspense query: a node's ids change when its dialog saves, and a suspended
 * node would swap the whole editor for the page's Suspense fallback while
 * the dialog closes. The previous result stays until the new one arrives.
 */
export const useAssetsVulns = (params: AssetsVulnsInput) => {
  const trpc = useTRPC();

  return useQuery({
    ...trpc.assets.getManyWithVulns.queryOptions(params),
    placeholderData: keepPreviousData,
  });
};

/**
 * Hook to create a new asset
 */
export const useCreateAsset = () => {
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return useMutation(
    trpc.assets.create.mutationOptions({
      onSuccess: (data) => {
        toast.success(`Asset "${getAssetTitle(data)}" created`);
        // Invalidate all getMany queries regardless of params (page, search, etc.)
        queryClient.invalidateQueries({
          predicate: (query) => {
            const baseKey = trpc.assets.getManyInternal.queryKey();
            return query.queryKey[0] === baseKey[0];
          },
        });
      },
      onError: (error) => {
        toast.error(`Failed to create asset: ${error.message}`);
      },
    }),
  );
};

/**
 * Hook to update an asset
 */
export const useUpdateAsset = () => {
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return useMutation(
    trpc.assets.update.mutationOptions({
      onSuccess: (data) => {
        toast.success(`Asset "${getAssetTitle(data)}" updated`);
        // Invalidate all getMany and getOne queries regardless of params
        queryClient.invalidateQueries({
          predicate: (query) => {
            const getManyInternalKey = trpc.assets.getManyInternal.queryKey();
            const getOneKey = trpc.assets.getOne.queryKey();
            return (
              query.queryKey[0] === getManyInternalKey[0] ||
              query.queryKey[0] === getOneKey[0]
            );
          },
        });
      },
      onError: (error) => {
        toast.error(`Failed to update asset: ${error.message}`);
      },
    }),
  );
};

/**
 * Hook to remove an asset
 */
export const useRemoveAsset = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.assets.remove.mutationOptions({
      onSuccess: (data) => {
        toast.success(`Asset "${getAssetTitle(data)}" removed`);
        // Invalidate all getMany and getOne queries regardless of params
        queryClient.invalidateQueries({
          predicate: (query) => {
            const getManyInternalKey = trpc.assets.getManyInternal.queryKey();
            const getOneKey = trpc.assets.getOne.queryKey();
            return (
              query.queryKey[0] === getManyInternalKey[0] ||
              query.queryKey[0] === getOneKey[0]
            );
          },
        });
      },
      onError: (error) => {
        toast.error(`Failed to remove asset: ${error.message}`);
      },
    }),
  );
};

/**
 * Hook to fetch a single asset using suspense
 */
export const useSuspenseAsset = (id: string) => {
  const trpc = useTRPC();
  return useSuspenseQuery(trpc.assets.getOne.queryOptions({ id }));
};

// for utilization grid
export const useAssetUtilization = (assetIds: string[]) => {
  const trpc = useTRPC();
  return useQuery(
    trpc.assets.getUtilizationGrid.queryOptions(
      { assetIds },
      { enabled: assetIds.length > 0 },
    ),
  );
};

/** What each source says about an asset, and its history: the drawer's provenance. */
export const useAssetProvenance = (assetId: string) => {
  const trpc = useTRPC();
  return useQuery(
    trpc.assets.getProvenanceInternal.queryOptions({ id: assetId }),
  );
};
