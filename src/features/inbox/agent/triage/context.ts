import "server-only";
import { getRelevantNotes } from "@/features/notes/server/get-relevant-notes";
import { winningReport } from "@/features/vulnerabilities/server/affected";
import { summarizeRecordMetrics } from "@/features/vulnerabilities/utils";
import {
  workflowSerializeInclude,
  workflowsUsingAssetsOrDeviceTypes,
} from "@/features/workflows/utils";
import prisma from "@/lib/db";
import { isEnabled } from "@/lib/features/server";
import { effectiveStatus } from "@/lib/issue-resolution";
import {
  deviceGroupMatchingLabel,
  deviceLabel,
  type NoteTargetLabels,
  type RemediationForMarkdown,
  remediationToMarkdown,
  renderNoteTarget,
  renderUtilization,
  type VulnerabilityForMarkdown,
  vulnerabilityToMarkdown,
  workflowClinicalSummary,
} from "@/lib/markdown";
import { notificationLinkedIds } from "../../server/source-links";
import { matchingLabelsInclude } from "../../types";
import { byIds } from "../../utils";
import { deviceAssetGroupsForMatchings } from "../device-asset-groups";
import { buildEntityRefs, type EntityRefs, swapIdsForRefs } from "../refs";

export type LinkableIds = {
  vulnerabilityIds: string[];
  remediationIds: string[];
  deviceGroupMatchingIds: string[];
};

export type TriageContext = {
  notificationId: string;
  markdown: string;
  affectedAssetIds: string[];
  linkableIds: LinkableIds;
  refs: EntityRefs;
};

const EMPTY_LINKABLE_IDS: LinkableIds = {
  vulnerabilityIds: [],
  remediationIds: [],
  deviceGroupMatchingIds: [],
};

// Unlike the VEX agent's gatherVexContext, this unions notification- and
// vulnerability-level matchings and never returns null, so notifications
// without linked vulns/assets still triage on a degraded context.
export async function gatherTriageContext(
  notificationId: string,
  opts: { includeIds?: boolean } = {},
): Promise<TriageContext> {
  const linked = await notificationLinkedIds(notificationId);

  if (!linked) {
    return {
      notificationId,
      markdown: "",
      affectedAssetIds: [],
      linkableIds: EMPTY_LINKABLE_IDS,
      refs: buildEntityRefs(EMPTY_LINKABLE_IDS),
    };
  }

  const remediationInclude = {
    deviceGroupMatchings: matchingLabelsInclude,
    vulnerabilities: { select: { id: true, displayId: true } },
  };
  const [vulnerabilities, linkedRemediations, linkedMatchings] =
    await Promise.all([
      byIds(linked.vulnerabilityIds, (where) =>
        prisma.vulnerability.findMany({
          where,
          include: {
            affected: {
              include: {
                deviceGroupMatching: matchingLabelsInclude,
                reports: {
                  select: {
                    status: true,
                    justification: true,
                    updatedAt: true,
                    record: { select: { source: true } },
                  },
                },
                issue: {
                  select: {
                    status: true,
                    justification: true,
                    statusConfidence: true,
                    assets: {
                      select: {
                        assetId: true,
                        status: true,
                        justification: true,
                      },
                    },
                  },
                },
              },
            },
            remediations: { include: remediationInclude },
            records: { select: { metrics: true } },
          },
        }),
      ),
      byIds(linked.remediationIds, (where) =>
        prisma.remediation.findMany({ where, include: remediationInclude }),
      ),
      byIds(linked.deviceGroupMatchingIds, (where) =>
        prisma.deviceGroupMatching.findMany({
          where,
          ...matchingLabelsInclude,
        }),
      ),
    ]);

  const remediationsById = new Map(linkedRemediations.map((r) => [r.id, r]));
  for (const v of vulnerabilities) {
    for (const r of v.remediations) remediationsById.set(r.id, r);
  }
  const remediations = [...remediationsById.values()];

  const matchingsById = new Map(linkedMatchings.map((m) => [m.id, m]));
  for (const v of vulnerabilities) {
    for (const { deviceGroupMatching: dgm } of v.affected) {
      matchingsById.set(dgm.id, dgm);
    }
  }
  const matchings = [...matchingsById.values()];

  const groups = await deviceAssetGroupsForMatchings(matchings);

  const seenAssets = new Set<string>();
  const affectedAssets: AffectedAsset[] = [];
  for (const g of groups) {
    const label = careAreaGroupLabel(g);
    for (const asset of g.assets) {
      if (seenAssets.has(asset.id)) continue;
      seenAssets.add(asset.id);
      affectedAssets.push({ asset, groupLabel: label });
    }
  }
  const affectedAssetIds = [...seenAssets];

  const notes = await getRelevantNotes({
    vulnerabilityIds: vulnerabilities.map((v) => v.id),
    remediationIds: remediations.map((r) => r.id),
    deviceGroupMatchingIds: matchings.map((m) => m.id),
    assetIds: affectedAssetIds,
  });

  // Only workflows relevant to this notification: a node links an affected
  // asset directly, or links the device type of an affected asset's product.
  const affectedDeviceTypeIds = [
    ...new Set(groups.flatMap((g) => g.product?.deviceTypeId ?? [])),
  ];
  const hasAffectedDevices =
    affectedAssetIds.length > 0 || affectedDeviceTypeIds.length > 0;
  const includeWorkflows = hasAffectedDevices && isEnabled("workflows");
  const workflows = includeWorkflows
    ? await prisma.workflow.findMany({
        where: workflowsUsingAssetsOrDeviceTypes(
          affectedAssetIds,
          affectedDeviceTypeIds,
        ),
        include: workflowSerializeInclude,
      })
    : [];

  const noteLabels: NoteTargetLabels = {
    assetLabel: new Map(
      affectedAssets.map(({ asset }) => [
        asset.id,
        asset.hostname ?? asset.ip ?? asset.id,
      ]),
    ),
    groupLabel: new Map(groups.map((g) => [g.id, deviceLabel(g)])),
    matchingLabel: new Map(
      matchings.map((m) => [m.id, deviceGroupMatchingLabel(m)]),
    ),
    displayIdById: new Map(vulnerabilities.map((v) => [v.id, v.displayId])),
  };

  const vulnInputs: VulnerabilityForMarkdown[] = vulnerabilities.map((v) => ({
    id: v.id,
    displayId: v.displayId,
    severity: v.severity,
    metrics: summarizeRecordMetrics(v.records),
    description: v.description,
    narrative: v.narrative,
    impact: v.impact,
    deviceGroupMatchings: v.affected.map((a) => a.deviceGroupMatching),
  }));

  // One line per product (its status for the group), then one per asset exception on its Issue.
  const linesForProduct = (
    cve: string,
    a: (typeof vulnerabilities)[number]["affected"][number],
  ): VexIssue[] => {
    // The product's own justification: the one on the report that claims its status.
    const winner = winningReport(
      a.reports.map((r) => ({ ...r, source: r.record.source })),
    );
    const productJustification = winner?.justification ?? null;

    const productLine: VexIssue = {
      cve,
      status: effectiveStatus(a.status, a.issue?.status ?? null, undefined),
      // the hospital's justification when the hospital decided, else the product's
      notAffectedJustification: a.issue?.status
        ? a.issue.justification
        : productJustification,
      statusConfidence: a.issue?.statusConfidence ?? null,
      deviceGroupMatchingId: a.deviceGroupMatchingId,
      assetId: null,
    };
    const exceptionLines: VexIssue[] = (a.issue?.assets ?? []).map(
      (exception) => ({
        cve,
        status: effectiveStatus(a.status, a.issue?.status ?? null, exception),
        notAffectedJustification: exception.status
          ? exception.justification
          : productJustification,
        statusConfidence: null, // IssueAsset has no confidence
        deviceGroupMatchingId: a.deviceGroupMatchingId,
        assetId: exception.assetId,
      }),
    );
    return [productLine, ...exceptionLines];
  };

  const vexIssues: VexIssue[] = vulnerabilities.flatMap((v) =>
    v.affected.flatMap((a) => linesForProduct(v.displayId, a)),
  );

  // One line per matching (the entity an agent links against), with the device
  // groups and assets it actually resolves to. Only rendered under includeIds.
  const matchingSummaries: MatchingSummary[] = matchings.map((m) => {
    const resolved = groups.filter((g) => g.matchingIds.includes(m.id));
    return {
      id: m.id,
      label: deviceGroupMatchingLabel(m),
      groupCount: resolved.length,
      assetCount: resolved.reduce((sum, g) => sum + g.assets.length, 0),
    };
  });

  const markdown = renderTriagePrompt({
    vulnerabilities: vulnInputs,
    vexIssues,
    remediations,
    groups,
    matchingSummaries,
    affectedAssets,
    notes,
    noteLabels,
    includeIds: opts.includeIds ?? false,
    workflowsMarkdown: includeWorkflows
      ? workflowClinicalSummary(
          workflows,
          affectedAssetIds,
          affectedDeviceTypeIds,
        )
      : null,
  });

  const linkableIds = {
    vulnerabilityIds: vulnerabilities.map((v) => v.id),
    remediationIds: remediations.map((r) => r.id),
    deviceGroupMatchingIds: matchings.map((m) => m.id),
  };
  const refs = buildEntityRefs({
    ...linkableIds,
    assetIds: affectedAssetIds,
    // A remediation's target vulnerabilities may not be linked to the
    // notification; swap their ids anyway, in case one appears in the context.
    swapOnlyVulnerabilityIds: remediations.flatMap((r) =>
      r.vulnerabilities.map((v) => v.id),
    ),
  });

  return {
    notificationId,
    markdown: swapIdsForRefs(markdown, refs),
    affectedAssetIds,
    linkableIds,
    refs,
  };
}

type AffectedAsset = {
  asset: {
    id: string;
    hostname: string | null;
    ip: string | null;
    role: string | null;
    location: unknown;
    utilization: unknown;
  };
  groupLabel: string;
};

type VexIssue = {
  cve: string;
  status: string;
  notAffectedJustification: string | null;
  statusConfidence: string | null;
  deviceGroupMatchingId: string | null;
  assetId: string | null;
};

type GroupForRender = {
  manufacturer?: { canonicalDisplayName: string } | null;
  product?: { canonicalDisplayName: string } | null;
  version?: { canonicalDisplayName: string } | null;
  assets: unknown[];
};

type MatchingSummary = {
  id: string;
  label: string;
  groupCount: number;
  assetCount: number;
};

type RenderArgs = {
  vulnerabilities: VulnerabilityForMarkdown[];
  vexIssues: VexIssue[];
  remediations: RemediationForMarkdown[];
  groups: GroupForRender[];
  matchingSummaries: MatchingSummary[];
  includeIds: boolean;
  affectedAssets: AffectedAsset[];
  notes: Array<{
    text: string;
    status: string;
    targetModel: string | null;
    instanceId: string | null;
  }>;
  noteLabels: NoteTargetLabels;
  workflowsMarkdown: string | null;
};

// The issues section shows the model the phrasing we want repeated back to
// users, never the raw enum tokens (PR #200 review: show it what to say).
const ISSUE_STATUS_LABEL: Record<string, string> = {
  AFFECTED: "still affected",
  UNDER_INVESTIGATION: "still being verified",
  NOT_AFFECTED: "confirmed unaffected",
};

const JUSTIFICATION_LABEL: Record<string, string> = {
  COMPONENT_NOT_PRESENT: "the affected component is not present",
  VULNERABLE_CODE_NOT_PRESENT: "the vulnerable code is not present",
  VULNERABLE_CODE_NOT_IN_EXECUTE_PATH: "the vulnerable code is never executed",
  VULNERABLE_CODE_CANNOT_BE_CONTROLLED_BY_ADVERSARY:
    "the vulnerable code cannot be reached by an attacker",
  INLINE_MITIGATIONS_ALREADY_EXIST: "mitigations are already in place",
  HOSPITAL_COMPENSATING_CONTROL: "a compensating control is in place",
  HOSPITAL_ACCEPTS_RISK: "the hospital has accepted this risk",
};

function plainEnum(value: string, labels: Record<string, string>): string {
  return labels[value] ?? value.toLowerCase().replaceAll("_", " ");
}

/** The device group label, with the product's device type when it has one. */
export function careAreaGroupLabel(
  g: Parameters<typeof deviceLabel>[0] & {
    product?: { deviceType?: { displayName: string } | null } | null;
  },
): string {
  const deviceType = g.product?.deviceType?.displayName;
  return deviceType ? `${deviceLabel(g)} (${deviceType})` : deviceLabel(g);
}

function careAreaLocation(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const loc = raw as { facility?: string; building?: string; floor?: string };
  return [
    loc.facility,
    loc.building,
    loc.floor ? `Floor ${loc.floor}` : undefined,
  ]
    .filter(Boolean)
    .join(" / ");
}

export function renderTriagePrompt(args: RenderArgs): string {
  const sections: string[] = [];

  if (args.vulnerabilities.length > 0) {
    sections.push(
      "## Linked vulnerabilities\n\n" +
        args.vulnerabilities
          .map((v) =>
            vulnerabilityToMarkdown(v, {
              includeAssets: false,
              includeRemediations: false,
              includeId: args.includeIds,
            }),
          )
          .join("\n\n"),
    );
  }

  if (args.vexIssues.length > 0) {
    sections.push(
      "<issues>\n## Device exposure review (already sorted for this notification)\n\n" +
        args.vexIssues
          .map((i) => {
            const scope = i.assetId
              ? `asset ${args.noteLabels.assetLabel.get(i.assetId) ?? "one specific asset"}`
              : i.deviceGroupMatchingId
                ? `device group ${args.noteLabels.matchingLabel.get(i.deviceGroupMatchingId) ?? "a device group no longer linked here"}`
                : "unscoped";
            const just = i.notAffectedJustification
              ? ` (${plainEnum(i.notAffectedJustification, JUSTIFICATION_LABEL)})`
              : "";
            const conf = i.statusConfidence
              ? ` [confidence: ${i.statusConfidence}]`
              : "";
            return `- ${i.cve} — **${plainEnum(i.status, ISSUE_STATUS_LABEL)}**${just}${conf} — ${scope}`;
          })
          .join("\n") +
        "\n</issues>",
    );
  }

  if (args.remediations.length > 0) {
    sections.push(
      "## Linked remediations\n\n" +
        args.remediations.map(remediationToMarkdown).join("\n\n"),
    );
  }

  // With ids on, list the device-group *matchings* — those are what an agent
  // links against — rolled up to the groups and assets each one resolves to.
  if (args.includeIds && args.matchingSummaries.length > 0) {
    sections.push(
      "## Affected device groups\n\n" +
        args.matchingSummaries
          .map(
            (m) =>
              `- **${m.label}** (id: ${m.id}) — ${m.groupCount} device group${m.groupCount === 1 ? "" : "s"}, ${m.assetCount} asset${m.assetCount === 1 ? "" : "s"}`,
          )
          .join("\n"),
    );
  } else if (args.groups.length > 0) {
    sections.push(
      "## Affected device groups\n\n" +
        args.groups
          .map(
            (g) =>
              `- **${deviceLabel(g)}** — ${g.assets.length} asset${g.assets.length === 1 ? "" : "s"}`,
          )
          .join("\n"),
    );
  }

  if (args.affectedAssets.length > 0) {
    const careLines = [
      ...new Set(
        args.affectedAssets.map(({ asset, groupLabel }) => {
          const role = asset.role ? ` — ${asset.role}` : "";
          const area = careAreaLocation(asset.location);
          return `- ${groupLabel}${role}${area ? ` @ ${area}` : ""}`;
        }),
      ),
    ];
    sections.push(
      "## Care areas (affected locations & device types)\n\n" +
        careLines.join("\n"),
    );
  }

  const utilLines = args.affectedAssets
    .map(({ asset }) => {
      const rendered = renderUtilization(asset.utilization);
      if (!rendered) return null;
      const label = asset.hostname ?? asset.ip ?? asset.id;
      return `- **${label}**: ${rendered}`;
    })
    .filter((line): line is string => line !== null);
  if (utilLines.length > 0) {
    sections.push(`## Device utilization\n\n${utilLines.join("\n")}`);
  }

  if (args.workflowsMarkdown) {
    sections.push(`## Clinical workflows\n\n${args.workflowsMarkdown}`);
  }

  if (args.notes.length > 0) {
    sections.push(
      "## Notes (evidence)\n\n" +
        args.notes
          .map(
            (n) => `- **${renderNoteTarget(n, args.noteLabels)}**: ${n.text}`,
          )
          .join("\n"),
    );
  }

  return sections.length > 0
    ? sections.join("\n\n")
    : "_No additional hospital context resolved for this notification._";
}
