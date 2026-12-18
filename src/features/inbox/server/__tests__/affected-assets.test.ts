import { describe, expect, it } from "vitest";
import { AffectedStatus } from "@/generated/prisma";
import type { MatchingWithLabels } from "../../types";
import {
  addDirectAssets,
  buildAffectedAssetsSummary,
  computeMatchingBuckets,
  type DirectAssetInput,
} from "../affected-assets";

const { AFFECTED, FIXED, NOT_AFFECTED, UNDER_INVESTIGATION } = AffectedStatus;

// Minimal stand-in for the manufacturer/product/version labels; only identity matters.
const labels = (id: string) => ({ id }) as unknown as MatchingWithLabels;

describe("computeMatchingBuckets", () => {
  it("DG1 — matching-level AFFECTED for both vulns → Needs Attention only", () => {
    // Vuln1/DG1 AFFECTED, Vuln2/DG1 AFFECTED; one asset (1.1), no overrides.
    const res = computeMatchingBuckets({
      matchingStatusByVuln: { v1: AFFECTED, v2: AFFECTED },
      overrides: [],
      totalAssetCount: 1,
      isNotificationLinked: true,
    });
    expect(res).toEqual({
      AFFECTED: {
        count: 1,
        filter: { kind: "allExcept", excludedAssetIds: [] },
      },
    });
  });

  it("DG2 — NOT_AFFECTED + AFFECTED suppresses the NOT_AFFECTED bucket", () => {
    // Vuln1/DG2 NOT_AFFECTED, Vuln2/DG2 AFFECTED; assets 2.1, 2.2; no overrides.
    const res = computeMatchingBuckets({
      matchingStatusByVuln: { v1: NOT_AFFECTED, v2: AFFECTED },
      overrides: [],
      totalAssetCount: 2,
      isNotificationLinked: true,
    });
    expect(res.AFFECTED).toEqual({
      count: 2,
      filter: { kind: "allExcept", excludedAssetIds: [] },
    });
    expect(res.NOT_AFFECTED).toBeUndefined();
    expect(res.UNDER_INVESTIGATION).toBeUndefined();
  });

  it("DG3 — asset-level override splits buckets", () => {
    // Vuln1/DG3 AFFECTED, Vuln2/DG3 UNDER_INVESTIGATION; assets 3.1, 3.2, 3.3.
    // Asset 3.1 has an override Issue: Vuln1 NOT_AFFECTED.
    const res = computeMatchingBuckets({
      matchingStatusByVuln: { v1: AFFECTED, v2: UNDER_INVESTIGATION },
      overrides: [{ assetId: "3.1", statusByVuln: { v1: NOT_AFFECTED } }],
      totalAssetCount: 3,
      isNotificationLinked: true,
    });
    // AFFECTED: 3.2, 3.3 (3.1 excluded).
    expect(res.AFFECTED).toEqual({
      count: 2,
      filter: { kind: "allExcept", excludedAssetIds: ["3.1"] },
    });
    // UNDER_INVESTIGATION: all three (3.1 still under investigation via vuln2).
    expect(res.UNDER_INVESTIGATION).toEqual({
      count: 3,
      filter: { kind: "allExcept", excludedAssetIds: [] },
    });
    // NOT_AFFECTED: only 3.1 (not affected and not AFFECTED for it).
    expect(res.NOT_AFFECTED).toEqual({
      count: 1,
      filter: { kind: "only", assetIds: ["3.1"] },
    });
  });

  it("notification-linked matching with no issues → NO_ISSUES", () => {
    const res = computeMatchingBuckets({
      matchingStatusByVuln: {},
      overrides: [],
      totalAssetCount: 5,
      isNotificationLinked: true,
    });
    expect(res).toEqual({
      NO_ISSUES: {
        count: 5,
        filter: { kind: "allExcept", excludedAssetIds: [] },
      },
    });
  });

  it("issue-only matching with no issues here contributes nothing", () => {
    const res = computeMatchingBuckets({
      matchingStatusByVuln: {},
      overrides: [],
      totalAssetCount: 5,
      isNotificationLinked: false,
    });
    expect(res).toEqual({});
  });

  it("omits buckets that resolve to zero assets", () => {
    // Matching-level AFFECTED but the matching resolves to no inventory.
    const res = computeMatchingBuckets({
      matchingStatusByVuln: { v1: AFFECTED },
      overrides: [],
      totalAssetCount: 0,
      isNotificationLinked: true,
    });
    expect(res).toEqual({});
  });
});

describe("buildAffectedAssetsSummary", () => {
  it("reproduces the DG1/DG2/DG3 example layout", () => {
    const dg1 = labels("DG1");
    const dg2 = labels("DG2");
    const dg3 = labels("DG3");

    const summary = buildAffectedAssetsSummary([
      {
        mappingId: "m1",
        deviceGroupMatching: dg1,
        statusByVuln: { v1: AFFECTED, v2: AFFECTED },
        notesByVuln: {},
        buckets: computeMatchingBuckets({
          matchingStatusByVuln: { v1: AFFECTED, v2: AFFECTED },
          overrides: [],
          totalAssetCount: 1,
          isNotificationLinked: true,
        }),
      },
      {
        mappingId: "m2",
        deviceGroupMatching: dg2,
        statusByVuln: { v1: NOT_AFFECTED, v2: AFFECTED },
        notesByVuln: {},
        buckets: computeMatchingBuckets({
          matchingStatusByVuln: { v1: NOT_AFFECTED, v2: AFFECTED },
          overrides: [],
          totalAssetCount: 2,
          isNotificationLinked: true,
        }),
      },
      {
        mappingId: "m3",
        deviceGroupMatching: dg3,
        statusByVuln: { v1: AFFECTED, v2: UNDER_INVESTIGATION },
        notesByVuln: { v1: "under review by clinical team" },
        buckets: computeMatchingBuckets({
          matchingStatusByVuln: { v1: AFFECTED, v2: UNDER_INVESTIGATION },
          overrides: [{ assetId: "3.1", statusByVuln: { v1: NOT_AFFECTED } }],
          totalAssetCount: 3,
          isNotificationLinked: true,
        }),
      },
    ]);

    // dg3's note is for v1 (AFFECTED) → shows only on the AFFECTED card, not on
    // the UNDER_INVESTIGATION / NOT_AFFECTED cards it reaches via v2 / override.
    const dg3Notes = { v1: "under review by clinical team" };
    expect(summary.AFFECTED).toEqual([
      {
        mappingId: "m1",
        deviceGroupMatching: dg1,
        assetCount: 1,
        notesByVuln: {},
      },
      {
        mappingId: "m2",
        deviceGroupMatching: dg2,
        assetCount: 2,
        notesByVuln: {},
      },
      {
        mappingId: "m3",
        deviceGroupMatching: dg3,
        assetCount: 2,
        notesByVuln: dg3Notes,
      },
    ]);
    expect(summary.UNDER_INVESTIGATION).toEqual([
      {
        mappingId: "m3",
        deviceGroupMatching: dg3,
        assetCount: 3,
        notesByVuln: {},
      },
    ]);
    expect(summary.NOT_AFFECTED).toEqual([
      {
        mappingId: "m3",
        deviceGroupMatching: dg3,
        assetCount: 1,
        notesByVuln: {},
      },
    ]);
    expect(summary.NO_ISSUES).toEqual([]);
  });
});

describe("addDirectAssets", () => {
  const direct = (
    id: string,
    productId: string,
    issues: DirectAssetInput["issues"] = [],
  ) =>
    ({
      asset: { id, mappingId: `map-${id}`, manufacturerId: "m1", productId },
      manufacturer: { id: "m1" },
      product: { id: productId },
      issues,
    }) as unknown as DirectAssetInput;

  const emptySummary = () => buildAffectedAssetsSummary([]);
  const ids = (groups: ReturnType<typeof emptySummary>["AFFECTED"]) =>
    groups.map((g) =>
      "directAssets" in g ? g.directAssets.map((a) => a.id) : [],
    );

  it("puts an asset with no issue in Not Yet Triaged, one group per product", () => {
    const summary = emptySummary();

    addDirectAssets(summary, [
      direct("a1", "p1"),
      direct("a2", "p1"),
      direct("a3", "p2"),
    ]);

    expect(ids(summary.NO_ISSUES)).toEqual([["a1", "a2"], ["a3"]]);
    expect(summary.NO_ISSUES.map((g) => g.assetCount)).toEqual([2, 1]);
    expect(summary.AFFECTED).toEqual([]);
  });

  it("buckets an asset by its own issues, as an override of a matching", () => {
    const summary = emptySummary();

    addDirectAssets(summary, [
      direct("a1", "p1", [
        { status: AFFECTED, statusNotes: "Runs the vulnerable build." },
        { status: NOT_AFFECTED, statusNotes: "Module not installed." },
      ]),
      direct("a2", "p1", [{ status: UNDER_INVESTIGATION, statusNotes: null }]),
    ]);

    expect(ids(summary.AFFECTED)).toEqual([["a1"]]);
    expect(ids(summary.UNDER_INVESTIGATION)).toEqual([["a2"]]);
    // AFFECTED for one vulnerability suppresses NOT_AFFECTED for another.
    expect(summary.NOT_AFFECTED).toEqual([]);
    expect(summary.NO_ISSUES).toEqual([]);
  });

  it("shows only the notes of the bucket", () => {
    const summary = emptySummary();

    addDirectAssets(summary, [
      direct("a1", "p1", [
        { status: AFFECTED, statusNotes: "Runs the vulnerable build." },
        { status: UNDER_INVESTIGATION, statusNotes: "Version not confirmed." },
      ]),
    ]);

    const [affected] = summary.AFFECTED;
    expect(
      "directAssets" in affected && affected.directAssets[0],
    ).toMatchObject({
      mappingId: "map-a1",
      statusNotes: "Runs the vulnerable build.",
    });
  });

  it("leaves out an asset whose issues are all fixed", () => {
    const summary = emptySummary();

    addDirectAssets(summary, [
      direct("a1", "p1", [{ status: FIXED, statusNotes: null }]),
    ]);

    expect(summary).toEqual(emptySummary());
  });

  it("adds the groups after the matchings of the bucket", () => {
    const summary = buildAffectedAssetsSummary([
      {
        mappingId: "m1",
        deviceGroupMatching: labels("DG1"),
        statusByVuln: {},
        notesByVuln: {},
        buckets: {
          NO_ISSUES: {
            count: 3,
            filter: { kind: "allExcept", excludedAssetIds: [] },
          },
        },
      },
    ]);

    addDirectAssets(summary, [direct("a1", "p1")]);

    expect(summary.NO_ISSUES.map((g) => g.assetCount)).toEqual([3, 1]);
  });
});
