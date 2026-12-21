// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { db, lockEntity } = vi.hoisted(() => ({
  db: {
    asset: { findMany: vi.fn() },
    externalAssetMapping: { findFirst: vi.fn() },
  },
  lockEntity: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ default: db }));
vi.mock("@/features/integrations/core/sync/created-assets", () => ({
  createdAssetExternalIds: vi.fn(),
}));
vi.mock("@/features/integrations/core/sync/upsert", () => ({
  processIntegrationSync: vi.fn(),
}));
vi.mock("@/lib/provenance/write", () => ({ lockEntity }));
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
import type { ProvenanceTransaction } from "@/lib/provenance/types";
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
const serialLookup = {
  serialNumber: "SN-0001",
  manufacturerId: "m-1",
  ...unmapped,
};

interface StoredAsset {
  id: string;
  macAddress?: string | null;
}

/** What VIPER already has: assets with a MAC address, and serial number matches. */
const storedAssets = (found: {
  byMac?: StoredAsset[];
  bySerial?: StoredAsset[];
}) =>
  db.asset.findMany.mockImplementation(async ({ where }) =>
    where.serialNumber ? (found.bySerial ?? []) : (found.byMac ?? []),
  );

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

/** The `where` of each serial number lookup, in order. */
const serialLookups = () =>
  db.asset.findMany.mock.calls
    .map(([{ where }]) => where)
    .filter((where) => where.serialNumber);

beforeEach(() => {
  vi.clearAllMocks();
  storedAssets({});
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
        location: undefined,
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
    expect(serialLookups()).toEqual([]);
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
  });

  it.each([
    ["another source created, already mapped", true, false],
    ["another source created, matched for the first time", false, false],
    ["ORDR created", true, true],
  ])(
    "keeps the building, floor and room of an asset that %s",
    async (_name, isMapped, isCreatedByOrdr) => {
      if (isCreatedByOrdr) {
        vi.mocked(createdAssetExternalIds).mockResolvedValue(new Set([MAC]));
      }
      if (isMapped) {
        db.externalAssetMapping.findFirst.mockResolvedValue({
          itemId: "asset-1",
        });
      } else {
        storedAssets({ byMac: [{ id: "asset-1", macAddress: MAC }] });
      }
      const { items, transform } = await sync({
        ...DEVICE,
        deviceLocation: "Main Campus",
      });
      const { update } = await transform(items[0]);
      expect(update.fields.location).toEqual({ facility: "Main Campus" });

      // The write runs `applyAs` later, so it reads what is stored by then.
      const findUniqueOrThrow = vi.fn(async () => ({
        location: { facility: "Old", building: "A", floor: "2", room: "210" },
      }));
      const tx = { asset: { findUniqueOrThrow } };
      if (typeof update.applyAs !== "function") {
        throw new Error("applyAs must read in the transaction");
      }
      await expect(
        update.applyAs(tx as unknown as ProvenanceTransaction),
      ).resolves.toEqual({
        location: {
          facility: "Main Campus",
          building: "A",
          floor: "2",
          room: "210",
        },
      });
      expect(lockEntity).toHaveBeenCalledWith(tx, "ASSET", "asset-1");
      expect(lockEntity.mock.invocationCallOrder[0]).toBeLessThan(
        findUniqueOrThrow.mock.invocationCallOrder[0],
      );
    },
  );

  it("says nothing about the location when ORDR does not know it", async () => {
    vi.mocked(createdAssetExternalIds).mockResolvedValue(new Set([MAC]));
    db.externalAssetMapping.findFirst.mockResolvedValue({ itemId: "asset-1" });
    const { items, transform } = await sync({
      ...DEVICE,
      deviceLocation: "NA",
    });

    const { update } = await transform(items[0]);
    expect(update.fields.location).toBeUndefined();
    expect(update.applyAs).toBeUndefined();
  });

  it.each([
    "02:00:00:AA:BB:01",
    "02:00:00:aA:Bb:01",
    "02-00-00-aa-bb-01",
    "0200.00Aa.bb01",
  ])(
    "matches an asset with the MAC address stored as %s",
    async (macAddress) => {
      storedAssets({
        byMac: [{ id: "asset-mac", macAddress }],
        bySerial: [{ id: "asset-serial" }],
      });
      const { items, transform } = await sync(DEVICE);

      expect((await transform(items[0])).uniqueFieldConditions).toEqual([
        { id: "asset-mac" },
      ]);
      expect(serialLookups()).toEqual([]);
    },
  );

  it("matches by serial number with its manufacturer when no MAC address matches", async () => {
    storedAssets({ bySerial: [{ id: "asset-serial", macAddress: null }] });
    const { items, transform } = await sync(DEVICE);

    expect((await transform(items[0])).uniqueFieldConditions).toEqual([
      { id: "asset-serial" },
    ]);
    expect(serialLookups()).toEqual([serialLookup]);
  });

  it("does not match by a serial number that two assets have", async () => {
    storedAssets({ bySerial: [{ id: "asset-1" }, { id: "asset-2" }] });
    const { items, transform } = await sync(DEVICE);

    expect((await transform(items[0])).uniqueFieldConditions).toEqual([]);
  });

  it.each([
    ["is another device of the pull", "02-00-00-aa-bb-02", []],
    ["is not in the pull", "02:00:00:AA:BB:99", [{ id: "asset-serial" }]],
  ])(
    "with a serial number match whose MAC address %s, links only a free asset",
    async (_name, macAddress, expected) => {
      storedAssets({ bySerial: [{ id: "asset-serial", macAddress }] });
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
    expect(serialLookups()).toEqual([]);
  });

  it("keeps one item for a device that arrives twice", async () => {
    const { items } = await sync(DEVICE, {
      ...DEVICE,
      MacAddress: "02-00-00-aa-bb-01",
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
