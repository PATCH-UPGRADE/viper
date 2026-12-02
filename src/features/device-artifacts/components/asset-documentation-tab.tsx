"use client";

import {
  BookOpenIcon,
  DownloadIcon,
  FileTextIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import { DrawerEmptyState } from "@/components/dashboard-drawers";
import {
  FramedTable,
  LoadMoreButton,
  TableErrorRow,
  TableStatusRow,
} from "@/components/paged-table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { MoreVerticalDropdownMenu } from "@/components/ui/dropdown-menu";
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  type AssetNameFields,
  getAssetIdentifier,
} from "@/features/assets/utils";
import { usePagedRows } from "@/hooks/use-paged-rows";
import { authClient } from "@/lib/auth-client";
import { relativeTime } from "@/lib/date-utils";
import { formatFileSize } from "@/lib/utils";
import {
  useAssetDeviceArtifacts,
  useRemoveDeviceArtifact,
} from "../hooks/use-device-artifacts";
import type { DeviceArtifactResponse } from "../types";
import { appliesToLabel } from "../upload-scope";

const COLUMN_COUNT = 4;

/**
 * The device artifacts that apply to the asset a drawer is open on, one row
 * per file, behind a "load more" button, under a banner that takes files.
 * A drop anywhere on the drawer goes to the same handler as `onFilesChosen`,
 * through the tab's drop zone.
 */
export function AssetDocumentationTab({
  asset,
  onFilesChosen,
}: {
  asset: AssetNameFields;
  onFilesChosen: (files: File[]) => void;
}) {
  const [page, setPage] = useState(1);
  const { data, isLoading, isFetching, isError, refetch } =
    useAssetDeviceArtifacts(asset.id, page);
  const { data: session } = authClient.useSession();
  const records = usePagedRows(data);
  const rows = records.flatMap((record) =>
    record.artifacts.map((wrapper) => ({ record, wrapper })),
  );

  return (
    <>
      <UploadBanner
        identifier={getAssetIdentifier(asset)}
        onFilesChosen={onFilesChosen}
      />
      {data && data.totalCount === 0 ? (
        <div className="min-h-60">
          <DrawerEmptyState
            icon={BookOpenIcon}
            message="No documentation applies to this asset yet"
          />
        </div>
      ) : (
        <>
          <FramedTable>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Name</TableHead>
                <TableHead className="w-[200px]">Applies to</TableHead>
                <TableHead className="w-[190px]">Uploaded</TableHead>
                <TableHead className="w-12" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map(({ record, wrapper }) => (
                <DocumentRow
                  key={wrapper.id}
                  record={record}
                  wrapper={wrapper}
                  currentUserId={session?.user.id}
                  onRemoved={() => setPage(1)}
                />
              ))}
              {isLoading && (
                <TableStatusRow colSpan={COLUMN_COUNT}>
                  Loading documentation…
                </TableStatusRow>
              )}
              {isError && (
                <TableErrorRow colSpan={COLUMN_COUNT} onRetry={() => refetch()}>
                  Failed to load documentation.
                </TableErrorRow>
              )}
            </TableBody>
          </FramedTable>
          {data?.hasNextPage && (
            <LoadMoreButton
              loaded={records.length}
              total={data.totalCount}
              isFetching={isFetching}
              onClick={() => setPage((p) => p + 1)}
            />
          )}
        </>
      )}
    </>
  );
}

function UploadBanner({
  identifier,
  onFilesChosen,
}: {
  identifier: string;
  onFilesChosen: (files: File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="mb-4 flex items-center gap-3 rounded-md border px-4 py-3">
      <UploadIcon className="size-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">
          Add documentation for {identifier}
        </div>
        <p className="text-xs text-muted-foreground">
          Drop files anywhere on this drawer or choose them. You'll specify what
          device versions your documentation applies to.
        </p>
      </div>
      <Button variant="outline" onClick={() => input.current?.click()}>
        Choose files
      </Button>
      <input
        ref={input}
        type="file"
        multiple
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          // Reset, so choosing the same file again fires a change event.
          event.target.value = "";
          if (files.length > 0) onFilesChosen(files);
        }}
      />
    </div>
  );
}

/** The chip text: the file extension, or the artifact type when there is none. */
function fileKind(
  artifact: DeviceArtifactResponse["artifacts"][number]["latestArtifact"],
): string {
  const extension = artifact.name?.match(/\.([a-z0-9]{1,5})$/i)?.[1];
  return extension ? extension.toUpperCase() : artifact.artifactType;
}

/**
 * `onRemoved` restarts the list at page 1. Only the page in view refetches on
 * invalidation, so a removed row on an earlier loaded page would stay.
 */
function DocumentRow({
  record,
  wrapper,
  currentUserId,
  onRemoved,
}: {
  record: DeviceArtifactResponse;
  wrapper: DeviceArtifactResponse["artifacts"][number];
  currentUserId: string | undefined;
  onRemoved: () => void;
}) {
  const remove = useRemoveDeviceArtifact();
  const artifact = wrapper.latestArtifact;
  const name = artifact.name || artifact.artifactType;
  const uploader =
    record.externalMappings[0]?.integration.name ?? record.user.name;
  const isOwner = currentUserId === record.user.id;
  const holdsOthers = record.artifacts.length > 1;

  return (
    <TableRow>
      <TableCell>
        <div className="flex items-start gap-2">
          <FileTextIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            {artifact.downloadUrl ? (
              <a
                href={artifact.downloadUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium hover:underline"
              >
                {name}
              </a>
            ) : (
              <span className="font-medium">{name}</span>
            )}
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="secondary">{fileKind(artifact)}</Badge>
              {artifact.size != null && (
                <span>{formatFileSize(Number(artifact.size))}</span>
              )}
              {artifact.versionNumber > 1 && (
                <span>v{artifact.versionNumber}</span>
              )}
            </div>
          </div>
        </div>
      </TableCell>
      <TableCell className="text-sm">
        {record.deviceGroupMatchings.map(appliesToLabel).join(", ") ||
          "Unknown device"}
      </TableCell>
      <TableCell className="text-sm">
        <div>{uploader}</div>
        <div className="text-xs text-muted-foreground">
          {relativeTime(artifact.createdAt)}
        </div>
      </TableCell>
      <TableCell className="text-right">
        <MoreVerticalDropdownMenu
          items={[
            artifact.downloadUrl
              ? {
                  label: "Download",
                  href: artifact.downloadUrl,
                  icon: <DownloadIcon />,
                }
              : null,
            {
              label: "Remove",
              icon: <Trash2Icon />,
              variant: "destructive",
              disabled: !isOwner || holdsOthers || remove.isPending,
              description: !isOwner
                ? "Only the uploader can remove it"
                : holdsOthers
                  ? `This record holds ${record.artifacts.length} files`
                  : undefined,
              onClick: () =>
                remove.mutate({ id: record.id }, { onSuccess: onRemoved }),
            },
          ]}
        />
      </TableCell>
    </TableRow>
  );
}

/** What the drawer shows over the tab while a file drags across it. */
export function DocumentationDropOverlay() {
  return (
    <div className="text-center">
      <div className="mx-auto mb-3 flex size-12 items-center justify-center rounded-full bg-primary text-primary-foreground">
        <UploadIcon className="size-5" />
      </div>
      <p className="text-base font-semibold">
        Drop to upload to asset documentation
      </p>
      <p className="mt-1 text-sm text-muted-foreground">
        You'll specify what device versions your documentation applies to.
      </p>
    </div>
  );
}
