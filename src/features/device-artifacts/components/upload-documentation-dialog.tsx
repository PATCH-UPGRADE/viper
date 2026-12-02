"use client";

import { FileTextIcon, UploadIcon, XIcon } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldTitle,
} from "@/components/ui/field";
import { Progress } from "@/components/ui/progress";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import type { CanonicalRef } from "@/lib/markdown";
import { displayName } from "@/lib/markdown/device-group";
import { formatFileSize, plural } from "@/lib/utils";
import {
  useCreateDeviceArtifactsForAsset,
  useDiscardDeviceArtifact,
  useInvalidateDeviceArtifacts,
  useUploadScopes,
} from "../hooks/use-device-artifacts";
import { scopesForAsset, type UploadScope } from "../upload-scope";
import { uploadFileToS3 } from "../upload-to-s3";

export type UploadDialogAsset = {
  id: string;
  manufacturerId: string | null;
  productId: string | null;
  versionId: string | null;
  manufacturer: CanonicalRef;
  product: CanonicalRef;
  version: CanonicalRef;
};

type FileState = {
  file: File;
  /** Percent, so a progress event that moves the bar less than 1% is dropped. */
  progress: number;
  error?: string;
};

/** The two lines of a scope option, in the asset's own names. */
function scopeText(asset: UploadDialogAsset, scope: UploadScope) {
  const manufacturer = displayName(asset.manufacturer) ?? "unknown";
  const product = displayName(asset.product) ?? "unknown";
  const version = displayName(asset.version) ?? "unknown";
  switch (scope) {
    case "version":
      return {
        title: `Only ${product} ${version}`,
        detail: `Assets on other ${product} versions won't show it.`,
      };
    case "product":
      return {
        title: `All versions of ${product}`,
        detail: `Every ${manufacturer} ${product}, whatever version it runs.`,
      };
    case "manufacturer":
      return {
        title: `All ${manufacturer} devices`,
        detail: `Every ${manufacturer} device, whatever product it is.`,
      };
  }
}

const assetCountText = (count: number) =>
  `${count} ${plural("asset", count)} in your inventory`;

/**
 * Files dropped on the asset drawer, and the one question before they go up:
 * which devices the documents apply to. The records are created first, then
 * each file goes straight to storage. A file that fails has its record removed
 * again, so the tab never lists a document that is not there.
 */
export function UploadDocumentationDialog({
  asset,
  files: initialFiles,
  onClose,
}: {
  asset: UploadDialogAsset;
  files: File[];
  onClose: () => void;
}) {
  const scopes = scopesForAsset(asset);
  const [files, setFiles] = useState<FileState[]>(() =>
    initialFiles.map((file) => ({ file, progress: 0 })),
  );
  const [scope, setScope] = useState<UploadScope | undefined>(scopes[0]);
  const [phase, setPhase] = useState<"pick" | "uploading" | "failed">("pick");
  const counts = useUploadScopes(asset.id);
  const create = useCreateDeviceArtifactsForAsset();
  const discard = useDiscardDeviceArtifact();
  const invalidate = useInvalidateDeviceArtifacts();
  const radioId = useId();
  const count = files.length;
  const busy = phase === "uploading";

  const setFile = (index: number, patch: Partial<FileState>) =>
    setFiles((prev) =>
      prev.map((state, i) => (i === index ? { ...state, ...patch } : state)),
    );
  const setProgress = (index: number, fraction: number) => {
    const progress = Math.round(fraction * 100);
    setFiles((prev) =>
      prev[index]?.progress === progress
        ? prev
        : prev.map((state, i) =>
            i === index ? { ...state, progress } : state,
          ),
    );
  };

  const upload = async () => {
    if (!scope || count === 0) return;
    setPhase("uploading");
    const result = await create
      .mutateAsync({
        assetId: asset.id,
        scope,
        files: files.map(({ file }) => ({ name: file.name, size: file.size })),
      })
      .catch(() => null);
    if (!result) {
      setPhase("pick");
      return;
    }

    const outcomes = await Promise.all(
      result.uploads.map(async (target, index) => {
        try {
          await uploadFileToS3(files[index].file, target.uploadUrl, (p) =>
            setProgress(index, p),
          );
          return true;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          const discarded = await discard
            .mutateAsync({ id: target.deviceArtifactId })
            .then(
              () => true,
              () => false,
            );
          // The tab's row menu is the retry for a record that stayed behind.
          setFile(index, {
            error: discarded
              ? message
              : `${message} Its record stayed in the list. Remove it from the row menu.`,
          });
          return false;
        }
      }),
    );
    invalidate();

    const uploaded = outcomes.filter(Boolean).length;
    if (uploaded === outcomes.length) {
      toast.success(`${uploaded} ${plural("file", uploaded)} uploaded`);
      onClose();
    } else {
      setPhase("failed");
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Upload documentation</DialogTitle>
        </DialogHeader>

        <ul className="flex max-h-64 flex-col divide-y overflow-y-auto rounded-md border">
          {files.map((state, index) => (
            <li
              key={`${state.file.name}-${index}`}
              className="flex flex-col gap-1.5 px-3 py-2"
            >
              <div className="flex items-center gap-2 text-sm">
                <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">
                  {state.file.name}
                </span>
                <span className="text-xs text-muted-foreground">
                  {formatFileSize(state.file.size)}
                </span>
                {phase === "pick" && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-6"
                    aria-label={`Remove ${state.file.name}`}
                    onClick={() =>
                      setFiles((prev) => prev.filter((_, i) => i !== index))
                    }
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                )}
              </div>
              {phase !== "pick" && !state.error && (
                <Progress value={state.progress} className="h-1.5" />
              )}
              {state.error && (
                <p className="text-xs text-destructive">{state.error}</p>
              )}
            </li>
          ))}
          {count === 0 && (
            <li className="px-3 py-2 text-sm text-muted-foreground">
              No files left to upload.
            </li>
          )}
        </ul>

        {scopes.length === 0 ? (
          <p className="text-sm text-destructive">
            This asset has no manufacturer, so its documents have nothing to
            apply to.
          </p>
        ) : (
          <fieldset disabled={phase !== "pick"} className="flex flex-col gap-2">
            <legend className="mb-2 text-sm font-medium">
              Which devices does this documentation apply to?
            </legend>
            <RadioGroup
              value={scope}
              onValueChange={(value) => setScope(value as UploadScope)}
              className="gap-2"
            >
              {scopes.map((option) => {
                const text = scopeText(asset, option);
                const found = counts.data?.find((c) => c.scope === option);
                const id = `${radioId}-${option}`;
                return (
                  <FieldLabel key={option} htmlFor={id}>
                    <Field orientation="horizontal">
                      <RadioGroupItem value={option} id={id} />
                      <FieldContent>
                        <FieldTitle className="flex-wrap items-baseline gap-x-2">
                          {text.title}
                          {found && (
                            <span className="whitespace-nowrap text-xs font-normal text-muted-foreground">
                              {assetCountText(found.assetCount)}
                            </span>
                          )}
                        </FieldTitle>
                        <FieldDescription className="text-xs">
                          {text.detail}
                        </FieldDescription>
                      </FieldContent>
                    </Field>
                  </FieldLabel>
                );
              })}
            </RadioGroup>
          </fieldset>
        )}

        <DialogFooter>
          {phase === "failed" ? (
            <Button onClick={onClose}>Close</Button>
          ) : (
            <>
              <Button variant="outline" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              <Button onClick={upload} disabled={busy || !scope || count === 0}>
                <UploadIcon />
                {busy
                  ? "Uploading…"
                  : `Upload ${count} ${plural("file", count)}`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
