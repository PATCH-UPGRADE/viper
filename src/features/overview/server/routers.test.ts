// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    notification: { findMany: vi.fn() },
    fieldChange: { findMany: vi.fn() },
    asset: { findMany: vi.fn(), count: vi.fn(), groupBy: vi.fn() },
    version: { findMany: vi.fn() },
    workOrderTicket: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ default: mockPrisma }));

import {
  notificationInInventory,
  visibleToUser,
} from "@/features/inbox/server/inventory-match";
import { createCallerFactory } from "@/trpc/init";
import { overviewRouter } from "./routers";

const createCaller = createCallerFactory(overviewRouter);
const caller = createCaller({
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  auth: { user: { id: "user-test" } } as any,
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
} as any);

/** Four assets of one manufacturer + product, version unknown. */
const OWNED = {
  manufacturerId: "mfr-1",
  productId: "prod-1",
  versionId: null,
  _count: { _all: 4 },
};

/** Matching that resolves to OWNED: same manufacturer + product, no version pin. */
const ownedMatching = {
  deviceGroupMatchingId: "dgm-owned",
  confidence: "Matched",
  deviceGroupMatching: {
    manufacturerId: "mfr-1",
    productId: "prod-1",
    versionId: null,
    versionRange: null,
  },
};

/** Matching for a manufacturer that owns nothing in the inventory. */
const unownedMatching = {
  deviceGroupMatchingId: "dgm-unowned",
  confidence: "Matched",
  deviceGroupMatching: {
    manufacturerId: "mfr-absent",
    productId: null,
    versionId: null,
    versionRange: null,
  },
};

const notification = (
  id: string,
  type: string,
  matchings: unknown[],
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
): any => ({
  id,
  title: `${id} title`,
  summary: null,
  type,
  priority: "High",
  createdAt: new Date(),
  sourceLinks: [{ sourceRecord: { deviceGroupMatchings: matchings } }],
});

describe("overview.suggestedNotifications", () => {
  beforeEach(() => {
    mockPrisma.notification.findMany.mockResolvedValue([]);
  });

  it("lists the user's unread notifications that touch the inventory", async () => {
    await caller.suggestedNotifications();

    expect(mockPrisma.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          reads: { none: { userId: "user-test" } },
          AND: [notificationInInventory],
        },
      }),
    );
  });
});

describe("overview.recentUpdates", () => {
  beforeEach(() => {
    mockPrisma.asset.groupBy.mockResolvedValue([]);
    mockPrisma.version.findMany.mockResolvedValue([]);
    mockPrisma.notification.findMany.mockResolvedValue([]);
    mockPrisma.fieldChange.findMany.mockResolvedValue([]);
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([]);
    mockPrisma.asset.findMany.mockResolvedValue([]);
  });

  it("shows only what this user may see in the inbox", async () => {
    await caller.recentUpdates();

    expect(mockPrisma.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: [visibleToUser("user-test")],
        }),
      }),
    );
  });

  it("lists every notification the query returns, each with its owned-asset count", async () => {
    mockPrisma.asset.groupBy.mockResolvedValue([OWNED]);
    mockPrisma.notification.findMany.mockResolvedValue([
      notification("owned", "Advisory", [ownedMatching]),
      notification("unowned-group", "Advisory", [unownedMatching]),
      notification("no-matchings", "Advisory", []),
      notification("recall", "Recall", [ownedMatching]),
    ]);

    const result = await caller.recentUpdates();

    expect(result.advisories.count).toBe(3);
    const counts = Object.fromEntries(
      result.advisories.items.map((n) => [n.id, n.assetCount]),
    );
    expect(counts).toEqual({ owned: 4, "unowned-group": 0, "no-matchings": 0 });
    expect(result.recalls.count).toBe(1);
  });

  it("does not query UpdateAvailable — the card has no chip for it", async () => {
    await caller.recentUpdates();

    expect(mockPrisma.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          type: { in: ["Advisory", "Recall"] },
        }),
      }),
    );
  });

  it("windows every query to the same point exactly 24 hours back", async () => {
    const now = new Date("2026-08-10T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);

    try {
      await caller.recentUpdates();
    } finally {
      vi.useRealTimers();
    }

    const since = new Date("2026-08-09T12:00:00.000Z");
    const windowed = (field: string) =>
      expect.objectContaining({
        where: expect.objectContaining({ [field]: { gte: since } }),
      });

    // All three date-filtered queries must share one cutoff, or the chip
    // counts would describe different windows.
    expect(mockPrisma.notification.findMany).toHaveBeenCalledWith(
      windowed("createdAt"),
    );
    expect(mockPrisma.fieldChange.findMany).toHaveBeenCalledWith(
      windowed("changedAt"),
    );
    expect(mockPrisma.asset.findMany).toHaveBeenCalledWith(
      windowed("createdAt"),
    );
  });

  it("does not count assets through a matching the user rejected", async () => {
    mockPrisma.asset.groupBy.mockResolvedValue([OWNED]);
    mockPrisma.notification.findMany.mockResolvedValue([
      notification("rejected", "Advisory", [
        { ...ownedMatching, confidence: "Rejected" },
      ]),
    ]);

    const result = await caller.recentUpdates();

    expect(result.advisories.items[0].assetCount).toBe(0);
  });

  it("collapses repeated status changes to the latest per ticket, and skips deleted tickets", async () => {
    // Newest first, as the router orders them.
    mockPrisma.fieldChange.findMany.mockResolvedValue([
      {
        entityId: "t1",
        oldValue: "IN_PROGRESS",
        newValue: "DONE",
        changedAt: new Date("2026-08-05T10:00:00Z"),
      },
      {
        entityId: "deleted",
        oldValue: "TO_DO",
        newValue: "DONE",
        changedAt: new Date("2026-08-05T09:30:00Z"),
      },
      {
        entityId: "t1",
        oldValue: "TO_DO",
        newValue: "IN_PROGRESS",
        changedAt: new Date("2026-08-05T09:00:00Z"),
      },
    ]);
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      { id: "t1", summary: "Patch pumps" },
    ]);

    const result = await caller.recentUpdates();

    expect(mockPrisma.workOrderTicket.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ["t1", "deleted"] }, isDraft: false },
      }),
    );
    expect(result.workOrders.count).toBe(1);
    expect(result.workOrders.items[0]).toEqual({
      id: "t1",
      summary: "Patch pumps",
      changedAt: new Date("2026-08-05T10:00:00Z"),
      from: "IN_PROGRESS",
      to: "DONE",
    });
  });

  it("counts new assets individually but lists them collapsed by model", async () => {
    const monitor = {
      manufacturerId: "mfr-ge",
      productId: "prod-b650",
      manufacturer: { canonicalDisplayName: "GE" },
      product: { canonicalDisplayName: "CARESCAPE B650" },
    };
    const fleet = [{ integration: { name: "teamplay Fleet" } }];
    mockPrisma.asset.findMany.mockResolvedValue([
      {
        id: "a1",
        createdAt: new Date(),
        ...monitor,
        externalMappings: fleet,
      },
      {
        id: "a2",
        createdAt: new Date(),
        ...monitor,
        externalMappings: fleet,
      },
      {
        id: "a3",
        createdAt: new Date(),
        ...monitor,
        externalMappings: fleet,
      },
      {
        id: "a4",
        createdAt: new Date(),
        manufacturerId: "mfr-mindray",
        productId: "prod-resona",
        manufacturer: { canonicalDisplayName: "Mindray" },
        product: { canonicalDisplayName: "Resona 7" },
        externalMappings: [],
      },
    ]);

    const result = await caller.recentUpdates();

    expect(result.newAssets.count).toBe(4);
    expect(result.newAssets.items).toEqual([
      {
        key: "mfr-ge:prod-b650:teamplay Fleet",
        label: "GE CARESCAPE B650",
        source: "teamplay Fleet",
        count: 3,
      },
      {
        key: "mfr-mindray:prod-resona:",
        label: "Mindray Resona 7",
        source: null,
        count: 1,
      },
    ]);
    expect(result.totalCount).toBe(4);
  });
});
