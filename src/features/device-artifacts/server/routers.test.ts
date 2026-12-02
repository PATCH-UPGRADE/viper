// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma, mockGetSession, mockGenerateUploadUrl, mockExtract } =
  vi.hoisted(() => {
    const prisma = {
      asset: { findUnique: vi.fn(), count: vi.fn() },
      deviceGroupMatching: {
        findMany: vi.fn(),
        findFirst: vi.fn(),
        create: vi.fn(),
      },
      deviceArtifact: {
        count: vi.fn(),
        findMany: vi.fn(),
        create: vi.fn(),
      },
      artifactWrapper: { create: vi.fn(), update: vi.fn() },
      artifact: { create: vi.fn() },
      $transaction: vi.fn(
        // biome-ignore lint/suspicious/noExplicitAny: callback shape varies
        async (cb: (tx: any) => Promise<unknown>) => cb(prisma),
      ),
    };
    return {
      mockPrisma: prisma,
      mockGetSession: vi.fn(),
      mockGenerateUploadUrl: vi.fn(),
      mockExtract: vi.fn(),
    };
  });

vi.mock("@/lib/db", () => ({ default: mockPrisma }));
vi.mock("@/lib/auth-utils", () => ({
  getSession: mockGetSession,
  verifyApiKey: vi.fn(),
}));
vi.mock("@/lib/s3", () => ({
  generateUploadUrl: mockGenerateUploadUrl,
  buildDownloadUrl: (key: string) => `https://bucket.test/${key}`,
  processArtifactHosting: vi.fn(),
}));
vi.mock("./request-note-extraction", () => ({
  requestArtifactNoteExtraction: mockExtract,
  requestArtifactNoteExtractions: mockExtract,
}));
vi.mock("@/features/integrations/core/sync/upsert", () => ({
  processIntegrationSync: vi.fn(),
}));

import { createCallerFactory } from "@/trpc/init";
import { deviceArtifactsRouter } from "./routers";

const createCaller = createCallerFactory(deviceArtifactsRouter);
const USER_ID = "user-1";

const setup = () => {
  mockGetSession.mockResolvedValue({
    user: { id: USER_ID, name: "Test User", email: "test@example.com" },
    session: { id: "s1", userId: USER_ID },
  });
  // biome-ignore lint/suspicious/noExplicitAny: test stub for tRPC ctx
  return createCaller({ req: {} as any });
};

const asset = {
  id: "a1",
  manufacturerId: "m1",
  productId: "p1",
  versionId: "v1",
  version: { canonicalName: "va40" },
};

const ref = (name: string) => ({
  canonicalName: name.toLowerCase(),
  canonicalDisplayName: name,
});

const record = {
  id: "da1",
  role: "Documentation",
  description: "manual.pdf",
  createdAt: new Date(),
  updatedAt: new Date(),
  user: { id: USER_ID, name: "Test User", email: null, image: null },
  externalMappings: [],
  deviceGroupMatchings: [
    {
      id: "dgm1",
      manufacturer: ref("Siemens"),
      product: ref("SOMATOM"),
      version: ref("VA40"),
      versionRange: null,
      versionStatus: "KNOWN",
    },
  ],
  artifacts: [
    {
      id: "w1",
      allVersionsUrl: "http://x/versions/w1",
      latestArtifact: {
        id: "art1",
        name: "manual.pdf",
        artifactType: "Documentation",
        downloadUrl: "https://bucket.test/artifacts/x-manual.pdf",
        hash: null,
        size: 10,
        versionNumber: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
        url: "http://x/artifacts/art1",
        prevVersionId: null,
      },
      _count: { artifacts: 1 },
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("deviceArtifactsRouter.getManyByAsset", () => {
  it("pages the records whose matchings apply to the asset, by the loose rule", async () => {
    const caller = setup();
    mockPrisma.asset.findUnique.mockResolvedValue(asset);
    mockPrisma.deviceGroupMatching.findMany.mockResolvedValue([
      // Applies: exact version.
      {
        id: "exact",
        manufacturerId: "m1",
        productId: "p1",
        versionId: "v1",
        versionRange: null,
        version: null,
      },
      // Applies: product-wide.
      {
        id: "product",
        manufacturerId: "m1",
        productId: "p1",
        versionId: null,
        versionRange: null,
        version: null,
      },
      // Does not apply: another version.
      {
        id: "other",
        manufacturerId: "m1",
        productId: "p1",
        versionId: "v2",
        versionRange: null,
        version: null,
      },
    ]);
    mockPrisma.deviceArtifact.count.mockResolvedValue(1);
    mockPrisma.deviceArtifact.findMany.mockResolvedValue([record]);

    const result = await caller.getManyByAsset({ assetId: "a1", pageSize: 10 });

    expect(result.totalCount).toBe(1);
    expect(result.items[0].artifacts[0].versionsCount).toBe(1);
    expect(mockPrisma.deviceArtifact.findMany.mock.calls[0][0].where).toEqual({
      deviceGroupMatchings: { some: { id: { in: ["exact", "product"] } } },
    });
  });

  it("throws NOT_FOUND for an unknown asset", async () => {
    const caller = setup();
    mockPrisma.asset.findUnique.mockResolvedValue(null);

    await expect(caller.getManyByAsset({ assetId: "nope" })).rejects.toThrow(
      /not found/i,
    );
  });
});

describe("deviceArtifactsRouter.uploadScopes", () => {
  it("offers the version and the product of a versioned asset, with loose asset counts", async () => {
    const caller = setup();
    mockPrisma.asset.findUnique.mockResolvedValue(asset);
    mockPrisma.asset.count.mockResolvedValueOnce(1).mockResolvedValueOnce(4);

    const scopes = await caller.uploadScopes({ assetId: "a1" });

    expect(scopes).toEqual([
      { scope: "version", assetCount: 1 },
      { scope: "product", assetCount: 4 },
    ]);
    // The version scope also counts the product's unknown-version assets,
    // because getManyByAsset lists the files for them too.
    expect(mockPrisma.asset.count.mock.calls[0][0].where).toEqual({
      OR: [
        { manufacturerId: "m1", productId: "p1", versionId: "v1" },
        { manufacturerId: "m1", productId: "p1", versionId: null },
      ],
    });
    expect(mockPrisma.asset.count.mock.calls[1][0].where).toEqual({
      OR: [{ manufacturerId: "m1", productId: "p1" }],
    });
  });

  it("offers only the manufacturer when the asset has no product", async () => {
    const caller = setup();
    mockPrisma.asset.findUnique.mockResolvedValue({
      ...asset,
      productId: null,
      versionId: null,
    });
    mockPrisma.asset.count.mockResolvedValue(9);

    expect(await caller.uploadScopes({ assetId: "a1" })).toEqual([
      { scope: "manufacturer", assetCount: 9 },
    ]);
    expect(mockPrisma.asset.count.mock.calls[0][0].where).toEqual({
      OR: [{ manufacturerId: "m1" }],
    });
  });
});

describe("deviceArtifactsRouter.createForAsset", () => {
  const files = [
    { name: "manual.pdf", size: 10 },
    { name: "notes.pdf", size: 20 },
  ];

  beforeEach(() => {
    mockPrisma.asset.findUnique.mockResolvedValue(asset);
    mockPrisma.deviceGroupMatching.findFirst.mockResolvedValue(null);
    mockPrisma.deviceGroupMatching.create.mockResolvedValue({ id: "dgm-new" });
    let n = 0;
    mockPrisma.deviceArtifact.create.mockImplementation(async () => ({
      id: `da${++n}`,
    }));
    mockPrisma.artifactWrapper.create.mockResolvedValue({ id: "w" });
    mockPrisma.artifact.create.mockResolvedValue({ id: "art" });
    mockGenerateUploadUrl.mockImplementation(async (name: string) => ({
      uploadUrl: `https://put/${name}`,
      s3Key: `artifacts/uuid-${name}`,
    }));
  });

  it("creates one record per file on the scope's matching and returns the upload URLs", async () => {
    const caller = setup();

    const result = await caller.createForAsset({
      assetId: "a1",
      scope: "product",
      files,
    });

    expect(result.uploads).toEqual([
      {
        deviceArtifactId: "da1",
        name: "manual.pdf",
        uploadUrl: "https://put/manual.pdf",
      },
      {
        deviceArtifactId: "da2",
        name: "notes.pdf",
        uploadUrl: "https://put/notes.pdf",
      },
    ]);
    // The product scope is the product-wide KNOWN matching, no version.
    expect(mockPrisma.deviceGroupMatching.create.mock.calls[0][0].data).toEqual(
      {
        manufacturerId: "m1",
        productId: "p1",
        versionId: null,
        versionRange: null,
        versionStatus: "KNOWN",
      },
    );
    expect(mockPrisma.deviceArtifact.create.mock.calls[0][0].data).toEqual({
      role: "Documentation",
      description: "manual.pdf",
      deviceGroupMatchings: { connect: [{ id: "dgm-new" }] },
      userId: USER_ID,
    });
    // No hash: the browser has no MD5 without a new dependency. The PUT is
    // signed for the size.
    expect(mockGenerateUploadUrl).toHaveBeenCalledWith("manual.pdf", 10);
    expect(mockPrisma.artifact.create.mock.calls[0][0].data).toMatchObject({
      name: "manual.pdf",
      artifactType: "Documentation",
      downloadUrl: "https://bucket.test/artifacts/uuid-manual.pdf",
      size: 10,
      hash: null,
    });
    expect(mockExtract).toHaveBeenCalledWith(["da1", "da2"]);
  });

  it("reuses an existing matching for the version scope", async () => {
    const caller = setup();
    mockPrisma.deviceGroupMatching.findFirst.mockResolvedValue({
      id: "dgm-old",
    });

    await caller.createForAsset({
      assetId: "a1",
      scope: "version",
      files: [files[0]],
    });

    expect(
      mockPrisma.deviceGroupMatching.findFirst.mock.calls[0][0].where,
    ).toEqual({
      manufacturerId: "m1",
      productId: "p1",
      versionId: "v1",
      versionRange: null,
      versionStatus: "KNOWN",
    });
    expect(mockPrisma.deviceGroupMatching.create).not.toHaveBeenCalled();
    expect(
      mockPrisma.deviceArtifact.create.mock.calls[0][0].data
        .deviceGroupMatchings,
    ).toEqual({
      connect: [{ id: "dgm-old" }],
    });
  });

  it("rejects a scope the asset does not offer", async () => {
    const caller = setup();
    mockPrisma.asset.findUnique.mockResolvedValue({
      ...asset,
      versionId: null,
    });

    await expect(
      caller.createForAsset({ assetId: "a1", scope: "version", files }),
    ).rejects.toThrow(/no version/);
    expect(mockPrisma.deviceArtifact.create).not.toHaveBeenCalled();
    expect(mockGenerateUploadUrl).not.toHaveBeenCalled();
  });
});
