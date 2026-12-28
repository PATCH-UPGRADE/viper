import { describe, expect, it, vi } from "vitest";
import { renderVexPrompt, type VexContext } from "../context";
import { planVexWrites } from "../process_output";
import type { VexResult } from "../tools";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ default: {} })); // renderVexPrompt and planVexWrites never query
vi.mock("@/features/vulnerabilities/server/records", () => ({})); // only the apply step uses it
vi.mock("@/features/vulnerabilities/server/affected", () => ({})); // only the apply step uses it

// A notification linking one vuln whose matching resolves to a device group with
// two assets, plus a second vuln/issue with no assets.
const context: VexContext = {
  notificationId: "notif_1",
  sourceRecordId: "src_1",
  markdown: "",
  issues: [
    {
      affectedId: "affected_a",
      issueId: "issue_a",
      vulnerabilityId: "vuln_a",
      assetIds: ["asset_reachable", "asset_unreachable"],
    },
    {
      affectedId: "affected_b",
      issueId: "issue_b",
      vulnerabilityId: "vuln_b",
      assetIds: [],
    },
    {
      affectedId: "affected_no_issue",
      issueId: null,
      vulnerabilityId: "vuln_b",
      assetIds: ["asset_reachable"],
    },
  ],
};

describe("planVexWrites", () => {
  it("files a product NOT_AFFECTED with a justification as the product's report", () => {
    const result: VexResult = {
      affected_a: {
        status: {
          status: "NOT_AFFECTED",
          justification: "COMPONENT_NOT_PRESENT",
        },
        reasonWhy: "Note says the affected feature is not enabled.",
        confidence: "Matched",
      },
    };

    const { productReports, issueUpdates, assetOverrides } = planVexWrites(
      context,
      result,
    );
    expect(assetOverrides).toEqual([]);
    expect(issueUpdates).toEqual([]);
    expect(productReports).toEqual([
      {
        affectedId: "affected_a",
        vulnerabilityId: "vuln_a",
        status: "NOT_AFFECTED",
        justification: "COMPONENT_NOT_PRESENT",
        confidence: "Matched",
        notes: "Note says the affected feature is not enabled.",
      },
    ]);
  });

  it("creates an asset override and leaves the group issue untouched when only one asset differs", () => {
    const result: VexResult = {
      affected_a: {
        // no group status => group issue unchanged
        assets: [
          {
            id: "asset_unreachable",
            status: {
              status: "NOT_AFFECTED",
              justification: "HOSPITAL_COMPENSATING_CONTROL",
            },
            reasonWhy: "Asset is not reachable over the network.",
          },
        ],
      },
    };

    const { issueUpdates, assetOverrides } = planVexWrites(context, result);
    expect(issueUpdates).toEqual([]);
    expect(assetOverrides).toEqual([
      {
        issueId: "issue_a",
        assetId: "asset_unreachable",
        status: "NOT_AFFECTED",
        justification: "HOSPITAL_COMPENSATING_CONTROL",
        notes: "Asset is not reachable over the network.",
      },
    ]);
  });

  it("files a product UNDER_INVESTIGATION when device detail is insufficient", () => {
    const result: VexResult = {
      affected_b: {
        status: { status: "UNDER_INVESTIGATION" },
        reasonWhy: "Not enough detail about the device firmware.",
        confidence: "NeedsReview",
      },
    };

    const { productReports } = planVexWrites(context, result);
    expect(productReports).toEqual([
      {
        affectedId: "affected_b",
        vulnerabilityId: "vuln_b",
        status: "UNDER_INVESTIGATION",
        justification: null,
        confidence: "NeedsReview",
        notes: "Not enough detail about the device firmware.",
      },
    ]);
  });

  it("supports a group update and an asset override together", () => {
    const result: VexResult = {
      affected_a: {
        hospitalDecision: {
          status: "NOT_AFFECTED",
          justification: "HOSPITAL_ACCEPTS_RISK",
        },
        reasonWhy: "The hospital accepted the risk for this device class.",
        confidence: "Matched",
        assets: [
          {
            id: "asset_reachable",
            status: null,
            reasonWhy: "This one asset has an unusual config.",
          },
        ],
      },
    };

    const { issueUpdates, assetOverrides } = planVexWrites(context, result);
    expect(issueUpdates).toHaveLength(1);
    expect(assetOverrides).toEqual([
      {
        issueId: "issue_a",
        assetId: "asset_reachable",
        status: null,
        justification: null,
        notes: "This one asset has an unusual config.",
      },
    ]);
  });

  it("skips hallucinated issue ids not present in context", () => {
    const result: VexResult = {
      not_a_real_product: {
        status: { status: "AFFECTED" },
        reasonWhy: "x",
        confidence: "Matched",
      },
    };
    expect(planVexWrites(context, result)).toEqual({
      productReports: [],
      issueUpdates: [],
      assetOverrides: [],
    });
  });

  it("skips NOT_AFFECTED without a justification", () => {
    const result = {
      affected_a: {
        // deliberately missing justification (bypasses the zod guard)
        status: { status: "NOT_AFFECTED" },
        reasonWhy: "x",
        confidence: "Matched",
      },
    } as unknown as VexResult;
    expect(planVexWrites(context, result).productReports).toEqual([]);
  });

  it("skips asset overrides for assets not reachable through the issue", () => {
    const result: VexResult = {
      affected_a: {
        assets: [
          {
            id: "asset_from_another_group",
            status: {
              status: "NOT_AFFECTED",
              justification: "HOSPITAL_COMPENSATING_CONTROL",
            },
            reasonWhy: "x",
          },
        ],
      },
    };
    expect(planVexWrites(context, result).assetOverrides).toEqual([]);
  });

  it("treats an empty object value as no change", () => {
    const result: VexResult = { affected_a: {}, affected_b: {} };
    expect(planVexWrites(context, result)).toEqual({
      productReports: [],
      issueUpdates: [],
      assetOverrides: [],
    });
  });

  it("drops hospital decisions on a product with no Issue, but keeps its product claim", () => {
    const result: VexResult = {
      affected_no_issue: {
        status: { status: "AFFECTED" },
        hospitalDecision: {
          status: "NOT_AFFECTED",
          justification: "HOSPITAL_ACCEPTS_RISK",
        },
        assets: [{ id: "asset_reachable", status: null, reasonWhy: "x" }],
        confidence: "Matched",
      },
    };
    const plan = planVexWrites(context, result);
    expect(plan.productReports).toHaveLength(1);
    expect(plan.issueUpdates).toEqual([]);
    expect(plan.assetOverrides).toEqual([]);
  });
});

describe("renderVexPrompt products section", () => {
  type Row = Parameters<typeof renderVexPrompt>[0]["issueRenders"][number];
  const row = (overrides: Partial<Row>): Row => ({
    affectedId: "affected_a",
    cve: "CVE-2024-0001",
    matching: {
      id: "m1",
      manufacturerId: "mf1",
      productId: "p1",
      versionId: "v1",
      versionRange: null,
      manufacturer: { canonicalDisplayName: "BD" },
      product: { canonicalDisplayName: "Alaris" },
      version: { canonicalDisplayName: "12.3" },
    },
    groups: [],
    assetIds: [],
    status: "AFFECTED",
    issue: null,
    ...overrides,
  });

  it("shows each product's status and the hospital decision apart", () => {
    const prompt = renderVexPrompt({
      sources: [],
      vulnerabilities: [],
      remediations: [],
      candidateGroups: [],
      issueRenders: [
        // the hospital accepted the risk for the whole group
        row({
          assetIds: ["asset_1", "asset_2"],
          issue: {
            status: "NOT_AFFECTED",
            justification: "HOSPITAL_ACCEPTS_RISK",
          },
        }),
        // no hospital decision yet
        row({
          affectedId: "affected_b",
          status: "UNDER_INVESTIGATION",
          issue: { status: null, justification: null },
        }),
        // a NOT_AFFECTED product has no Issue
        row({ affectedId: "affected_c", status: "NOT_AFFECTED" }),
      ],
      notes: [],
      labels: {
        assetLabel: new Map([
          ["asset_1", "PUMP-001"],
          ["asset_2", "PUMP-002"],
        ]),
        groupLabel: new Map(),
        matchingLabel: new Map(),
        displayIdById: new Map(),
      },
    });

    expect(prompt).toContain(
      "## Products to sort\n\n" +
        "Return a determination keyed by these exact product ids. Omit an id (or return `{}`) to leave it unchanged.\n\n" +
        "- Product `affected_a` — current status AFFECTED, hospital decision NOT_AFFECTED (HOSPITAL_ACCEPTS_RISK)\n" +
        "  - Vulnerability: CVE-2024-0001\n" +
        "  - Device: BD Alaris 12.3\n" +
        "  - Assets (2): PUMP-001 (id: asset_1), PUMP-002 (id: asset_2)\n\n" +
        "- Product `affected_b` — current status UNDER_INVESTIGATION, hospital decision none\n" +
        "  - Vulnerability: CVE-2024-0001\n" +
        "  - Device: BD Alaris 12.3\n" +
        "  - Assets (0): none\n\n" +
        "- Product `affected_c` — current status NOT_AFFECTED, hospital decision none possible (the product is not affected)\n" +
        "  - Vulnerability: CVE-2024-0001\n" +
        "  - Device: BD Alaris 12.3\n" +
        "  - Assets (0): none",
    );
  });
});
