// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const db = vi.hoisted(() => ({
  externalAssetMapping: { findMany: vi.fn() },
  observation: { findMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ default: db }));

import { createdAssetExternalIds } from "../created-assets";

const mappings = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    externalId: `external-${i}`,
    itemId: `asset-${i}`,
  }));

beforeEach(() => {
  db.externalAssetMapping.findMany.mockReset();
  db.observation.findMany.mockReset().mockResolvedValue([]);
});

describe("createdAssetExternalIds", () => {
  it("returns only the assets that the integration created", async () => {
    db.externalAssetMapping.findMany.mockResolvedValue(mappings(2));
    db.observation.findMany.mockResolvedValue([{ entityId: "asset-1" }]);

    await expect(createdAssetExternalIds("int-1")).resolves.toEqual(
      new Set(["external-1"]),
    );
  });

  it("keeps each query under the bind variable limit of PostgreSQL", async () => {
    db.externalAssetMapping.findMany.mockResolvedValue(mappings(40_000));
    db.observation.findMany.mockImplementation(async ({ where }) =>
      where.entityId.in.map((entityId: string) => ({ entityId })),
    );

    const created = await createdAssetExternalIds("int-1");

    expect(created.size).toBe(40_000);
    for (const [{ where }] of db.observation.findMany.mock.calls) {
      expect(where.entityId.in.length).toBeLessThan(32_000);
    }
  });
});
