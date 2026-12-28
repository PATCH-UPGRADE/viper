import "server-only";
import { getRelevantNotes } from "@/features/notes/server/get-relevant-notes";
import { winningReport } from "@/features/vulnerabilities/server/affected";
import prisma from "@/lib/db";
import type { MatchingLike } from "@/lib/device-matching";
import {
  deviceGroupMatchingLabel,
  type NoteRow,
  type NoteTargetLabels,
  renderNoteTarget,
} from "@/lib/markdown";
import { renderQnA } from "@/lib/markdown/note";
import { notificationLinkedIds } from "../../server/source-links";
import { matchingLabelsInclude } from "../../types";
import { byIds } from "../../utils";
import { deviceAssetGroupsForMatchings } from "../device-asset-groups";

export type QuestionIssueContext = { issueId: string; vulnerabilityId: string };

export type QuestionContext = {
  notificationId: string;
  markdown: string;
  issues: QuestionIssueContext[];
};

type MatchingWithRefs = MatchingLike & {
  id: string;
  manufacturer?: { canonicalDisplayName: string } | null;
  product?: { canonicalDisplayName: string } | null;
  version?: { canonicalDisplayName: string } | null;
};

function renderQuestionPrompt(args: {
  vulnerabilities: Array<{
    displayId: string;
    severity: string | null;
    description: string | null;
  }>;
  issueRenders: Array<{
    issueId: string;
    cve: string;
    matching: MatchingWithRefs;
    assetCount: number;
    statusNotes: string | null;
    managingVendors: string[];
  }>;
  notes: NoteRow[];
  labels: NoteTargetLabels;
}): string {
  const sections: string[] = [];

  sections.push(
    "## Linked vulnerabilities\n\n" +
      args.vulnerabilities
        .map(
          (v) =>
            `### ${v.displayId} - ${v.severity ?? "unrated"}\n${v.description ?? ""}`,
        )
        .join("\n\n"),
  );

  if (args.notes.length > 0) {
    sections.push(
      "## Notes (evidence)\n\n" +
        args.notes
          .map((n) => {
            const target = renderNoteTarget(n, args.labels);
            return target ? `- **${target}** ${n.text}` : `- ${n.text}`;
          })
          .join("\n"),
    );
  }
  sections.push(
    "## Issues that need a question \n\n" +
      "Each of these is currently UNDER INVESTIGATION. Draft a specific, answerable " +
      " question for any you can meaningfully clarify. Omit an id to skip it. \n\n" +
      args.issueRenders
        .map((r) =>
          [
            `- Issue  ${r.issueId} - ${r.cve}`,
            `- Device: ${deviceGroupMatchingLabel(r.matching)}`,
            ` - Assets affected: ${r.assetCount}`,
            ` - Managed by: ${r.managingVendors.length ? r.managingVendors.join(", ") : "(nobody on file - no vendor manages these assets)"}`,
            ` - Why this is under investigation: ${r.statusNotes ?? "(no reason recorded)"}`,
          ].join("\n"),
        )
        .join("\n\n"),
  );

  return sections.join("\n\n");
}

function buildNoteLabels(args: {
  groups: {
    assets: { id: string; hostname: string | null; ip: string | null }[];
  }[];
  matchings: MatchingWithRefs[];
  vulnerabilities: { id: string; displayId: string }[];
}): NoteTargetLabels {
  return {
    assetLabel: new Map(
      args.groups.flatMap((g) =>
        g.assets.map(
          (asset) =>
            [asset.id, asset.hostname ?? asset.ip ?? asset.id] as const,
        ),
      ),
    ),
    groupLabel: new Map(),
    matchingLabel: new Map(
      args.matchings.map((matching) => [
        matching.id,
        deviceGroupMatchingLabel(matching) || matching.id,
      ]),
    ),
    displayIdById: new Map(
      args.vulnerabilities.map(
        (vulnerability) => [vulnerability.id, vulnerability.displayId] as const,
      ),
    ),
  };
}

async function gatherManagingVendors(
  assetIdsByMatching: Map<string, Set<string>>,
): Promise<Map<string, string[]>> {
  const allAssetIds = new Set<string>();

  for (const assetIds of assetIdsByMatching.values()) {
    for (const assetId of assetIds) {
      allAssetIds.add(assetId);
    }
  }
  const result = new Map<string, string[]>();

  if (allAssetIds.size === 0) return result;

  const relationships = await prisma.managesRelationship.findMany({
    where: {
      vendorId: { not: null },
      assets: { some: { id: { in: [...allAssetIds] } } },
    },
    select: {
      vendor: { select: { canonicalDisplayName: true } },
      assets: { where: { id: { in: [...allAssetIds] } }, select: { id: true } },
    },
  });

  for (const [matchingId, assetIds] of assetIdsByMatching) {
    const names = new Set<string>();
    for (const rel of relationships) {
      if (!rel.vendor) continue;
      const coversThisMatching = rel.assets.some((asset) =>
        assetIds.has(asset.id),
      );

      if (coversThisMatching) {
        names.add(rel.vendor.canonicalDisplayName);
      }
    }
    result.set(matchingId, [...names].sort());
  }
  return result;
}

export async function gatherQuestionContext(
  notificationId: string,
): Promise<QuestionContext | null> {
  const linked = await notificationLinkedIds(notificationId);
  if (!linked || linked.vulnerabilityIds.length === 0) return null;

  const vulnerabilities = await byIds(linked.vulnerabilityIds, (where) =>
    prisma.vulnerability.findMany({
      where,
      include: {
        affected: {
          where: {
            status: "UNDER_INVESTIGATION",
            issue: {
              is: { status: null, questions: { none: { status: "PENDING" } } },
            },
          },
          include: {
            deviceGroupMatching: matchingLabelsInclude,
            issue: true,
            reports: {
              select: {
                status: true,
                impactStatement: true,
                updatedAt: true,
                record: { select: { source: true } },
              },
            },
          },
        },
      },
    }),
  );

  const matchingsById = new Map<string, MatchingWithRefs>();
  for (const v of vulnerabilities) {
    for (const { deviceGroupMatching: dgm } of v.affected) {
      matchingsById.set(dgm.id, dgm);
    }
  }
  const matchings = [...matchingsById.values()];

  const candidateGroups = await deviceAssetGroupsForMatchings(matchings);

  const groupsByMatching = new Map<string, typeof candidateGroups>();
  for (const matching of matchings) {
    groupsByMatching.set(
      matching.id,
      candidateGroups.filter((grp) => grp.matchingIds.includes(matching.id)),
    );
  }

  const assetIdsByMatching = new Map<string, Set<string>>();
  for (const [matchingId, groups] of groupsByMatching) {
    const ids = groups.flatMap((g) => g.assets.map((a) => a.id));
    assetIdsByMatching.set(matchingId, new Set<string>(ids));
  }

  const vendorsByMatching = await gatherManagingVendors(assetIdsByMatching);

  const issues: QuestionIssueContext[] = [];
  type IssueRender = {
    issueId: string;
    cve: string;
    matching: MatchingWithRefs;
    assetCount: number;
    statusNotes: string | null;
    managingVendors: string[];
  };
  const issueRenders: IssueRender[] = [];

  for (const v of vulnerabilities) {
    for (const row of v.affected) {
      const { issue } = row;
      if (!issue) continue;
      const matching = matchingsById.get(row.deviceGroupMatchingId);

      if (!matching) continue;
      const groups = groupsByMatching.get(matching.id) ?? [];

      issues.push({ issueId: issue.id, vulnerabilityId: v.id });
      const managingVendors: string[] =
        vendorsByMatching.get(matching.id) ?? [];

      issueRenders.push({
        issueId: issue.id,
        cve: v.displayId,
        matching,
        assetCount: groups.reduce(
          (num, groups) => num + groups.assets.length,
          0,
        ),
        statusNotes:
          issue.statusNotes ??
          winningReport(
            row.reports.map((r) => ({ ...r, source: r.record.source })),
          )?.impactStatement ??
          null,
        managingVendors,
      });
    }
  }

  if (issues.length === 0) return null;

  const assetIds = [
    ...new Set(candidateGroups.flatMap((g) => g.assets.map((a) => a.id))),
  ];
  const notes = await getRelevantNotes({
    vulnerabilityIds: vulnerabilities.map((v) => v.id),
    deviceGroupMatchingIds: matchings.map((m) => m.id),
    assetIds,
  });

  const labels: NoteTargetLabels = buildNoteLabels({
    groups: candidateGroups,
    matchings,
    vulnerabilities,
  });

  const markdown = renderQuestionPrompt({
    vulnerabilities,
    issueRenders,
    notes,
    labels,
  });

  return { notificationId, markdown, issues };
}

// ─── System prompt ───────────────────────────────────────────────────────────

export const SYSTEM_PROMPT = `You are drafting clarifying questions for a hospital security engineer, for vulnerability issues a triage agent already marked "under investigation" because it lacked enough information to decide if the vulnerability is exploitable.
For each issue, use the stated reason it's under investigation to write ONE specific, answerable question - never a vague "please provide more information." Include 2-6 short suggested answers a user could pick instead of typing. Ground every question in the evidence given; never invent facts about the device or vulnerability.
For each question also record who could answer it: MANUFACTURER if the company that built the device could answer from product knowledge alone, VENDOR if it depends on how this hospital's own units are deployed, configured or serviced. Each issue lists who manages its assets - when nobody is on file, a VENDOR question has nowhere to be sent, so choose MANUFACTURER unless the question is genuinely unanswerable without deployment knowledge.
Omit any issue you don't have a good, specific question for.`;

export async function gatherQuestionContextForIssue(
  issueId: string,
  notificationId: string,
  priorQnA: { title: string; answer: string | null }[],
): Promise<QuestionContext | null> {
  const issue = await prisma.issue.findUnique({
    where: { id: issueId },
    include: {
      affected: {
        include: {
          vulnerability: true,
          deviceGroupMatching: {
            include: {
              manufacturer: { select: { canonicalDisplayName: true } },
              product: { select: { canonicalDisplayName: true } },
              version: { select: { canonicalDisplayName: true } },
            },
          },
          // the reason fallback
          reports: {
            select: {
              status: true,
              impactStatement: true,
              updatedAt: true,
              record: { select: { source: true } },
            },
          },
        },
      },
    },
  });

  if (!issue) return null;
  const { vulnerability, deviceGroupMatching: matching } = issue.affected;

  const groups = await deviceAssetGroupsForMatchings([matching]);
  const assetIds = [
    ...new Set(groups.flatMap((g) => g.assets.map((a) => a.id))),
  ];
  const assetIdsByMatching = new Map<string, Set<string>>();
  assetIdsByMatching.set(matching.id, new Set<string>(assetIds));

  const vendorsByMatching = await gatherManagingVendors(assetIdsByMatching);
  const managingVendors: string[] = vendorsByMatching.get(matching.id) ?? [];

  const notes = await getRelevantNotes({
    vulnerabilityIds: [vulnerability.id],
    deviceGroupMatchingIds: [matching.id],
    assetIds,
  });

  const labels: NoteTargetLabels = buildNoteLabels({
    groups,
    matchings: [matching],
    vulnerabilities: [vulnerability],
  });

  const priorQnAText = priorQnA
    .map((q) => renderQnA(q.title, q.answer))
    .join("\n\n");

  const markdown =
    renderQuestionPrompt({
      vulnerabilities: [vulnerability],
      issueRenders: [
        {
          issueId: issue.id,
          cve: vulnerability.displayId,
          matching,
          assetCount: groups.reduce((n, g) => n + g.assets.length, 0),
          statusNotes:
            issue.statusNotes ??
            winningReport(
              issue.affected.reports.map((r) => ({
                ...r,
                source: r.record.source,
              })),
            )?.impactStatement ??
            null,
          managingVendors,
        },
      ],
      notes,
      labels,
    }) +
    "\n\n## Already asked and answered - do not repeat this, ask something more specific\n\n" +
    priorQnAText;

  return {
    notificationId,
    markdown,
    issues: [{ issueId: issue.id, vulnerabilityId: vulnerability.id }],
  };
}
