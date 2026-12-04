"use client";

import {
  keepPreviousData,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { PAGINATION } from "@/config/constants";
import { useTRPC } from "@/trpc/client";
import { useDeviceArtifactsParams } from "./use-device-artifacts-params";

/**
 * Invalidate every DeviceArtifact list: the Device Artifacts page and the
 * asset drawers. One record can apply to many assets, so no drawer is skipped.
 */
const invalidateDeviceArtifactQueries = (
  queryClient: QueryClient,
  trpc: ReturnType<typeof useTRPC>,
  { includeGetOne = false }: { includeGetOne?: boolean } = {},
) => {
  queryClient.invalidateQueries(trpc.deviceArtifacts.getMany.queryFilter());
  queryClient.invalidateQueries(
    trpc.deviceArtifacts.getManyByAsset.queryFilter(),
  );
  if (includeGetOne) {
    queryClient.invalidateQueries(trpc.deviceArtifacts.getOne.queryFilter());
  }
};

/**
 * Hook to fetch all deviceArtifacts using suspense
 */
export const useSuspenseDeviceArtifacts = () => {
  const trpc = useTRPC();
  const [params] = useDeviceArtifactsParams();

  return useSuspenseQuery(trpc.deviceArtifacts.getMany.queryOptions(params));
};

/**
 * Hook to create a new DeviceArtifact
 */
export const useCreateDeviceArtifact = () => {
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return useMutation(
    trpc.deviceArtifacts.create.mutationOptions({
      onSuccess: (data) => {
        toast.success(`DeviceArtifact "${data.deviceArtifact.role}" created`);
        invalidateDeviceArtifactQueries(queryClient, trpc);
      },
      onError: (error) => {
        toast.error(`Failed to create DeviceArtifact: ${error.message}`);
      },
    }),
  );
};

/**
 * Hook to update an DeviceArtifact
 */
export const useUpdateDeviceArtifact = () => {
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return useMutation(
    trpc.deviceArtifacts.update.mutationOptions({
      onSuccess: (data) => {
        toast.success(`DeviceArtifact "${data.role}" updated`);
        invalidateDeviceArtifactQueries(queryClient, trpc, {
          includeGetOne: true,
        });
      },
      onError: (error) => {
        toast.error(`Failed to update DeviceArtifact: ${error.message}`);
      },
    }),
  );
};

/**
 * Hook to remove an DeviceArtifact
 */
export const useRemoveDeviceArtifact = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.deviceArtifacts.remove.mutationOptions({
      onSuccess: (data) => {
        toast.success(`DeviceArtifact "${data.role}" removed`);
        invalidateDeviceArtifactQueries(queryClient, trpc, {
          includeGetOne: true,
        });
      },
      onError: (error) => {
        toast.error(`Failed to remove DeviceArtifact: ${error.message}`);
      },
    }),
  );
};

/**
 * Hook to fetch a single DeviceArtifact using suspense
 */
export const useSuspenseDeviceArtifact = (id: string) => {
  const trpc = useTRPC();
  return useSuspenseQuery(trpc.deviceArtifacts.getOne.queryOptions({ id }));
};

/** One page of the device artifacts whose matchings apply to an asset. */
export const useAssetDeviceArtifacts = (
  assetId: string,
  page: number,
  options: { enabled?: boolean } = {},
) => {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.deviceArtifacts.getManyByAsset.queryOptions({
      assetId,
      page,
      pageSize: PAGINATION.DEFAULT_PAGE_SIZE,
    }),
    placeholderData: keepPreviousData,
    ...options,
  });
};

/** The scopes an upload from the asset can apply to, with their asset counts. */
export const useUploadScopes = (assetId: string) => {
  const trpc = useTRPC();
  return useQuery(trpc.deviceArtifacts.uploadScopes.queryOptions({ assetId }));
};

/**
 * The records and upload URLs for files dropped on the asset drawer. The
 * dialog reports success and invalidates once the files are in storage, so
 * this hook only reports the failure to prepare.
 */
export const useCreateDeviceArtifactsForAsset = () => {
  const trpc = useTRPC();
  return useMutation(
    trpc.deviceArtifacts.createForAsset.mutationOptions({
      onError: (error) => {
        toast.error(`Could not prepare the upload: ${error.message}`);
      },
    }),
  );
};

/** Remove a record without a toast, for a record whose upload failed. */
export const useDiscardDeviceArtifact = () => {
  const trpc = useTRPC();
  return useMutation(trpc.deviceArtifacts.remove.mutationOptions());
};

/** For a caller that invalidates on its own schedule, such as the upload dialog. */
export const useInvalidateDeviceArtifacts = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return () => invalidateDeviceArtifactQueries(queryClient, trpc);
};
