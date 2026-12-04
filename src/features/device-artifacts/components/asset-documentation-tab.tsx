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
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  type AssetNameFields,
  getAssetIdentifier,
} from "@/features/assets/utils";
import { ownerName } from "@/features/integrations/owner-name";
import { usePagedRows } from "@/hooks/use-paged-rows";
import { authClient } from "@/lib/auth-client";
import { relativeTime } from "@/lib/date-utils";
import { fileExtensionLabel, formatFileSize } from "@/lib/utils";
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
 * through the tab's drop zone. Without a known product there is nothing an
 * upload can apply to, so the banner's button is disabled and says why.
 */
export function AssetDocumentationTab({
  asset,
  onFilesChosen,
}: {
  asset: AssetNameFields & { productId: string | null };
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
        canUpload={asset.productId !== null}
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
  canUpload,
  onFilesChosen,
}: {
  identifier: string;
  canUpload: boolean;
  onFilesChosen: (files: File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const button = (
    <Button
      variant="outline"
      disabled={!canUpload}
      onClick={() => input.current?.click()}
    >
      Choose files
    </Button>
  );
  return (
    <div className="mb-4 flex items-center gap-3 rounded-md border px-4 py-3">
      <UploadIcon className="size-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">
          Add documentation for {identifier}
        </div>
        <p className="text-xs text-muted-foreground">
          {canUpload
            ? "Drop files anywhere on this drawer or choose them. You'll specify what device versions your documentation applies to."
            : "Documentation applies to a product or one of its versions."}
        </p>
      </div>
      {canUpload ? (
        button
      ) : (
        <Tooltip>
          {/* A disabled button gets no pointer events, so the wrapper takes
              the hover and the focus for the tooltip. */}
          <TooltipTrigger asChild>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users must be able to reach the tooltip that explains the disabled button. */}
            <span tabIndex={0} className="rounded-md">
              {button}
            </span>
          </TooltipTrigger>
          <TooltipContent className="max-w-xs">
            This asset has no known product, so there is nothing the
            documentation can apply to.
          </TooltipContent>
        </Tooltip>
      )}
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
  const uploader = ownerName(record.user, record.externalMappings);
  // A record created by a sync has no owner, so no one can remove it as theirs.
  const isOwner = record.user !== null && currentUserId === record.user.id;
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
              <Badge variant="secondary">
                {fileExtensionLabel(artifact.name, artifact.artifactType)}
              </Badge>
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
