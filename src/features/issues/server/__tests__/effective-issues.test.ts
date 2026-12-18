// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    deviceGroupMatching: { findMany: vi.fn() },
    affected: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ default: mockPrisma }));

import { AffectedStatus, IssueStatus } from "@/generated/prisma";
import { resolveEffectiveIssuesByAsset } from "../effective-issues";

// Every Baxter device, and Sigma pumps on version 2 only.
const BAXTER_WILDCARD = {
  id: "matching-baxter",
  manufacturerId: "mf-baxter",
  productId: null,
  versionId: null,
  versionRange: null,
};
const SIGMA_V2 = {
  id: "matching-sigma-v2",
  manufacturerId: "mf-baxter",
  productId: "prod-sigma",
  versionId: "ver-2",
  versionRange: null,
};

const pump = (id: string, versionId: string) => ({
  id,
  manufacturerId: "mf-baxter",
  productId: "prod-sigma",
  versionId,
  version: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.deviceGroupMatching.findMany.mockResolvedValue([
    BAXTER_WILDCARD,
    SIGMA_V2,
  ]);
  mockPrisma.affected.findMany.mockResolvedValue([
    {
      id: "affected-baxter",
      vulnerabilityId: "vuln-1",
      status: AffectedStatus.AFFECTED,
      deviceGroupMatching: BAXTER_WILDCARD,
      issue: { id: "issue-baxter", status: null, assets: [] },
    },
    {
      // The vendor says version 2 is not affected, so the row never got an Issue.
      id: "affected-sigma-v2",
      vulnerabilityId: "vuln-1",
      status: AffectedStatus.NOT_AFFECTED,
      deviceGroupMatching: SIGMA_V2,
      issue: null,
    },
  ]);
});

describe("resolveEffectiveIssuesByAsset", () => {
  it("lets a specific NOT_AFFECTED row with no Issue hide a wildcard AFFECTED row", async () => {
    const result = await resolveEffectiveIssuesByAsset(
      [pump("pump-v2", "ver-2"), pump("pump-v3", "ver-3")],
      {},
    );

    expect(result.get("pump-v2")).toEqual([]);
    expect(
      result.get("pump-v3")?.map((issue) => [issue.id, issue.effectiveStatus]),
    ).toEqual([["issue-baxter", AffectedStatus.AFFECTED]]);
  });

  it("marks an issue whose status comes from the asset's own exception", async () => {
    mockPrisma.affected.findMany.mockResolvedValueOnce([
      {
        id: "affected-baxter",
        vulnerabilityId: "vuln-1",
        status: AffectedStatus.AFFECTED,
        deviceGroupMatching: BAXTER_WILDCARD,
        issue: {
          id: "issue-baxter",
          status: null,
          // Pump A has its own decision; pump B follows the group.
          assets: [{ assetId: "pump-a", status: IssueStatus.NOT_AFFECTED }],
        },
      },
    ]);

    const result = await resolveEffectiveIssuesByAsset(
      [pump("pump-a", "ver-3"), pump("pump-b", "ver-3")],
      {},
    );

    const [a] = result.get("pump-a") ?? [];
    const [b] = result.get("pump-b") ?? [];
    expect(a.hasAssetException).toBe(true);
    expect(a.effectiveStatus).toBe(AffectedStatus.NOT_AFFECTED);
    expect(b.hasAssetException).toBe(false);
    expect(b.effectiveStatus).toBe(AffectedStatus.AFFECTED);
  });
});
