// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockIsEnabled, mockPrefetchDebrief, mockPrefetch } = vi.hoisted(() => ({
  mockIsEnabled: vi.fn<(key: string) => boolean>(),
  mockPrefetchDebrief: vi.fn(),
  mockPrefetch: vi.fn(),
}));

vi.mock("@/lib/features/server", () => ({ isEnabled: mockIsEnabled }));
vi.mock("@/features/debrief/server/prefetch", () => ({
  prefetchDebrief: mockPrefetchDebrief,
}));

vi.mock("@/trpc/server", () => ({
  prefetch: mockPrefetch,
  trpc: {
    overview: {
      suggestedNotifications: { queryOptions: () => "suggestedNotifications" },
      recentUpdates: { queryOptions: () => "recentUpdates" },
      suggestedWorkOrders: { queryOptions: () => "suggestedWorkOrders" },
    },
  },
}));

import { prefetchOverview } from "../prefetch";

const OTHER_QUERIES = [
  ["suggestedNotifications"],
  ["recentUpdates"],
  ["suggestedWorkOrders"],
];

beforeEach(() => {
  vi.clearAllMocks();
  mockIsEnabled.mockImplementation(() => true);
});

describe("prefetchOverview", () => {
  it("prefetches the debrief and the other three cards with debrief on", () => {
    prefetchOverview();

    expect(mockPrefetchDebrief).toHaveBeenCalledTimes(1);
    expect(mockPrefetch.mock.calls).toEqual(OTHER_QUERIES);
  });

  it("with debrief off, skips the debrief and still prefetches the other three", () => {
    mockIsEnabled.mockImplementation((key) => key !== "debrief");

    prefetchOverview();

    expect(mockPrefetchDebrief).not.toHaveBeenCalled();
    expect(mockPrefetch.mock.calls).toEqual(OTHER_QUERIES);
  });
});
