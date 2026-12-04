// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { attachSources, readHistory, readObservations } from "../read";

vi.mock("server-only", () => ({}));
const { db } = vi.hoisted(() => ({
  db: {
    observation: { groupBy: vi.fn() },
    integration: { findMany: vi.fn() },
    user: { findMany: vi.fn() },
  },
}));
vi.mock("@/lib/db", () => ({ default: db }));

const group = (overrides: Record<string, unknown>) => ({
  entityId: "a1",
  kind: "SNAPSHOT",
  source: "INTEGRATION",
  integrationId: null,
  integrationName: null,
  actorUserId: null,
  ...overrides,
});
const fleet = { integrationId: "fleet", integrationName: "Old name" };
const fleetSource = {
  source: "INTEGRATION",
  integrationId: "fleet",
  name: "Fleet",
  platform: "FLEET",
};

beforeEach(() => {
  vi.clearAllMocks();
  db.integration.findMany.mockResolvedValue([
    { id: "fleet", name: "Fleet", platform: "FLEET" },
  ]);
  db.user.findMany.mockResolvedValue([{ id: "u1", name: "Ada" }]);
});

describe("attachSources", () => {
  it("gives each entity its own sources and creator", async () => {
    db.observation.groupBy.mockResolvedValue([
      group({ kind: "PATCH", source: "MANUAL", actorUserId: "u1" }),
      group({ ...fleet, kind: "SNAPSHOT" }),
      group({ ...fleet, kind: "CREATE" }),
      group({
        entityId: "a2",
        kind: "CREATE",
        source: "API_CLIENT",
        actorUserId: "u1",
      }),
    ]);
    const ada = { id: "u1", name: "Ada" };

    expect(
      await attachSources("ASSET", [{ id: "a1" }, { id: "a2" }, { id: "a3" }]),
    ).toEqual([
      {
        id: "a1",
        sources: [{ source: "MANUAL", actor: ada }, fleetSource],
        creator: fleetSource,
      },
      {
        id: "a2",
        sources: [{ source: "API_CLIENT", actor: ada }],
        creator: { source: "API_CLIENT", actor: ada },
      },
      { id: "a3", sources: [], creator: null },
    ]);
    expect(db.observation.groupBy).toHaveBeenCalledTimes(1);
    expect(db.integration.findMany).toHaveBeenCalledTimes(1);
    expect(db.user.findMany).toHaveBeenCalledTimes(1);
  });

  it("lists an integration once, whoever the actor was and whatever its name was", async () => {
    db.observation.groupBy.mockResolvedValue([
      group({ ...fleet, actorUserId: "u1" }),
      group({ ...fleet, integrationName: "Older name" }),
    ]);
    const [asset] = await attachSources("ASSET", [{ id: "a1" }]);
    expect(asset.sources).toEqual([fleetSource]);
  });

  it("keeps the name of a deleted integration, and that a deleted user wrote", async () => {
    db.observation.groupBy.mockResolvedValue([
      group({ integrationName: "Gone" }),
      group({ kind: "CREATE", source: "MANUAL" }),
    ]);
    const [asset] = await attachSources("ASSET", [{ id: "a1" }]);
    expect(asset.sources).toEqual([
      {
        source: "INTEGRATION",
        integrationId: null,
        name: "Gone",
        platform: null,
      },
      { source: "MANUAL", actor: null },
    ]);
    expect(asset.creator).toEqual({ source: "MANUAL", actor: null });
  });

  it("doesn't name an actor for automation and email", async () => {
    db.observation.groupBy.mockResolvedValue([
      group({ kind: "PATCH", source: "AUTOMATION", actorUserId: "u1" }),
      group({ kind: "PATCH", source: "EMAIL", actorUserId: "u1" }),
    ]);
    const [asset] = await attachSources("ASSET", [{ id: "a1" }]);
    expect(asset.sources).toEqual([
      { source: "AUTOMATION" },
      { source: "EMAIL" },
    ]);
  });

  it("runs no query for no items", async () => {
    expect(await attachSources("ASSET", [])).toEqual([]);
    expect(db.observation.groupBy).not.toHaveBeenCalled();
  });
});

describe("readHistory", () => {
  it("groups each observation's changes, in seq order", async () => {
    const at = new Date("2026-12-01T10:00:00Z");
    const ada = { id: "u1", name: "Ada", image: null };
    const create = {
      id: "o1",
      kind: "CREATE",
      source: "MANUAL",
      integrationName: null,
      observedAt: at,
      actor: ada,
    };
    const patch = { ...create, id: "o2", kind: "PATCH" };
    const row = (
      observation: typeof create,
      field: string,
      newValue: unknown,
      oldValue: unknown = null,
    ) => ({
      field,
      oldValue,
      newValue,
      reason: null,
      changedAt: at,
      observation,
    });
    const pump = { id: "a1", label: "pump-1" };
    const findMany = vi
      .fn()
      .mockResolvedValue([
        row(create, "summary", "Patch pumps"),
        row(create, "assigneeId", { id: "u1", label: "Ada" }),
        row(patch, "assets", null, pump),
      ]);

    const history = await readHistory(
      { fieldChange: { findMany } } as never,
      "WORK_ORDER",
      "t1",
    );

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { entityType: "WORK_ORDER", entityId: "t1" },
        orderBy: { seq: "asc" },
      }),
    );
    const change = (
      field: string,
      newValue: unknown,
      oldValue: unknown = null,
    ) => ({
      field,
      oldValue,
      newValue,
      changedAt: at,
    });
    expect(history).toEqual([
      {
        ...create,
        reason: null,
        changes: [
          change("summary", "Patch pumps"),
          change("assigneeId", { id: "u1", label: "Ada" }),
        ],
      },
      { ...patch, reason: null, changes: [change("assets", null, pump)] },
    ]);
  });
});

describe("readObservations", () => {
  it("reads every observation in seq order, and a TOMBSTONE's fields as {}", async () => {
    const at = new Date("2026-12-01T10:00:00Z");
    const base = {
      kind: "SNAPSHOT",
      source: "INTEGRATION",
      integrationId: "fleet",
      integrationName: "Fleet",
      observedAt: at,
      actor: null,
      integration: { name: "Fleet", platform: "FLEET" },
    };
    const findMany = vi.fn().mockResolvedValue([
      { ...base, id: "o1", fields: { ip: "10.0.0.1" } },
      { ...base, id: "o2", kind: "TOMBSTONE", fields: null },
    ]);

    const observations = await readObservations(
      { observation: { findMany } } as never,
      "ASSET",
      "a1",
    );

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { entityType: "ASSET", entityId: "a1" },
        orderBy: { seq: "asc" },
      }),
    );
    expect(observations.map(({ id, fields }) => ({ id, fields }))).toEqual([
      { id: "o1", fields: { ip: "10.0.0.1" } },
      { id: "o2", fields: {} },
    ]);
  });
});
