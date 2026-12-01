"use client";

import { useAtom } from "jotai";
import type { ReactNode } from "react";
import {
  DrawerField,
  DrawerFieldGrid,
  DrawerSection,
  DrawerSections,
} from "@/components/dashboard-drawers";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { CopyCode } from "@/components/ui/code";
import { Label } from "@/components/ui/label";
import { formatDateWithAgo } from "@/lib/date-utils";
import { parseLocation } from "@/lib/markdown";
import { sourceLabel } from "@/lib/provenance/display";
import type {
  ActivityEntry,
  AssetSourceView,
  FieldSetter,
  TrackedAssetField,
} from "../../provenance";
import type { AssetDashboardRow } from "../../types";
import {
  getAssetDeviceTypeLabel,
  UNKNOWN_DEVICE_TYPE_STRING,
  VERSION_STATUS_LABELS,
} from "../../utils";
import { AssetUtilizationHeatMapGridVertical } from "../asset-utilization-grid";
import { AssetActivitySection } from "./asset-activity";
import { NetworkFlowSection } from "./network-flow-section";
import {
  AssetSourceList,
  FieldSourceLine,
  SourceIcon,
  showFieldSourcesAtom,
} from "./provenance-parts";

export const assetStatusVariant = (status: AssetDashboardRow["status"]) =>
  status === "Active"
    ? "default"
    : status === "Decommissioned"
      ? "secondary"
      : "outline";

/** What the overview reads from `assets.getProvenanceInternal`. Undefined while it loads. */
export interface OverviewProvenance {
  sources: AssetSourceView[];
  activity: ActivityEntry[];
  /** Who set each field's current value, by field. */
  setters: Record<string, FieldSetter>;
}

function ShowSourcesToggle() {
  const [show, setShow] = useAtom(showFieldSourcesAtom);
  return (
    <div className="flex items-center gap-2">
      <Checkbox
        id="asset-show-field-sources"
        checked={show}
        onCheckedChange={(checked) => setShow(checked === true)}
      />
      <Label htmlFor="asset-show-field-sources" className="text-xs font-normal">
        Show sources
      </Label>
    </div>
  );
}

export function OverviewSection({
  asset,
  provenance,
  onCompare,
  onRetry,
}: {
  asset: AssetDashboardRow;
  provenance: OverviewProvenance | undefined;
  /** Opens the Sources tab. */
  onCompare: () => void;
  /** Set when the provenance failed to load. */
  onRetry?: () => void;
}) {
  const [showSources] = useAtom(showFieldSourcesAtom);

  /**
   * A tracked field, with who set it when sources are shown. A field no
   * source set has no line, except a column default.
   */
  const tracked = (
    field: TrackedAssetField,
    label: string,
    value: ReactNode,
    fallback?: string,
  ) => (
    <DrawerField
      label={label}
      footer={
        showSources &&
        provenance && (
          <FieldSourceLine
            setter={provenance.setters[field]}
            fallback={fallback}
          />
        )
      }
    >
      {value}
    </DrawerField>
  );

  /** A field that is `ignored`, so it has no history to show. */
  const untracked = (label: string, value: ReactNode) => (
    <DrawerField label={label}>{value}</DrawerField>
  );

  return (
    <DrawerSections>
      <DrawerSection title="Device Information" action={<ShowSourcesToggle />}>
        <DrawerFieldGrid>
          {tracked(
            "manufacturerId",
            "Manufacturer",
            asset.manufacturer?.canonicalDisplayName,
          )}
          {tracked("productId", "Product", asset.product?.canonicalDisplayName)}
          <DrawerField
            label="Device Type"
            footer={
              showSources &&
              provenance && (
                <FieldSourceLine setter={null} fallback="From Product" />
              )
            }
          >
            {getAssetDeviceTypeLabel(asset) ?? UNKNOWN_DEVICE_TYPE_STRING}
          </DrawerField>
          {tracked("versionId", "Version", asset.version?.canonicalDisplayName)}
          {tracked(
            "versionStatus",
            "Version Status",
            VERSION_STATUS_LABELS[asset.versionStatus],
            "Column default",
          )}
          {untracked("Role", asset.role)}
          {tracked("serialNumber", "Serial Number", asset.serialNumber)}
          {untracked(
            "Status",
            asset.status && (
              <Badge variant={assetStatusVariant(asset.status)}>
                {asset.status}
              </Badge>
            ),
          )}
          {tracked("location", "Location", parseLocation(asset.location))}
        </DrawerFieldGrid>
      </DrawerSection>

      <DrawerSection title="Network Information">
        <DrawerFieldGrid>
          {tracked("hostname", "Hostname", asset.hostname)}
          {tracked(
            "ip",
            "IP Address",
            asset.ip && <CopyCode>{asset.ip}</CopyCode>,
          )}
          {tracked(
            "macAddress",
            "MAC Address",
            asset.macAddress && <CopyCode>{asset.macAddress}</CopyCode>,
          )}
          {untracked("Network Segment", asset.networkSegment)}
        </DrawerFieldGrid>
      </DrawerSection>

      <DrawerSection
        title="Sources"
        description="Where VIPER gets its information about this asset from"
        action={
          <Button variant="outline" size="sm" onClick={onCompare}>
            Compare fields by source
          </Button>
        }
      >
        <AssetSourceList sources={provenance?.sources} onRetry={onRetry} />
      </DrawerSection>

      <DrawerSection title="Device Utilization">
        <div className="overflow-x-auto">
          <AssetUtilizationHeatMapGridVertical
            utilization={asset.utilization}
          />
        </div>
      </DrawerSection>

      <NetworkFlowSection assetId={asset.id} />

      <DrawerSection title="Metadata">
        <DrawerFieldGrid className="sm:grid-cols-1 lg:grid-cols-1">
          <DrawerField label="Created">
            {formatDateWithAgo(asset.createdAt)}
            {asset.creator && (
              <div className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                <SourceIcon source={asset.creator.source} className="size-3" />
                <span>By {sourceLabel(asset.creator).name}</span>
              </div>
            )}
          </DrawerField>
          <DrawerField label="Last Updated">
            {formatDateWithAgo(asset.updatedAt)}
          </DrawerField>
          <DrawerField label="Asset ID">
            <CopyCode>{asset.id}</CopyCode>
          </DrawerField>
        </DrawerFieldGrid>
      </DrawerSection>

      <AssetActivitySection
        key={asset.id}
        entries={provenance?.activity}
        sources={provenance?.sources}
        onRetry={onRetry}
      />
    </DrawerSections>
  );
}
