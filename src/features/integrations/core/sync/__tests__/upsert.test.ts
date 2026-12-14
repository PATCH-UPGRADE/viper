// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma, mockCreateArtifactWrappers, provenance } = vi.hoisted(
  () => ({
    mockPrisma: {
      $transaction: vi.fn(),
      integrationResourceSync: { upsert: vi.fn() },
      integration: {
        findUniqueOrThrow: vi.fn(async () => ({ name: "Fleet" })),
      },
      asset: { findFirst: vi.fn() },
      externalAssetMapping: {
        findFirst: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
      },
    },
    mockCreateArtifactWrappers: vi.fn(),
    provenance: { applyObservation: vi.fn(), createWithObservation: vi.fn() },
  }),
);

vi.mock("@/lib/db", () => ({ default: mockPrisma }));
vi.mock("@/lib/provenance/write", () => provenance);
vi.mock("@/lib/router-utils", () => ({
  createArtifactWrappers: mockCreateArtifactWrappers,
}));

import { ResourceType } from "@/generated/prisma";
import { type ArtifactsContent, processIntegrationSync } from "../upsert";

/**
 * If we get a Prisma error on an integration, errors are
 * collected, the batch continues, and the response reports real partial counts.
 */

type Item = {
  externalId: string;
  hostname?: string;
  upstreamApi?: string | null;
  webUrl?: string | null;
};

// The real delegates are Prisma models; these stand in for whichever pair the
// caller wired up (asset/externalAssetMapping, workOrderTicket/..., etc).
// biome-ignore lint/suspicious/noExplicitAny: mirrors the helper's own delegate typing
type Delegate = ReturnType<typeof vi.fn<(args: any) => Promise<any>>>;

const delegate = (
  // biome-ignore lint/suspicious/noExplicitAny: a stubbed prisma row
  impl: (args: any) => Promise<any>,
): Delegate => vi.fn(impl);

const makeConfig = (overrides: Record<string, unknown> = {}) => ({
  model: {
    findFirst: delegate(async () => null),
    create: delegate(async () => ({ id: `item-${crypto.randomUUID()}` })),
    update: delegate(async () => ({ id: "item-1" })),
  },
  mappingModel: {
    findFirst: delegate(async () => null),
    create: delegate(async () => ({ id: "map-1", itemId: "item-1" })),
    update: delegate(async () => ({ id: "map-1", itemId: "item-1" })),
  },
  transformInputItem: vi.fn(
    async (
      item: Item,
    ): Promise<{
      createData: Record<string, unknown>;
      updateData: Record<string, unknown>;
      uniqueFieldConditions: Array<Record<string, unknown>>;
      artifactsData: ArtifactsContent | undefined;
    }> => ({
      createData: { hostname: item.hostname },
      updateData: { hostname: item.hostname },
      uniqueFieldConditions: [],
      artifactsData: undefined,
    }),
  ),
  ...overrides,
});

const RUN = {
  integrationId: "integration-1",
  observedAt: new Date("2026-11-01T00:00:00Z"),
};

// biome-ignore lint/suspicious/noExplicitAny: the helper is generic over prisma delegates
const run = (config: any, items: Item[]) =>
  processIntegrationSync(config, { items }, RUN, ResourceType.Asset);

const items = (n: number): Item[] =>
  Array.from({ length: n }, (_, i) => ({
    externalId: `v${i + 1}`,
    hostname: `host-${i + 1}`,
  }));

beforeEach(() => {
  vi.clearAllMocks();
  // Default: transactions and the status upsert just succeed.
  mockPrisma.$transaction.mockImplementation(
    // biome-ignore lint/suspicious/noExplicitAny: mirrors prisma's dual signature
    async (arg: any) =>
      typeof arg === "function" ? arg(mockPrisma) : Promise.all(arg),
  );
});

describe("processIntegrationSync — the three branches", () => {
  it("updates the item when a mapping already exists", async () => {
    const config = makeConfig();
    config.mappingModel.findFirst.mockResolvedValue({
      id: "map-1",
      itemId: "item-9",
    });

    const response = await run(config, items(1));

    expect(response.updatedItemsCount).toBe(1);
    expect(response.createdItemsCount).toBe(0);
    expect(config.model.create).not.toHaveBeenCalled();
    expect(config.model.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "item-9" } }),
    );
  });

  it("creates the item and its mapping when neither exists", async () => {
    const config = makeConfig();

    const response = await run(config, items(1));

    expect(response.createdItemsCount).toBe(1);
    expect(config.model.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        externalMappings: {
          create: expect.objectContaining({
            integrationId: "integration-1",
            externalId: "v1",
          }),
        },
      }),
    });
  });

  it("creates only the mapping when the item already exists", async () => {
    const config = makeConfig();
    config.transformInputItem.mockResolvedValue({
      createData: {},
      updateData: { hostname: "host-1" },
      uniqueFieldConditions: [{ hostname: "host-1" }],
      artifactsData: undefined,
    });
    config.model.findFirst.mockResolvedValue({ id: "item-existing" });

    const response = await run(config, items(1));

    expect(response.updatedItemsCount).toBe(1);
    expect(config.model.create).not.toHaveBeenCalled();
    expect(config.mappingModel.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        itemId: "item-existing",
        externalId: "v1",
      }),
    });
  });
});

describe("processIntegrationSync — tracked models", () => {
  const update = { fields: { hostname: "h" }, apply: ["hostname"] };
  const config = {
    entityType: "ASSET",
    transformInputItem: async () => ({
      create: { fields: { hostname: "h" }, only: { id: "asset-1" } },
      update,
      uniqueFieldConditions: [{ hostname: "h" }],
    }),
  };
  const origin = {
    source: "INTEGRATION",
    integrationId: "integration-1",
    integrationName: "Fleet",
    observedAt: RUN.observedAt,
  };
  const mapping = { integrationId: "integration-1", externalId: "v1" };

  beforeEach(() => {
    mockPrisma.externalAssetMapping.findFirst.mockResolvedValue(null);
    mockPrisma.asset.findFirst.mockResolvedValue(null);
    provenance.createWithObservation.mockResolvedValue({ id: "item-1" });
  });

  it("creates with a CREATE observation", async () => {
    const response = await run(config, items(1));

    expect(response.createdItemsCount).toBe(1);
    expect(provenance.createWithObservation).toHaveBeenCalledWith(
      mockPrisma,
      { entityType: "ASSET", fields: { hostname: "h" }, origin },
      expect.any(Function),
    );
  });

  it("uses the run's integration name, if it has one", async () => {
    await processIntegrationSync(
      config as never,
      { items: items(1) },
      { ...RUN, integrationName: "Spreadsheet Upload" },
      ResourceType.Asset,
    );

    expect(provenance.createWithObservation).toHaveBeenCalledWith(
      mockPrisma,
      expect.objectContaining({
        origin: { ...origin, integrationName: "Spreadsheet Upload" },
      }),
      expect.any(Function),
    );
  });

  it("updates a mapped item with a SNAPSHOT, and syncs its mapping", async () => {
    mockPrisma.externalAssetMapping.findFirst.mockResolvedValue({
      id: "map-1",
      itemId: "item-9",
    });

    await run(config, items(1));

    expect(provenance.applyObservation).toHaveBeenCalledWith(mockPrisma, {
      entityType: "ASSET",
      entityId: "item-9",
      kind: "SNAPSHOT",
      origin,
      ...update,
    });
    expect(mockPrisma.externalAssetMapping.update).toHaveBeenCalledWith({
      where: { id: "map-1" },
      data: expect.objectContaining({ lastSynced: RUN.observedAt }),
    });
  });

  it("runs a function `applyAs` in the transaction of the write", async () => {
    mockPrisma.externalAssetMapping.findFirst.mockResolvedValue({
      id: "map-1",
      itemId: "item-9",
    });
    const applyAs = vi.fn(async () => ({ hostname: "kept" }));

    await run(
      {
        ...config,
        transformInputItem: async () => ({
          ...(await config.transformInputItem()),
          update: { ...update, applyAs },
        }),
      },
      items(1),
    );

    expect(applyAs).toHaveBeenCalledWith(mockPrisma);
    expect(provenance.applyObservation).toHaveBeenCalledWith(
      mockPrisma,
      expect.objectContaining({ applyAs: { hostname: "kept" } }),
    );
  });

  it.each([
    { name: "updates", mapped: true, write: "update" },
    { name: "maps", mapped: false, write: "create" },
  ] as const)(
    "locks the item before it $name it, as a delete does",
    async ({ mapped, write }) => {
      mockPrisma.externalAssetMapping.findFirst.mockResolvedValue(
        mapped ? { id: "map-1", itemId: "item-9" } : null,
      );
      mockPrisma.asset.findFirst.mockResolvedValue({ id: "item-9" });

      await run(config, items(1));

      expect(provenance.applyObservation).toHaveBeenCalledBefore(
        mockPrisma.externalAssetMapping[write],
      );
    },
  );

  it("says why an item that may not be created failed", async () => {
    const response = await run(
      {
        ...config,
        transformInputItem: async () => ({
          create: null,
          update,
          uniqueFieldConditions: [],
        }),
      },
      items(1),
    );

    expect(response.message).toBe("1 of 1 items failed: Asset not found");
    expect(provenance.createWithObservation).not.toHaveBeenCalled();
  });

  it("maps an item that the same properties identify", async () => {
    mockPrisma.asset.findFirst.mockResolvedValue({ id: "item-9" });

    const response = await run(config, items(1));

    expect(response.updatedItemsCount).toBe(1);
    expect(mockPrisma.externalAssetMapping.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ ...mapping, itemId: "item-9" }),
    });
    expect(provenance.applyObservation).toHaveBeenCalledWith(
      mockPrisma,
      expect.objectContaining({ kind: "SNAPSHOT", entityId: "item-9" }),
    );
  });
});

describe("processIntegrationSync — partial failures", () => {
  it("keeps going after a failing item and reports real counts", async () => {
    const config = makeConfig();
    config.model.create.mockImplementation(async ({ data }) => {
      if (data.hostname === "host-2") throw new Error("boom");
      return { id: `item-${data.hostname}` };
    });

    const response = await run(config, items(5));

    expect(response.createdItemsCount).toBe(4);
    expect(response.shouldRetry).toBe(true);
    expect(config.model.create).toHaveBeenCalledTimes(5);
  });

  it("names the scale of the failure in `message`", async () => {
    const config = makeConfig();
    config.model.create.mockImplementation(async ({ data }) => {
      if (data.hostname === "host-2") throw new Error("boom");
      return { id: "x" };
    });

    const response = await run(config, items(5));

    expect(response.message).toBe("1 of 5 items failed: Internal Server Error");
  });

  it("reports plain success when nothing failed", async () => {
    const response = await run(makeConfig(), items(3));

    expect(response.message).toBe("success");
    expect(response.shouldRetry).toBe(false);
    expect(response.createdItemsCount).toBe(3);
  });

  it("closes out the sync row even for an empty batch", async () => {
    const response = await run(makeConfig(), []);

    expect(response.message).toBe("success");
    expect(mockPrisma.integrationResourceSync.upsert).toHaveBeenCalledTimes(1);
  });

  it("leaves the sync row alone when the caller records the outcome", async () => {
    const response = await run(
      makeConfig({ shouldRecordSyncOutcome: false }),
      items(1),
    );

    expect(response.createdItemsCount).toBe(1);
    expect(mockPrisma.integrationResourceSync.upsert).not.toHaveBeenCalled();
  });
});

describe("processIntegrationSync — mapping URLs", () => {
  it("writes upstreamApi and webUrl onto the mapping, not the record", async () => {
    const config = makeConfig();

    await run(config, [
      {
        externalId: "v1",
        hostname: "h",
        upstreamApi: "https://api.example.com/1",
        webUrl: "https://example.com/1",
      },
    ]);

    const created = config.model.create.mock.calls[0][0].data;
    expect(created.externalMappings.create).toMatchObject({
      upstreamApi: "https://api.example.com/1",
      webUrl: "https://example.com/1",
    });
    expect(created).not.toHaveProperty("upstreamApi");
  });

  it("writes null, not undefined, when the item omits them", async () => {
    const config = makeConfig();
    config.mappingModel.findFirst.mockResolvedValue({
      id: "map-1",
      itemId: "item-1",
    });

    await run(config, [{ externalId: "v1", hostname: "h" }]);

    // undefined would mean "leave the column alone", so a platform that
    // removed a URL could never clear it.
    expect(config.mappingModel.update.mock.calls[0][0].data).toMatchObject({
      upstreamApi: null,
      webUrl: null,
    });
  });
});

describe("processIntegrationSync — hooks", () => {
  it("fires onItemCreated only for newly created items", async () => {
    const onItemCreated = vi.fn(async () => {});
    const config = makeConfig({ onItemCreated });
    config.mappingModel.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "map-1", itemId: "item-1" });

    await run(config, items(2));

    expect(onItemCreated).toHaveBeenCalledTimes(1);
  });

  it("does not fail the sync when onItemCreated throws", async () => {
    const config = makeConfig({
      onItemCreated: vi.fn().mockRejectedValue(new Error("hook exploded")),
    });

    const response = await run(config, items(1));

    expect(response.shouldRetry).toBe(false);
    expect(response.createdItemsCount).toBe(1);
  });

  it("creates artifact wrappers for the created item", async () => {
    const config = makeConfig();
    config.model.create.mockResolvedValue({ id: "item-42" });
    config.transformInputItem.mockResolvedValue({
      createData: {},
      updateData: {},
      uniqueFieldConditions: [],
      artifactsData: {
        artifacts: [{ artifactType: "Source" }],
        artifactWrapperParentField: "remediationId",
      },
    });

    await run(config, items(1));

    expect(mockCreateArtifactWrappers).toHaveBeenCalledWith(
      expect.anything(),
      [{ artifactType: "Source" }],
      "item-42",
      "remediationId",
      null,
    );
  });
});
