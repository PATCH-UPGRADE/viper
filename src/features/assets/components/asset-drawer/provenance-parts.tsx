"use client";

import { atomWithStorage } from "jotai/utils";
import {
  BotIcon,
  CodeIcon,
  type LucideIcon,
  MailIcon,
  PlugIcon,
  UserIcon,
} from "lucide-react";
import { SourceList } from "@/components/sources";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { ProvenanceSource } from "@/generated/prisma";
import { relativeTime } from "@/lib/date-utils";
import { cn } from "@/lib/utils";
import {
  type AssetSourceView,
  type FieldSetter,
  sourceStatusText,
} from "../../provenance";

/**
 * Whether the overview shows who set each field. It is one choice for every
 * asset, kept in this browser. Storage can be unavailable, and then it lasts
 * until the page reloads.
 */
export const showFieldSourcesAtom = atomWithStorage(
  "viper:asset-show-field-sources",
  false,
);

/**
 * The order the user dragged the Sources tab's columns into, by asset id.
 * Assets have different sources, so it is kept per asset, in this browser
 * only. Storage can be unavailable, and then it lasts until the page reloads.
 */
export const sourceOrderAtom = atomWithStorage<Record<string, string[]>>(
  "viper:asset-source-order",
  {},
);

export const SOURCE_ICONS: Record<ProvenanceSource, LucideIcon> = {
  INTEGRATION: PlugIcon,
  MANUAL: UserIcon,
  API_CLIENT: CodeIcon,
  AUTOMATION: BotIcon,
  EMAIL: MailIcon,
};

export function SourceIcon({
  source,
  className,
}: {
  source: ProvenanceSource;
  className?: string;
}) {
  const Icon = SOURCE_ICONS[source];
  return (
    <Icon
      aria-hidden
      className={cn("size-3.5 shrink-0 text-muted-foreground", className)}
    />
  );
}

/** "3 days ago", without the "about" that hardly helps on a small line. */
export const shortAgo = (date: Date) =>
  relativeTime(date).replace(/^about /, "");

/**
 * "teamplay Fleet · 2 hours ago", named as the source list names it. The time
 * is when the source said it, as in the activity, and not when the row was
 * written.
 */
export const setByText = ({ item, label }: FieldSetter) =>
  `${label.name} · ${shortAgo(new Date(item.observedAt))}`;

/**
 * The small line under a field that says where its value came from. The icon
 * shows what kind of source it is, as in the source list, and so does the
 * hidden text before the name.
 */
export function FieldSourceLine({
  setter,
  fallback,
}: {
  setter: FieldSetter | null | undefined;
  /** Shown when no source set the field, e.g. "From Product". */
  fallback?: string;
}) {
  if (!setter && !fallback) return null;
  return (
    <div className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
      {setter && (
        <span title={setter.label.type} className="inline-flex">
          <SourceIcon source={setter.item.source} className="size-3" />
        </span>
      )}
      <span>
        {setter && <span className="sr-only">{setter.label.type}: </span>}
        {setter ? setByText(setter) : fallback}
      </span>
    </div>
  );
}

/**
 * Stands in for provenance that failed to load. Each view that shows a
 * loading state while `assets.getProvenanceInternal` runs shows this instead
 * once it has failed.
 */
export function ProvenanceLoadError({
  what,
  onRetry,
}: {
  /** What failed to load, e.g. "sources". */
  what: string;
  onRetry: () => void;
}) {
  return (
    <p
      role="alert"
      className="inline-flex items-center gap-2 text-sm text-muted-foreground"
    >
      Failed to load {what}.
      <Button variant="outline" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </p>
  );
}

/** Where VIPER gets its information about the asset, one row per source. */
export function AssetSourceList({
  sources,
  onRetry,
}: {
  sources: AssetSourceView[] | undefined;
  /** Set when the sources failed to load. */
  onRetry?: () => void;
}) {
  if (!sources && onRetry) {
    return <ProvenanceLoadError what="sources" onRetry={onRetry} />;
  }
  if (!sources) {
    return (
      <output aria-label="Loading sources" className="flex flex-col gap-2">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </output>
    );
  }
  return (
    <SourceList
      emptyMessage="No source has said anything about this asset."
      items={sources.map((view) => ({
        key: view.key,
        icon: SOURCE_ICONS[view.source],
        name: view.label,
        tag: view.removed
          ? "Removed"
          : view.source === "API_CLIENT"
            ? "API"
            : undefined,
        meta: sourceStatusText(view, shortAgo),
        links: view.links,
      }))}
    />
  );
}
