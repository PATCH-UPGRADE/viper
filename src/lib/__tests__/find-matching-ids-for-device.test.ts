// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: { deviceGroupMatching: { findMany: vi.fn() } },
}));

vi.mock("@/lib/db", () => ({ default: mockPrisma }));
vi.mock("@/trpc/middleware", () => ({ requireExistence: vi.fn() }));
vi.mock("../tokens", () => ({ consumeUserToken: vi.fn() }));

const { findMatchingIdsForDevice, findStrictMatchingIdsForDevice } =
  await import("../router-utils");

const device = {
  id: "a1",
  manufacturerId: "mf",
  productId: "pr",
  versionId: "ver-2",
  version: { canonicalName: "2.0.0" },
};

const matchings = [
  {
    id: "wildcard",
    manufacturerId: "mf",
    productId: null,
    versionId: null,
    versionRange: null,
  },
  {
    id: "exact",
    manufacturerId: "mf",
    productId: "pr",
    versionId: "ver-2",
    versionRange: null,
  },
  {
    id: "other-version",
    manufacturerId: "mf",
    productId: "pr",
    versionId: "ver-1",
    versionRange: null,
  },
  {
    id: "in-range",
    manufacturerId: "mf",
    productId: "pr",
    versionId: null,
    versionRange: "vers:semver/<3.0.0",
  },
  {
    id: "out-of-range",
    manufacturerId: "mf",
    productId: "pr",
    versionId: null,
    versionRange: "vers:semver/>=3.0.0",
  },
];

beforeEach(() => {
  mockPrisma.deviceGroupMatching.findMany.mockReset();
  mockPrisma.deviceGroupMatching.findMany.mockResolvedValue(matchings);
});

describe("findStrictMatchingIdsForDevice", () => {
  it("keeps the matchings whose version rule the device satisfies", async () => {
    await expect(findStrictMatchingIdsForDevice(device)).resolves.toEqual([
      "wildcard",
      "exact",
      "in-range",
    ]);
    expect(
      mockPrisma.deviceGroupMatching.findMany.mock.calls[0][0].where,
    ).toEqual({
      manufacturerId: "mf",
      OR: [{ productId: null }, { productId: "pr" }],
    });
  });

  it("does not match an unknown-version device to a version-constrained rule", async () => {
    const unknown = { ...device, versionId: null, version: null };

    await expect(findStrictMatchingIdsForDevice(unknown)).resolves.toEqual([
      "wildcard",
    ]);
  });

  it("returns nothing, without a query, for a device with no manufacturer", async () => {
    await expect(
      findStrictMatchingIdsForDevice({ ...device, manufacturerId: null }),
    ).resolves.toEqual([]);
    expect(mockPrisma.deviceGroupMatching.findMany).not.toHaveBeenCalled();
  });
});

describe("findMatchingIdsForDevice", () => {
  it("also matches an unknown-version device on manufacturer and product", async () => {
    const unknown = { ...device, versionId: null, version: null };

    await expect(findMatchingIdsForDevice(unknown)).resolves.toEqual([
      "wildcard",
      "exact",
      "other-version",
      "in-range",
      "out-of-range",
    ]);
  });
});
