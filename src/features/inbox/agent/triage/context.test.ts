// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const {
  mockPrisma,
  mockIsEnabled,
  mockLinkedIds,
  mockGroups,
  mockWorkflowSummary,
} = vi.hoisted(() => ({
  mockPrisma: {
    deviceGroupMatching: { findMany: vi.fn() },
    vulnerability: { findMany: vi.fn() },
    workflow: { findMany: vi.fn() },
  },
  mockIsEnabled: vi.fn<(key: string) => boolean>(),
  mockLinkedIds: vi.fn(),
  mockGroups: vi.fn(),
  mockWorkflowSummary: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ default: mockPrisma }));
vi.mock("@/lib/features/server", () => ({ isEnabled: mockIsEnabled }));
vi.mock("../../server/source-links", () => ({
  notificationLinkedIds: mockLinkedIds,
}));
vi.mock("../device-asset-groups", () => ({
  deviceAssetGroupsForMatchings: mockGroups,
}));
vi.mock("@/features/notes/server/get-relevant-notes", () => ({
  getRelevantNotes: vi.fn(async () => []),
}));
// The real summary needs full workflow rows; these tests are only about whether it runs.
vi.mock("@/lib/markdown", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/markdown")>()),
  workflowClinicalSummary: mockWorkflowSummary,
}));

const { careAreaGroupLabel, gatherTriageContext, renderTriagePrompt } =
  await import("./context");

type Args = Parameters<typeof renderTriagePrompt>[0];
type Affected = Args["affectedAssets"][number];

const affected = (role: string | null, location: unknown): Affected => ({
  asset: {
    id: "asset-1",
    hostname: "PUMP-SIGMA-001",
    ip: null,
    role,
    location,
    utilization: null,
  },
  groupLabel: "Baxter Sigma Spectrum (Infusion Pump)",
});

const render = (affectedAssets: Affected[]) =>
  renderTriagePrompt({
    vulnerabilities: [],
    vexIssues: [],
    remediations: [],
    groups: [],
    matchingSummaries: [],
    includeIds: false,
    affectedAssets,
    notes: [],
    noteLabels: {
      assetLabel: new Map(),
      groupLabel: new Map(),
      matchingLabel: new Map(),
      displayIdById: new Map(),
    },
    workflowsMarkdown: null,
  });

describe("careAreaGroupLabel", () => {
  const group = {
    manufacturer: { canonicalDisplayName: "Baxter" },
    product: {
      canonicalDisplayName: "Sigma Spectrum",
      deviceType: { displayName: "Infusion Pump" },
    },
  };

  it("adds the product's device type to the group label", () => {
    expect(careAreaGroupLabel(group)).toBe(
      "Baxter Sigma Spectrum (Infusion Pump)",
    );
  });

  it("leaves out a missing device type", () => {
    expect(
      careAreaGroupLabel({
        ...group,
        product: { ...group.product, deviceType: null },
      }),
    ).toBe("Baxter Sigma Spectrum");
  });
});

describe("renderTriagePrompt care areas", () => {
  it("gives the group label, the asset's role, and the location", () => {
    expect(
      render([
        affected("ICU Bay Pump", {
          facility: "Main",
          building: "Medical-Surgical Unit",
        }),
      ]),
    ).toContain(
      "## Care areas (affected locations & device types)\n\n" +
        "- Baxter Sigma Spectrum (Infusion Pump) — ICU Bay Pump @ Main / Medical-Surgical Unit",
    );
  });

  it("leaves out a missing role or location", () => {
    const prompt = render([affected(null, {})]);

    expect(prompt).toMatch(/^- Baxter Sigma Spectrum \(Infusion Pump\)$/m);
    expect(prompt).not.toContain("unknown role");
  });
});

describe("gatherTriageContext — workflows flag", () => {
  const MATCHING = {
    id: "m1",
    manufacturer: { canonicalDisplayName: "Baxter" },
    product: { canonicalDisplayName: "Sigma Spectrum" },
    version: null,
    versionRange: null,
    versionStatus: "KNOWN",
  };
  const GROUP = {
    id: "g1",
    matchingIds: ["m1"],
    manufacturer: { canonicalDisplayName: "Baxter" },
    product: {
      canonicalDisplayName: "Sigma Spectrum",
      deviceTypeId: "dt-infusion-pump",
      deviceType: { displayName: "Infusion Pump" },
    },
    version: null,
    assets: [
      {
        id: "asset-1",
        hostname: "PUMP-SIGMA-001",
        ip: null,
        role: null,
        location: null,
        utilization: null,
      },
    ],
  };

  // A notification linked to one matching that resolves to one infusion pump
  const setup = (workflowsOn: boolean) => {
    vi.clearAllMocks();
    mockIsEnabled.mockImplementation(
      (key) => key !== "workflows" || workflowsOn,
    );
    mockLinkedIds.mockResolvedValue({
      vulnerabilityIds: [],
      remediationIds: [],
      deviceGroupMatchingIds: ["m1"],
    });
    mockPrisma.deviceGroupMatching.findMany.mockResolvedValue([MATCHING]);
    mockGroups.mockResolvedValue([GROUP]);
    mockPrisma.workflow.findMany.mockResolvedValue([]);
    mockWorkflowSummary.mockReturnValue("- ICU infusion therapy");
  };

  it("with workflows on, loads the affected devices' workflows into the prompt", async () => {
    setup(true);

    const context = await gatherTriageContext("notification-1");

    expect(mockPrisma.workflow.findMany).toHaveBeenCalledTimes(1);
    expect(context.markdown).toContain(
      "## Clinical workflows\n\n- ICU infusion therapy",
    );
  });

  it("with workflows off, never reads workflows and leaves the section out", async () => {
    setup(false);

    const context = await gatherTriageContext("notification-1");

    expect(mockIsEnabled).toHaveBeenCalledWith("workflows");
    expect(mockPrisma.workflow.findMany).not.toHaveBeenCalled();
    expect(mockWorkflowSummary).not.toHaveBeenCalled();
    expect(context.markdown).not.toContain("## Clinical workflows");
    // The rest of the context is still there
    expect(context.markdown).toContain("## Care areas");
  });
});

describe("gatherTriageContext — device exposure", () => {
  it("shows each product's status for its group, then each asset exception, with the decider's justification", async () => {
    vi.clearAllMocks();
    mockIsEnabled.mockReturnValue(false);
    mockLinkedIds.mockResolvedValue({
      vulnerabilityIds: ["vuln-1"],
      remediationIds: [],
      deviceGroupMatchingIds: [],
    });
    mockGroups.mockResolvedValue([
      {
        id: "g1",
        matchingIds: ["m1"],
        manufacturer: { canonicalDisplayName: "Baxter" },
        product: {
          canonicalDisplayName: "Sigma Spectrum",
          deviceTypeId: null,
          deviceType: null,
        },
        version: null,
        assets: [
          {
            id: "asset-1",
            hostname: "PUMP-SIGMA-001",
            ip: null,
            role: null,
            location: null,
            utilization: null,
          },
        ],
      },
    ]);
    const label = (
      manufacturer: string,
      product: string,
      version: string | null,
    ) => ({
      manufacturer: { canonicalDisplayName: manufacturer },
      product: { canonicalDisplayName: product },
      version: version ? { canonicalDisplayName: version } : null,
      versionRange: null,
      versionStatus: "KNOWN",
    });
    mockPrisma.vulnerability.findMany.mockResolvedValue([
      {
        id: "vuln-1",
        displayId: "CVE-2024-0001",
        severity: "HIGH",
        description: null,
        narrative: null,
        impact: null,
        records: [],
        remediations: [],
        affected: [
          // the vendor says affected; the hospital decided for the group, and one asset
          // follows the product status instead
          {
            status: "AFFECTED",
            deviceGroupMatchingId: "m1",
            deviceGroupMatching: {
              id: "m1",
              ...label("Baxter", "Sigma Spectrum", null),
            },
            reports: [
              {
                status: "AFFECTED",
                justification: null,
                updatedAt: new Date("2026-01-01T00:00:00Z"),
                record: { source: "VENDOR_ADVISORY" },
              },
            ],
            issue: {
              status: "NOT_AFFECTED",
              justification: "HOSPITAL_COMPENSATING_CONTROL",
              statusConfidence: "Matched",
              assets: [
                { assetId: "asset-1", status: null, justification: null },
              ],
            },
          },
          // the vendor says not affected; a NOT_AFFECTED product has no Issue
          {
            status: "NOT_AFFECTED",
            deviceGroupMatchingId: "m2",
            deviceGroupMatching: { id: "m2", ...label("BD", "Alaris", "12.3") },
            reports: [
              {
                status: "NOT_AFFECTED",
                justification: "COMPONENT_NOT_PRESENT",
                updatedAt: new Date("2026-01-01T00:00:00Z"),
                record: { source: "VENDOR_ADVISORY" },
              },
            ],
            issue: null,
          },
        ],
      },
    ]);

    const context = await gatherTriageContext("notification-1");

    expect(context.markdown).toContain(
      "<issues>\n## Device exposure review (already sorted for this notification)\n\n" +
        "- CVE-2024-0001 — **confirmed unaffected** (a compensating control is in place) [confidence: Matched] — device group Baxter Sigma Spectrum\n" +
        "- CVE-2024-0001 — **still affected** — asset PUMP-SIGMA-001\n" +
        "- CVE-2024-0001 — **confirmed unaffected** (the affected component is not present) — device group BD Alaris 12.3\n" +
        "</issues>",
    );
  });
});
