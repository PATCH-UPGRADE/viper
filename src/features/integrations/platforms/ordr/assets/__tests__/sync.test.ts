// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const db = vi.hoisted(() => ({
  asset: { findFirst: vi.fn() },
  externalAssetMapping: { findFirst: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ default: db }));
vi.mock("@/features/integrations/core/sync/created-assets", () => ({
  createdAssetExternalIds: vi.fn(),
}));
vi.mock("@/features/integrations/core/sync/upsert", () => ({
  processIntegrationSync: vi.fn(),
}));
vi.mock("@/lib/router-utils", () => ({ resolveDevice: vi.fn() }));
vi.mock("@/features/assets/server/inventory-events", () => ({
  emitInventoryChanged: vi.fn(),
}));

import { emitInventoryChanged } from "@/features/assets/server/inventory-events";
import { createdAssetExternalIds } from "@/features/integrations/core/sync/created-assets";
import {
  processIntegrationSync,
  type TrackedSyncConfig,
} from "@/features/integrations/core/sync/upsert";
import { resolveDevice } from "@/lib/router-utils";
import type { OrdrAssetItem, OrdrDevice } from "../devices";
import { syncAssets } from "../sync";

const MAC = "02:00:00:AA:BB:01";
const DEVICE: OrdrDevice = {
  MacAddress: MAC,
  IpAddress: "192.0.2.10",
  MfgName: "Acme",
  ModelNameNo: "Analyzer 100",
  SwVersion: "1.2.3",
  SerialNo: "SN-0001",
};

const device = {
  manufacturerId: "m-1",
  productId: "p-1",
  versionId: "v-1",
  versionStatus: "KNOWN" as const,
};
const unmapped = { externalMappings: { none: { integrationId: "int-1" } } };
const macCondition = {
  macAddress: {
    in: [
      "02:00:00:AA:BB:01",
      "02:00:00:aa:bb:01",
      "02-00-00-AA-BB-01",
      "02-00-00-aa-bb-01",
      "0200.00AA.BB01",
      "0200.00aa.bb01",
    ],
  },
  ...unmapped,
};

const sync = async (...devices: OrdrDevice[]) => {
  const outcome = await syncAssets({
    integrationId: "int-1",
    observedAt: new Date("2026-12-16T00:00:00Z"),
    config: {
      instanceUrl: "https://hospital.ordr.example",
      tenantGuid: "TNT-TEST",
    },
    creds: { username: "viper", password: "secret" },
    session: {
      request: async () => new Response(JSON.stringify({ Devices: devices })),
    },
    cursor: null,
    lastSuccessfulSync: null,
    callback: async () => {
      throw new Error("ORDR never uses the callback");
    },
  });
  const [config, input] = vi.mocked(processIntegrationSync).mock.calls[0];
  const { items } = input as unknown as { items: OrdrAssetItem[] };
  const { transformInputItem } = config as unknown as TrackedSyncConfig<
    OrdrAssetItem,
    "ASSET"
  >;
  return { outcome, items, transform: transformInputItem };
};

/** The `where` of each asset lookup, in order. */
const lookups = () => db.asset.findFirst.mock.calls.map(([{ where }]) => where);

beforeEach(() => {
  vi.clearAllMocks();
  db.asset.findFirst.mockReset().mockResolvedValue(null);
  db.externalAssetMapping.findFirst.mockReset().mockResolvedValue(null);
  vi.mocked(createdAssetExternalIds).mockResolvedValue(new Set());
  vi.mocked(resolveDevice).mockResolvedValue(device);
  vi.mocked(processIntegrationSync).mockResolvedValue({
    message: "success",
    createdItemsCount: 1,
    updatedItemsCount: 0,
    shouldRetry: false,
    syncedAt: new Date(0).toISOString(),
  });
});

describe("syncAssets", () => {
  it("creates an asset with the device that ORDR names", async () => {
    const { outcome, items, transform } = await sync(DEVICE);
    const write = await transform(items[0]);

    expect(resolveDevice).toHaveBeenCalledWith({
      manufacturer: "Acme",
      product: "Analyzer 100",
      version: "1.2.3",
    });
    expect(write.create).toEqual({
      fields: {
        ip: "192.0.2.10",
        networkSegment: undefined,
        hostname: null,
        macAddress: MAC,
        serialNumber: "SN-0001",
        location: null,
        ...device,
      },
    });
    expect(outcome).toEqual({ cursor: null });
    expect(emitInventoryChanged).toHaveBeenCalledTimes(1);
  });

  it("stores only the manufacturer when ORDR knows no model", async () => {
    const { items, transform } = await sync({ ...DEVICE, ModelNameNo: "" });
    await transform(items[0]);

    expect(resolveDevice).toHaveBeenCalledWith(
      expect.objectContaining({ manufacturer: "Acme", product: null }),
    );
  });

  it("stores no device when ORDR knows no manufacturer", async () => {
    const { items, transform } = await sync({ ...DEVICE, MfgName: "Unknown" });
    const write = await transform(items[0]);

    expect(resolveDevice).not.toHaveBeenCalled();
    expect(write.create?.fields).toMatchObject({
      manufacturerId: null,
      productId: null,
      versionId: null,
      versionStatus: "UNKNOWN",
    });
    expect(lookups()).toEqual([macCondition]);
  });

  it("applies only the known fields, and never the device, to an asset of another source", async () => {
    const { items, transform } = await sync(DEVICE);
    const write = await transform(items[0]);

    expect(write.update.apply).toEqual(["ip", "macAddress", "serialNumber"]);
  });

  it("states the network segment in an update only when ORDR knows it", async () => {
    const { items, transform } = await sync(DEVICE, {
      ...DEVICE,
      MacAddress: "02:00:00:AA:BB:02",
      Subnet: "192.0.2.0/24",
    });

    expect(
      (await transform(items[0])).update.fields.networkSegment,
    ).toBeUndefined();
    expect((await transform(items[1])).update.fields).toMatchObject({
      networkSegment: "192.0.2.0/24",
    });
  });

  it("applies every field to an asset that it created", async () => {
    vi.mocked(createdAssetExternalIds).mockResolvedValue(new Set([MAC]));
    const { items, transform } = await sync(DEVICE);

    const { update } = await transform(items[0]);
    expect(update.apply).toBeUndefined();
    expect(update.applyAs).toBeUndefined();
    expect(db.asset.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ["already mapped", true],
    ["matched for the first time", false],
  ])(
    "keeps the building, floor and room of another source's asset that is %s",
    async (_name, isMapped) => {
      const asset = {
        id: "asset-1",
        location: { facility: "Old", building: "A", floor: "2", room: "210" },
      };
      if (isMapped) {
        db.externalAssetMapping.findFirst.mockResolvedValue({ item: asset });
      } else {
        db.asset.findFirst.mockResolvedValue(asset);
      }
      const { items, transform } = await sync({
        ...DEVICE,
        deviceLocation: "Main Campus",
      });
      const { update } = await transform(items[0]);

      expect(update.fields.location).toEqual({ facility: "Main Campus" });
      expect(update.applyAs).toEqual({
        location: {
          facility: "Main Campus",
          building: "A",
          floor: "2",
          room: "210",
        },
      });
    },
  );

  it("matches by MAC address, then by serial number with its manufacturer", async () => {
    db.asset.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "asset-serial", location: null });
    const { items, transform } = await sync(DEVICE);

    expect((await transform(items[0])).uniqueFieldConditions).toEqual([
      { id: "asset-serial" },
    ]);
    expect(lookups()).toEqual([
      macCondition,
      { serialNumber: "SN-0001", manufacturerId: "m-1", ...unmapped },
    ]);
  });

  it("prefers the MAC address match over a serial number match", async () => {
    db.asset.findFirst.mockResolvedValueOnce({
      id: "asset-mac",
      location: null,
    });
    const { items, transform } = await sync(DEVICE);

    expect((await transform(items[0])).uniqueFieldConditions).toEqual([
      { id: "asset-mac" },
    ]);
    expect(lookups()).toEqual([macCondition]);
  });

  it.each([
    ["is another device of the pull", "02-00-00-aa-bb-02", []],
    ["is not in the pull", "02:00:00:AA:BB:99", [{ id: "asset-serial" }]],
  ])(
    "with a serial number match whose MAC address %s, links only a free asset",
    async (_name, macAddress, expected) => {
      db.asset.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
        id: "asset-serial",
        location: null,
        macAddress,
      });
      const { items, transform } = await sync(DEVICE, {
        MacAddress: "02:00:00:AA:BB:02",
      });

      expect((await transform(items[0])).uniqueFieldConditions).toEqual(
        expected,
      );
    },
  );

  it("does not match by a serial number that two devices share", async () => {
    const { items, transform } = await sync(DEVICE, {
      ...DEVICE,
      MacAddress: "02:00:00:AA:BB:02",
    });

    await transform(items[0]);
    expect(lookups()).toEqual([macCondition]);
  });

  it("keeps one item for a device that arrives twice", async () => {
    const { items } = await sync(DEVICE, {
      ...DEVICE,
      MacAddress: MAC.toLowerCase(),
      IpAddress: "192.0.2.11",
    });

    expect(items).toHaveLength(1);
    expect(items[0].ip).toBe("192.0.2.11");
  });

  it("throws when an item failed, so that the attempt records an error", async () => {
    vi.mocked(processIntegrationSync).mockResolvedValue({
      message: "1 item failed",
      createdItemsCount: 0,
      updatedItemsCount: 0,
      shouldRetry: true,
      syncedAt: new Date(0).toISOString(),
    });

    await expect(sync(DEVICE)).rejects.toThrow("1 item failed");
  });
});
