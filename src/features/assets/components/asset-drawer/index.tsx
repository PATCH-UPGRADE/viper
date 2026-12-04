"use client";

import {
  BookOpenIcon,
  BugIcon,
  FileText,
  InboxIcon,
  ListChecksIcon,
  MessageSquare,
  PlugIcon,
  ServerIcon,
  Wrench,
} from "lucide-react";
import { useMemo, useState } from "react";
import { DashboardDrawerShell } from "@/components/dashboard-drawers";
import { Badge } from "@/components/ui/badge";
import { AIChat } from "@/features/chat/components/chat";
import { useChatUI } from "@/features/chat/context/chat-panel-context";
import {
  type SuggestedQuestion,
  SuggestedQuestionsProvider,
} from "@/features/chat/context/suggested-questions-context";
import type { UserRole } from "@/features/chat/utils";
import {
  AssetDocumentationTab,
  DocumentationDropOverlay,
} from "@/features/device-artifacts/components/asset-documentation-tab";
import { UploadDocumentationDialog } from "@/features/device-artifacts/components/upload-documentation-dialog";
import { useAssetDeviceArtifacts } from "@/features/device-artifacts/hooks/use-device-artifacts";
import { LinkedNotificationsTable } from "@/features/inbox/components/linked-notifications-table";
import { useLinkedNotifications } from "@/features/inbox/hooks/use-notifications";
import { DrawerIssuesList } from "@/features/issues/components/issue";
import { RemediationCardList } from "@/features/remediations/components/remediations";
import { LinkedWorkOrdersTable } from "@/features/tracking/components/linked-work-orders-table";
import { useLinkedWorkOrders } from "@/features/tracking/hooks/use-tracking";
import { relativeTime } from "@/lib/date-utils";
import { useFeature } from "@/lib/features/client";
import { useAssetProvenance } from "../../hooks/use-assets";
import {
  assetActivity,
  assetSources,
  fieldSetters,
  fieldsBySource,
} from "../../provenance";
import type { AssetDashboardRow } from "../../types";
import {
  getAssetDeviceTypeLabel,
  getAssetTitle,
  securityRemediationsOf,
} from "../../utils";
import { TrackWorkOrdersSection } from "../asset-qr-pdf-link";
import { assetStatusVariant, OverviewSection } from "./overview-section";
import { AssetSourcesTab } from "./sources-tab";

interface AssetDashboardDrawerProps {
  asset: AssetDashboardRow;
  open: boolean;
  setOpen: (open: boolean) => void;
  children?: React.ReactNode;
}

const FEATURE_CHAT = "chat";

/**
 * An asset with no product falls back to getAssetTitle (its device type, or "Unknown Asset").
 */
function AssetDrawerTitle({ asset }: { asset: AssetDashboardRow }) {
  const product = asset.product?.canonicalDisplayName;
  const deviceType = getAssetDeviceTypeLabel(asset);
  if (!product) return getAssetTitle(asset);
  return (
    <span className="flex flex-wrap items-center gap-x-1.5">
      <span>{product}</span>
      {deviceType && (
        <span className="text-[0.8em] font-medium">&bull; {deviceType}</span>
      )}
    </span>
  );
}

export function AssetDashboardDrawer({
  asset,
  open,
  setOpen,
  children,
}: AssetDashboardDrawerProps) {
  const { userRole } = useChatUI();
  const chatEnabled = useFeature(FEATURE_CHAT);
  const [tab, setTab] = useState("overview");
  const { data: provenance, isError, refetch } = useAssetProvenance(asset.id);
  // Only while there's no data: a failed refetch keeps showing the last one.
  const onRetry =
    isError && !provenance
      ? () => {
          void refetch();
        }
      : undefined;

  // Everything the Overview and Sources tabs show about where the asset's
  // values came from, read from its observations and field changes.
  const derived = useMemo(() => {
    if (!provenance) return undefined;
    const setters = fieldSetters(provenance);
    const sources = assetSources(
      provenance.observations,
      asset.externalMappings,
    );
    return {
      sources,
      setters,
      activity: assetActivity(provenance),
      rows: fieldsBySource({
        asset,
        deviceType: getAssetDeviceTypeLabel(asset),
        sources,
        setters,
        provenance,
      }),
    };
  }, [asset, provenance]);

  const remediations = securityRemediationsOf(asset.issues);
  // The tab badges read the first page's total. The tables share that page
  // from the cache. One drawer serves every row, so a badge shows nothing
  // while the hook still holds the previous record's page. A closed drawer
  // stays mounted, so its badges stop fetching.
  const entity = { assetId: asset.id };
  const linkedNotifications = useLinkedNotifications(entity, 1, {
    enabled: open,
  });
  const linkedWorkOrders = useLinkedWorkOrders(entity, 1, { enabled: open });
  const documentation = useAssetDeviceArtifacts(asset.id, 1, {
    enabled: open,
  });
  // Files dropped on the drawer or chosen on the Documentation tab. The
  // upload dialog is open while there are any.
  const [droppedFiles, setDroppedFiles] = useState<File[]>([]);

  const suggestedQuestions: Partial<Record<UserRole, SuggestedQuestion[]>> = {
    CISO: [
      { label: "Advise me on creating a remediation plan for this asset." },
      { label: "What is the overall risk posture of this asset?" },
      {
        label:
          "What is the potential business impact if this asset is compromised?",
      },
    ],
    "Clinical Staff": [
      { label: "How does this asset affect patient care workflows?" },
      {
        label:
          "What happens to patient monitoring if this device goes offline?",
      },
      {
        label:
          "What should we do about any patient-safety risks on this device?",
      },
    ],
    "IT staff": [
      { label: "Advise me on creating a remediation plan for this asset." },
      {
        label:
          "When should we schedule this work, and how much downtime will it need?",
      },
      { label: "Are there dependencies on other systems?" },
    ],
    "hospital administration": [
      { label: "Advise me on creating a remediation plan for this asset." },
      { label: "How does this affect our regulatory compliance?" },
      {
        label:
          "Should we act now or can this wait, and what is the risk either way?",
      },
    ],
    "biomedical engineer": [
      { label: "Advise me on creating a remediation plan for this asset." },
      { label: "Are there manufacturer advisories for this device?" },
      { label: "How would applying this patch affect patient care?" },
    ],
  };
  const visibleQuestions = suggestedQuestions[userRole] ?? [];

  const chatTab = {
    value: FEATURE_CHAT,
    label: "AI Chat",
    icon: MessageSquare,
    content: (
      <SuggestedQuestionsProvider questions={visibleQuestions}>
        <AIChat config={{ assetId: asset.id }} />
      </SuggestedQuestionsProvider>
    ),
    rawContent: true,
  };
  const tabs = [
    {
      value: "overview",
      label: "Overview",
      icon: FileText,
      content: (
        <OverviewSection
          asset={asset}
          provenance={derived}
          onCompare={() => setTab("sources")}
          onRetry={onRetry}
        />
      ),
    },
    {
      value: "inbox",
      label: "Inbox",
      icon: InboxIcon,
      count: linkedNotifications.isPlaceholderData
        ? undefined
        : linkedNotifications.data?.totalCount,
      content: (
        <LinkedNotificationsTable
          key={asset.id}
          entity={entity}
          emptyMessage="This asset isn't in any inbox items"
        />
      ),
    },
    {
      value: "work-orders",
      label: "Work Orders",
      icon: ListChecksIcon,
      count: linkedWorkOrders.isPlaceholderData
        ? undefined
        : linkedWorkOrders.data?.totalCount,
      content: (
        <LinkedWorkOrdersTable
          key={asset.id}
          entity={entity}
          emptyMessage="This asset isn't in any work orders"
          footer={<TrackWorkOrdersSection assetId={asset.id} />}
        />
      ),
    },
    {
      value: "documentation",
      label: "Documentation",
      icon: BookOpenIcon,
      count: documentation.isPlaceholderData
        ? undefined
        : documentation.data?.totalCount,
      content: (
        <AssetDocumentationTab
          key={asset.id}
          asset={asset}
          onFilesChosen={setDroppedFiles}
        />
      ),
      // No product, nothing to apply a document to, so the drop zone is off.
      dropZone: asset.productId
        ? { overlay: <DocumentationDropOverlay />, onDrop: setDroppedFiles }
        : undefined,
    },
    {
      value: "vulnerabilities",
      label: "Vulnerabilities",
      icon: BugIcon,
      count: asset.issues.length,
      content: (
        <DrawerIssuesList
          issues={asset.issues}
          type="vulnerabilities"
          assetId={asset.id}
        />
      ),
    },
    {
      value: "remediations",
      label: "Remediations",
      icon: Wrench,
      count: remediations.length,
      content: <RemediationCardList remediations={remediations} />,
    },
    {
      value: "sources",
      label: "Sources",
      icon: PlugIcon,
      count: derived?.sources.length,
      content: (
        <AssetSourcesTab
          assetId={asset.id}
          sources={derived?.sources}
          rows={derived?.rows}
          onRetry={onRetry}
        />
      ),
    },
    ...(chatEnabled ? [chatTab] : []),
  ];

  const description = (
    <>
      <Badge variant="outline" className="text-primary">
        <ServerIcon className="size-3 mr-1" />
        Hospital Asset
      </Badge>
      {asset.status && (
        <Badge variant={assetStatusVariant(asset.status)}>{asset.status}</Badge>
      )}
      <span className="text-sm">Updated {relativeTime(asset.updatedAt)}</span>
    </>
  );

  return (
    <>
      <DashboardDrawerShell
        open={open}
        setOpen={setOpen}
        title={<AssetDrawerTitle asset={asset} />}
        description={description}
        tabs={tabs}
        tab={tab}
        onTabChange={setTab}
      >
        {children}
      </DashboardDrawerShell>
      {droppedFiles.length > 0 && (
        <UploadDocumentationDialog
          asset={asset}
          files={droppedFiles}
          onClose={() => setDroppedFiles([])}
        />
      )}
    </>
  );
}
