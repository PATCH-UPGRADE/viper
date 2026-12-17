// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma, mockGetSession } = vi.hoisted(() => {
  const prisma = {
    asset: {
      count: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
    },
    deviceGroupMatching: {
      findMany: vi.fn(),
    },
    affected: {
      findMany: vi.fn(),
    },
  };
  return {
    mockPrisma: prisma,
    mockGetSession: vi.fn(),
  };
});

vi.mock("@/lib/db", () => ({ default: mockPrisma }));

vi.mock("@/lib/auth-utils", () => ({
  getSession: mockGetSession,
  verifyApiKey: vi.fn(),
}));

vi.mock("@/lib/provenance/read", () => ({
  attachSources: vi.fn(async (_entityType: string, rows: unknown[]) => rows),
}));

import { assetsRouter } from "@/features/assets/server/routers";
import { AffectedStatus, IssueStatus } from "@/generated/prisma";
import { attachSources } from "@/lib/provenance/read";
import { createCallerFactory } from "@/trpc/init";
import { issuesRouter } from "../routers";

const createAssetsCaller = createCallerFactory(assetsRouter);
const createIssuesCaller = createCallerFactory(issuesRouter);

const makeSession = () => ({
  user: {
    id: "user-test",
    name: "Test User",
    email: "test@example.com",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  },
  session: {
    id: "session-1",
    userId: "user-test",
    token: "token",
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(),
    updatedAt: new Date(),
  },
});

const setup = () => {
  mockGetSession.mockResolvedValue(makeSession());
  return {
    // biome-ignore lint/suspicious/noExplicitAny: test stub for tRPC ctx
    assets: createAssetsCaller({ req: {} as any }),
    // biome-ignore lint/suspicious/noExplicitAny: test stub for tRPC ctx
    issues: createIssuesCaller({ req: {} as any }),
  };
};

const PUMP_MATCHING = {
  id: "matching-pumps",
  manufacturerId: "mf-baxter",
  productId: "prod-sigma",
  versionId: null,
  versionRange: null,
};

const RANGE_MATCHING = {
  id: "matching-versioned",
  manufacturerId: "mf-baxter",
  productId: "prod-sigma",
  versionId: null,
  versionRange: "vers:semver/>=1.0|<2.0",
};

const vulnerability = {
  id: "vuln-1",
  severity: "Critical",
  displayId: "CVE-2026-FOO",
  description: "Credential exposure",
  _count: { remediations: 1 },
  remediations: [],
};

const FLEET_ROW = {
  id: "issue-fleet",
  vulnerabilityId: "vuln-1",
  status: AffectedStatus.AFFECTED,
  deviceGroupMatching: PUMP_MATCHING,
  issue: {
    id: "issue-fleet",
    status: null,
    createdAt: new Date("2026-01-01"),
    affected: { vulnerabilityId: "vuln-1", vulnerability },
    assets: [{ assetId: "bar", status: IssueStatus.NOT_AFFECTED }],
  },
};

const makeAsset = (id: string) => ({
  id,
  manufacturerId: "mf-baxter",
  productId: "prod-sigma",
  versionId: null,
  version: null,
  updatedAt: new Date("2026-01-15"),
});

const PUMPS = [makeAsset("bar"), makeAsset("p2"), makeAsset("p3")];

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.asset.count.mockResolvedValue(PUMPS.length);
  mockPrisma.asset.findMany.mockResolvedValue(PUMPS);
  mockPrisma.deviceGroupMatching.findMany.mockResolvedValue([PUMP_MATCHING]);
  mockPrisma.affected.findMany.mockResolvedValue([FLEET_ROW]);
});

describe("assets.getManyDashboardInternal — effective issues per row", () => {
  it("shows the fleet issue on every pump and lets bar's exception win", async () => {
    const { assets } = setup();

    const result = await assets.getManyDashboardInternal({
      page: 1,
      pageSize: 25,
      search: "",
    });

    const issuesByAsset = Object.fromEntries(
      result.items.map((asset) => [
        asset.id,
        asset.issues.map(
          (issue: { id: string; effectiveStatus: AffectedStatus }) => [
            issue.id,
            issue.effectiveStatus,
          ],
        ),
      ]),
    );
    expect(issuesByAsset).toEqual({
      bar: [["issue-fleet", AffectedStatus.NOT_AFFECTED]],
      p2: [["issue-fleet", AffectedStatus.AFFECTED]],
      p3: [["issue-fleet", AffectedStatus.AFFECTED]],
    });
  });

  it("does not apply a version-constrained matching to an unknown-version group", async () => {
    mockPrisma.deviceGroupMatching.findMany.mockResolvedValue([RANGE_MATCHING]);
    mockPrisma.affected.findMany.mockResolvedValue([
      { ...FLEET_ROW, deviceGroupMatching: RANGE_MATCHING },
    ]);
    const { assets } = setup();

    const result = await assets.getManyDashboardInternal({
      page: 1,
      pageSize: 25,
      search: "",
    });

    for (const asset of result.items) {
      expect(asset.issues).toEqual([]);
    }
  });
});

describe("assets.getIssueMetricsInternal — effective issue counts", () => {
  const unremediatedVulnerability = {
    ...vulnerability,
    id: "vuln-2",
    displayId: "CVE-2026-BAR",
    _count: { remediations: 0 },
  };

  const fiveAssetFleet = () => {
    mockPrisma.asset.findMany.mockResolvedValue(
      ["a1", "a2", "a3", "a4", "a5"].map(makeAsset),
    );
  };

  const fleetRowWithA1Fixed = (groupDecision: IssueStatus | null) => ({
    ...FLEET_ROW,
    issue: {
      ...FLEET_ROW.issue,
      status: groupDecision,
      assets: [{ assetId: "a1", status: IssueStatus.FIXED }],
    },
  });

  const VULN_2_ROW = {
    id: "affected-pumps-vuln-2",
    vulnerabilityId: "vuln-2",
    status: AffectedStatus.AFFECTED,
    deviceGroupMatching: PUMP_MATCHING,
    issue: {
      id: "issue-vuln-2",
      status: IssueStatus.NOT_AFFECTED,
      createdAt: new Date("2026-01-01"),
      affected: {
        vulnerabilityId: "vuln-2",
        vulnerability: unremediatedVulnerability,
      },
      assets: [{ assetId: "a2", status: null }],
    },
  };

  it("counts one instance per affected asset and honors the override", async () => {
    const { assets } = setup();

    const metrics = await assets.getIssueMetricsInternal();

    expect(metrics.Critical).toEqual({
      active: 2,
      activeWithRemediations: 2,
      remediated: 0,
    });
    expect(metrics.High).toEqual({
      active: 0,
      activeWithRemediations: 0,
      remediated: 0,
    });
  });

  it("counts every effective issue instance across the fleet the rule covers", async () => {
    fiveAssetFleet();
    mockPrisma.affected.findMany.mockResolvedValue([
      fleetRowWithA1Fixed(null),
      VULN_2_ROW,
    ]);
    const { assets } = setup();

    const metrics = await assets.getIssueMetricsInternal();

    expect(metrics.Critical.active).toBe(5);
    expect(metrics.Critical.activeWithRemediations).toBe(4);
    expect(metrics.Critical.remediated).toBe(1);
  });

  it("moves every covered asset to remediated when the fleet issue is fixed", async () => {
    fiveAssetFleet();
    mockPrisma.affected.findMany.mockResolvedValue([
      fleetRowWithA1Fixed(IssueStatus.FIXED),
      VULN_2_ROW,
    ]);
    const { assets } = setup();

    const metrics = await assets.getIssueMetricsInternal();

    expect(metrics.Critical.remediated).toBe(5);
    expect(metrics.Critical.active).toBe(1);
  });
});

describe("assets.getRecentVulnerableInternal — newly vulnerable assets", () => {
  it("surfaces assets exposed only through a fleet rule and drops overridden ones", async () => {
    const { assets } = setup();

    const result = await assets.getRecentVulnerableInternal({
      pageSize: 10,
      createdAfter: new Date("2026-01-01"),
    });

    expect(result.items.map((asset) => asset.id)).toEqual(["p2", "p3"]);
    expect(result.totalCount).toBe(2);
  });

  it("caps the listed assets at pageSize but counts every newly vulnerable asset", async () => {
    const { assets } = setup();

    const result = await assets.getRecentVulnerableInternal({
      pageSize: 1,
      createdAfter: new Date("2026-01-01"),
    });

    expect(result.items.map((asset) => asset.id)).toEqual(["p2"]);
    expect(result.totalCount).toBe(2);
    // Sources are only read for the rows that are returned.
    expect(attachSources).toHaveBeenCalledWith("ASSET", [
      expect.objectContaining({ id: "p2" }),
    ]);
  });
});

describe("issues.getManyInternalByStatusAndAssetId — per-asset tabs", () => {
  it("lists bar's override under NOT_AFFECTED and hides the fleet issue from its AFFECTED tab", async () => {
    mockPrisma.asset.findUnique.mockResolvedValue(makeAsset("bar"));
    const { issues } = setup();

    const notAffected = await issues.getManyInternalByStatusAndAssetId({
      assetId: "bar",
      issueStatus: AffectedStatus.NOT_AFFECTED,
      page: 1,
      pageSize: 10,
      search: "",
    });
    const affected = await issues.getManyInternalByStatusAndAssetId({
      assetId: "bar",
      issueStatus: AffectedStatus.AFFECTED,
      page: 1,
      pageSize: 10,
      search: "",
    });

    expect(notAffected.items.map((issue) => issue.id)).toEqual(["issue-fleet"]);
    expect(affected.items).toEqual([]);
  });

  it("keeps the fleet issue on a sibling pump's AFFECTED tab", async () => {
    mockPrisma.asset.findUnique.mockResolvedValue(makeAsset("p2"));
    const { issues } = setup();

    const affected = await issues.getManyInternalByStatusAndAssetId({
      assetId: "p2",
      issueStatus: AffectedStatus.AFFECTED,
      page: 1,
      pageSize: 10,
      search: "",
    });

    expect(affected.items.map((issue) => issue.id)).toEqual(["issue-fleet"]);
  });
});
