// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: { sourceRecord: { count: vi.fn(), update: vi.fn() } },
}));
vi.mock("@/lib/db", () => ({ default: mockPrisma }));

const {
  markInventoryMatch,
  notificationInInventory,
  sourceRecordInInventory,
  visibleToUser,
} = await import("../inventory-match");
const { notRejected } = await import("../../types");

const ownedGroup = {
  OR: [
    { productId: null, manufacturer: { assets: { some: {} } } },
    { product: { assets: { some: {} } } },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.sourceRecord.update.mockResolvedValue({});
});

describe("sourceRecordInInventory", () => {
  const [byAsset, byGroup, byVulnerability] = sourceRecordInInventory.OR as [
    unknown,
    unknown,
    unknown,
  ];

  it("has exactly three paths", () => {
    expect(sourceRecordInInventory.OR).toHaveLength(3);
  });

  it("matches a record linked to an asset, unless the link was rejected", () => {
    expect(byAsset).toEqual({ assets: { some: notRejected } });
  });

  it("matches a record linked to a device group we own something of, ignoring version", () => {
    expect(byGroup).toEqual({
      deviceGroupMatchings: {
        some: { AND: [notRejected, { deviceGroupMatching: ownedGroup }] },
      },
    });
    expect(JSON.stringify(byGroup)).not.toMatch(/version/i);
  });

  it("matches a record linked to a vulnerability with an Issue on an owned asset or group", () => {
    expect(byVulnerability).toEqual({
      vulnerabilities: {
        some: {
          AND: [
            notRejected,
            {
              vulnerability: {
                issues: {
                  some: {
                    OR: [
                      { assetId: { not: null } },
                      { deviceGroupMatching: ownedGroup },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    });
  });
});

describe("notificationInInventory", () => {
  it("matches a notification when any of its records touches the inventory", () => {
    expect(notificationInInventory).toEqual({
      sourceLinks: { some: { sourceRecord: sourceRecordInInventory } },
    });
  });
});

describe("visibleToUser", () => {
  it("shows what touches the inventory, or what this user has already read", () => {
    expect(visibleToUser("user-1")).toEqual({
      OR: [notificationInInventory, { reads: { some: { userId: "user-1" } } }],
    });
  });

  it("is per user: another user's read does not count", () => {
    expect(visibleToUser("user-2")).not.toEqual(visibleToUser("user-1"));
  });
});

describe("markInventoryMatch", () => {
  it("asks about this one record, with the shared filter", async () => {
    mockPrisma.sourceRecord.count.mockResolvedValue(1);

    await markInventoryMatch("src-1");

    expect(mockPrisma.sourceRecord.count).toHaveBeenCalledWith({
      where: { id: "src-1", AND: [sourceRecordInInventory] },
    });
  });

  it("marks the record skipped and says so when nothing matches", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T10:00:00Z"));
    mockPrisma.sourceRecord.count.mockResolvedValue(0);

    try {
      await expect(markInventoryMatch("src-1")).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }

    expect(mockPrisma.sourceRecord.update).toHaveBeenCalledWith({
      where: { id: "src-1" },
      data: { notificationSkippedAt: new Date("2026-12-09T10:00:00Z") },
    });
  });

  // A resumed record that now matches must no longer count as skipped.
  it("clears the mark and says so when something matches", async () => {
    mockPrisma.sourceRecord.count.mockResolvedValue(2);

    await expect(markInventoryMatch("src-1")).resolves.toBe(true);

    expect(mockPrisma.sourceRecord.update).toHaveBeenCalledWith({
      where: { id: "src-1" },
      data: { notificationSkippedAt: null },
    });
  });

  it("reads and writes through the client it is given", async () => {
    const tx = { sourceRecord: { count: vi.fn(), update: vi.fn() } };
    tx.sourceRecord.count.mockResolvedValue(1);

    // biome-ignore lint/suspicious/noExplicitAny: a partial transaction client
    await markInventoryMatch("src-1", tx as any);

    expect(tx.sourceRecord.count).toHaveBeenCalled();
    expect(tx.sourceRecord.update).toHaveBeenCalled();
    expect(mockPrisma.sourceRecord.count).not.toHaveBeenCalled();
    expect(mockPrisma.sourceRecord.update).not.toHaveBeenCalled();
  });
});
