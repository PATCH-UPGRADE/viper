// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findIntegrations: vi.fn(),
  findMapping: vi.fn(),
  findMappings: vi.fn(),
  findAssets: vi.fn(),
  loadContext: vi.fn(),
  enabledModules: vi.fn(),
  captureException: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => ({
  captureException: mocks.captureException,
}));
vi.mock("@/lib/db", () => ({
  default: {
    integration: { findMany: mocks.findIntegrations },
    asset: { findMany: mocks.findAssets },
    externalAssetMapping: {
      findFirst: mocks.findMapping,
      findMany: mocks.findMappings,
    },
  },
}));
vi.mock("../context", () => ({ loadIntegrationContext: mocks.loadContext }));
vi.mock("../registry", () => ({
  enabledModules: mocks.enabledModules,
  displayNameFor: (platform: string) => platform,
}));

import {
  getAssetUtilization,
  getDeviceTypeUtilization,
  resolveUtilizationRange,
  utilizationInputSchema,
} from "../utilization";

const NOW = new Date("2026-12-17T12:00:00Z");
const DEVICE_TYPE = { displayName: "Ultrasound", nameMappings: ["us"] };

const forAsset = vi.fn();
const forDeviceType = vi.fn();
const platformModule = {
  definition: { platform: "ORDR" },
  utilization: { guidance: "Read it like this.", forAsset, forDeviceType },
  createSession: () => ({ request: vi.fn() }),
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.enabledModules.mockReturnValue([
    platformModule,
    { definition: { platform: "FLEET" } },
  ]);
  mocks.findIntegrations.mockResolvedValue([
    { id: "int_1", name: "Main ORDR", platform: "ORDR" },
  ]);
  mocks.findAssets.mockImplementation(
    async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.map((id) => ({
        id,
        hostname: id.replace(/^a/, "us-"),
        product: null,
      })),
  );
  mocks.loadContext.mockResolvedValue({
    module: platformModule,
    config: {},
    creds: {},
  });
});

describe("resolveUtilizationRange", () => {
  const resolve = (input: { startTime?: string; endTime?: string }) => {
    const { start, end } = resolveUtilizationRange(input, NOW);
    return [start.toISOString(), end.toISOString()];
  };

  it.each([
    [{}, "2026-11-17T12:00:00.000Z", "2026-12-17T12:00:00.000Z"],
    [
      { startTime: "-7d", endTime: "Now" },
      "2026-12-10T12:00:00.000Z",
      "2026-12-17T12:00:00.000Z",
    ],
    [
      { startTime: "-2w", endTime: "-12h" },
      "2026-12-03T12:00:00.000Z",
      "2026-12-17T00:00:00.000Z",
    ],
    [
      { endTime: "2026-12-01T00:00:00-05:00" },
      "2026-11-01T05:00:00.000Z",
      "2026-12-01T05:00:00.000Z",
    ],
    [
      { startTime: "-1d", endTime: "2027-01-01T00:00:00Z" },
      "2026-12-16T12:00:00.000Z",
      "2026-12-17T12:00:00.000Z",
    ],
  ])("resolves %j", (input, start, end) => {
    expect(resolve(input)).toEqual([start, end]);
  });

  it.each([
    { startTime: "now", endTime: "-1d" },
    { startTime: "2027-01-01T00:00:00Z", endTime: "2027-01-02T00:00:00Z" },
  ])("refuses %j", (input) => {
    expect(() => resolve(input)).toThrow(/startTime must be before endTime/);
  });

  it.each(["yesterday", "7d", "-7m", "1796083200", "2026-12-01T00:00:00"])(
    "does not accept %s as a time",
    (startTime) => {
      const result = utilizationInputSchema.safeParse({ id: "a", startTime });
      expect(result.success).toBe(false);
    },
  );
});

describe("getAssetUtilization", () => {
  const asset = { id: "asset_1", macAddress: "02:00:00:00:00:AA" };

  it("asks only enabled integrations of platforms that report utilization", async () => {
    mocks.findMapping.mockResolvedValue({ externalId: "ext_1" });
    forAsset.mockResolvedValue(12);

    const { sources } = await getAssetUtilization(asset, {});

    expect(mocks.findIntegrations.mock.calls[0][0].where).toEqual({
      enabled: true,
      platform: { in: ["ORDR"] },
    });
    expect(forAsset.mock.calls[0][1]).toEqual({
      externalId: "ext_1",
      macAddress: asset.macAddress,
    });
    expect(sources).toEqual([
      {
        integration: "Main ORDR",
        platform: "ORDR",
        guidance: "Read it like this.",
        error: null,
        utilizationPercent: 12,
      },
    ]);
  });

  it("keeps the other answers when one integration fails", async () => {
    mocks.findIntegrations.mockResolvedValue([
      { id: "int_1", name: "Main ORDR", platform: "ORDR" },
      { id: "int_2", name: "Other ORDR", platform: "ORDR" },
    ]);
    mocks.findMapping.mockResolvedValue(null);
    forAsset
      .mockRejectedValueOnce(new Error("unknown MAC"))
      .mockResolvedValueOnce(5);

    const { sources } = await getAssetUtilization(asset, {});

    expect(
      sources.map(({ error, utilizationPercent }) => [
        error,
        utilizationPercent,
      ]),
    ).toEqual([
      ["unknown MAC", null],
      [null, 5],
    ]);
    expect(mocks.captureException).not.toHaveBeenCalled();
  });

  it("does not show the message of an error that is not from the platform", async () => {
    const failure = new Error("Invalid `prisma.externalAssetMapping` call");
    mocks.findMapping.mockRejectedValue(failure);

    const { sources } = await getAssetUtilization(asset, {});

    expect(sources[0]).toMatchObject({
      error: "VIPER could not ask this integration",
      utilizationPercent: null,
    });
    expect(mocks.captureException).toHaveBeenCalledWith(failure, {
      tags: { platform: "ORDR" },
    });
  });

  it("gives up on a source that does not answer in time", async () => {
    vi.useFakeTimers();
    try {
      mocks.findIntegrations.mockResolvedValue([
        { id: "int_1", name: "Slow ORDR", platform: "ORDR" },
        { id: "int_2", name: "Fast ORDR", platform: "ORDR" },
      ]);
      mocks.findMapping.mockResolvedValue(null);
      forAsset
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValueOnce(7);

      const pending = getAssetUtilization(asset, {});
      await vi.advanceTimersByTimeAsync(30_000);
      const { sources } = await pending;

      expect(sources.map((s) => [s.error, s.utilizationPercent])).toEqual([
        ["The integration did not answer in time", null],
        [null, 7],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("getDeviceTypeUtilization", () => {
  it("names the VIPER asset of each device, the most used first", async () => {
    forDeviceType.mockResolvedValue([
      { externalId: "e1", utilizationPercent: 4 },
      { externalId: "e2", utilizationPercent: 12 },
      { externalId: "e3", utilizationPercent: 0 },
    ]);
    mocks.findMappings.mockResolvedValue([
      { externalId: "e1", itemId: "a1" },
      { externalId: "e2", itemId: "a2" },
    ]);

    const { sources } = await getDeviceTypeUtilization(DEVICE_TYPE, {});

    expect(forDeviceType.mock.calls[0][1]).toEqual(["Ultrasound", "us"]);
    expect(sources[0]).toMatchObject({
      error: null,
      averageUtilizationPercent: 5.3,
      deviceCount: 3,
      devicesNotInViper: 1,
      devices: [
        { assetId: "a2", name: "us-2", utilizationPercent: 12 },
        { assetId: "a1", name: "us-1", utilizationPercent: 4 },
      ],
    });
  });

  it("lists at most 100 devices and averages all of them", async () => {
    const readings = Array.from({ length: 150 }, (_, i) => ({
      externalId: `e${i}`,
      utilizationPercent: i < 75 ? 0 : 10,
    }));
    forDeviceType.mockResolvedValue(readings);
    mocks.findMappings.mockResolvedValue(
      readings.map(({ externalId }) => ({
        externalId,
        itemId: externalId,
      })),
    );

    const { sources } = await getDeviceTypeUtilization(DEVICE_TYPE, {});

    expect(sources[0].devices).toHaveLength(100);
    expect(sources[0]).toMatchObject({
      deviceCount: 150,
      devicesNotInViper: 0,
      averageUtilizationPercent: 5,
    });
  });

  it("counts a device once when the platform returns it twice", async () => {
    forDeviceType.mockResolvedValue([
      { externalId: "e1", utilizationPercent: 4 },
      { externalId: "e2", utilizationPercent: 8 },
      { externalId: "e1", utilizationPercent: 4 },
    ]);
    mocks.findMappings.mockResolvedValue([{ externalId: "e1", itemId: "a1" }]);

    const { sources } = await getDeviceTypeUtilization(DEVICE_TYPE, {});

    expect(sources[0]).toMatchObject({
      averageUtilizationPercent: 6,
      deviceCount: 2,
      devicesNotInViper: 1,
      devices: [{ assetId: "a1", name: "us-1", utilizationPercent: 4 }],
    });
  });

  it("keeps each query under the bind variable limit of PostgreSQL", async () => {
    const readings = Array.from({ length: 40_000 }, (_, i) => ({
      externalId: `e${i}`,
      utilizationPercent: 1,
    }));
    forDeviceType.mockResolvedValue(readings);
    mocks.findMappings.mockImplementation(async ({ where }) =>
      where.externalId.in.map((externalId: string) => ({
        externalId,
        itemId: externalId,
      })),
    );

    const { sources } = await getDeviceTypeUtilization(DEVICE_TYPE, {});

    expect(sources[0]).toMatchObject({
      error: null,
      deviceCount: 40_000,
      devicesNotInViper: 0,
    });
    for (const [{ where }] of mocks.findMappings.mock.calls) {
      expect(where.externalId.in.length).toBeLessThan(32_000);
    }
  });

  it("has no average when the platform knows no such device", async () => {
    forDeviceType.mockResolvedValue([]);

    const { sources } = await getDeviceTypeUtilization(DEVICE_TYPE, {});

    expect(sources[0]).toMatchObject({
      averageUtilizationPercent: null,
      deviceCount: 0,
    });
  });
});
