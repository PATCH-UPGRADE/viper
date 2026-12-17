// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma, mockProcessIntegrationSync, mockDelete, mockLock } =
  vi.hoisted(() => ({
    mockPrisma: {
      $transaction: vi.fn(),
      assetTicket: { count: vi.fn() },
      externalWorkOrderMapping: { findMany: vi.fn() },
      workOrderTicket: {
        findFirst: vi.fn(),
        findUnique: vi.fn(),
        findMany: vi.fn(),
        delete: vi.fn(),
      },
    },
    mockProcessIntegrationSync: vi.fn(),
    mockDelete: vi.fn(),
    mockLock: vi.fn(),
  }));

vi.mock("@/lib/db", () => ({ default: mockPrisma }));
vi.mock("@/lib/provenance/write", () => ({
  deleteWithObservation: mockDelete,
  lockEntity: mockLock,
}));
vi.mock("../upsert", () => ({
  processIntegrationSync: mockProcessIntegrationSync,
  integrationOrigin: async (run: object) => ({ source: "INTEGRATION", ...run }),
}));

import { TRPCError } from "@trpc/server";
import { ResourceType, TicketCategory, TicketStatus } from "@/generated/prisma";
import type { PulledWorkOrder } from "../../types";
import {
  deletePulledWorkOrders,
  ingestPulledWorkOrders,
  listMappedWorkOrders,
} from "../work-order-sources";

const run = {
  integrationId: "int-1",
  observedAt: new Date("2026-11-01T00:00:00Z"),
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.externalWorkOrderMapping.findMany.mockResolvedValue([
    { externalId: "sys-1", itemId: "ticket-1" },
  ]);
  mockPrisma.workOrderTicket.findFirst.mockResolvedValue(null);
});

describe("ingestPulledWorkOrders", () => {
  const pulled: PulledWorkOrder = {
    externalId: "sys-1",
    raw: { number: "CHG0000001", state: "-5" },
    summary: "CHG0000001: Rollback Oracle Version",
    body: "**CHG0000001**: Rollback Oracle Version",
    status: TicketStatus.TO_DO,
    scheduledAt: "2026-04-16T23:00:00Z",
    scheduledEndTime: null,
  };
  const options = { ...run, sourceLabel: "ServiceNow" };

  it("maps each item onto the ticket fields with the source label", async () => {
    await ingestPulledWorkOrders([pulled], options);

    const [config, input, passedRun, resource] =
      mockProcessIntegrationSync.mock.calls[0];
    expect(input).toEqual({ items: [pulled] });
    expect(passedRun).toEqual(run);
    expect(resource).toBe(ResourceType.WorkOrder);

    const fields = {
      summary: pulled.summary,
      body: pulled.body,
      status: TicketStatus.TO_DO,
      scheduledAt: new Date("2026-04-16T23:00:00Z"),
      scheduledEndTime: null,
      sourceLabel: "ServiceNow",
    };
    expect(await config.transformInputItem(pulled)).toEqual({
      create: { fields },
      update: { fields, applyAs: expect.any(Function) },
      raw: pulled.raw,
      uniqueFieldConditions: [],
    });
  });

  it("ingests only the last item of a repeated externalId", async () => {
    const newer = { ...pulled, status: TicketStatus.DONE };

    await ingestPulledWorkOrders([pulled, newer], options);

    expect(mockProcessIntegrationSync.mock.calls[0][1]).toEqual({
      items: [newer],
    });
  });
});

describe("ingestPulledWorkOrders for an asset sub-ticket", () => {
  const scheduledAt = "2026-04-16T23:00:00Z";
  const pulled: PulledWorkOrder = {
    externalId: "sys-1",
    raw: {},
    summary: "Patch the pump",
    body: "",
    status: TicketStatus.TO_DO,
    category: TicketCategory.PATCH,
    scheduledAt,
    scheduledEndTime: null,
  };
  const inherited = {
    category: null,
    priority: null,
    sourceLabel: null,
    scheduledAt: null,
  };
  const parentTicket = {
    category: TicketCategory.PATCH,
    priority: "High",
    sourceLabel: null,
    scheduledAt: new Date(scheduledAt),
  };

  /** The `applyAs` of the item, as the store runs it in its transaction. */
  const applyAsFor = async (
    ticket: object | null,
    item: PulledWorkOrder = pulled,
  ) => {
    mockPrisma.workOrderTicket.findFirst.mockResolvedValue(
      ticket && { id: "sub-1", ticket: { parentTicketId: "ticket-1" } },
    );
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(ticket);
    await ingestPulledWorkOrders([item], { ...run, sourceLabel: "Fleet" });
    const [config] = mockProcessIntegrationSync.mock.calls[0];
    const write = await config.transformInputItem(item);
    return write.update.applyAs(mockPrisma);
  };

  it("keeps a null field null when the pulled value equals the parent's", async () => {
    const applyAs = await applyAsFor({
      ...inherited,
      ticket: { parentTicket },
    });

    expect(applyAs).toEqual({ category: null, scheduledAt: null });
    expect(mockPrisma.workOrderTicket.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          externalMapping: { integrationId: "int-1", externalId: "sys-1" },
          ticket: { isNot: null },
        },
      }),
    );
  });

  // A change of the parent locks it before its sub-tickets, and a parent that
  // changes after the read makes the decision wrong.
  it("locks the parent and then the ticket before it reads their values", async () => {
    await applyAsFor({ ...inherited, ticket: { parentTicket } });

    expect(mockLock.mock.calls.map(([, , id]) => id)).toEqual([
      "ticket-1",
      "sub-1",
    ]);
    expect(mockLock.mock.invocationCallOrder[1]).toBeLessThan(
      mockPrisma.workOrderTicket.findUnique.mock.invocationCallOrder[0],
    );
  });

  it("applies a pulled value that differs from the parent's", async () => {
    const applyAs = await applyAsFor({
      ...inherited,
      ticket: {
        parentTicket: {
          ...parentTicket,
          category: TicketCategory.OTHER,
          scheduledAt: new Date("2026-05-01T00:00:00Z"),
        },
      },
    });

    expect(applyAs).toEqual({});
  });

  it("leaves a field that the ticket already overrides", async () => {
    const applyAs = await applyAsFor({
      ...inherited,
      category: TicketCategory.PATCH,
      ticket: { parentTicket },
    });

    expect(applyAs).toEqual({ scheduledAt: null });
  });

  it("does not keep a field that the item does not state", async () => {
    const { category: _category, ...noCategory } = pulled;
    const applyAs = await applyAsFor(
      {
        ...inherited,
        ticket: { parentTicket: { ...parentTicket, category: null } },
      },
      noCategory,
    );

    expect(applyAs).toEqual({ scheduledAt: null });
  });

  it("keeps a null source label that equals the parent's", async () => {
    const applyAs = await applyAsFor({
      ...inherited,
      ticket: { parentTicket: { ...parentTicket, sourceLabel: "Fleet" } },
    });

    expect(applyAs).toMatchObject({ sourceLabel: null });
  });

  it("applies every pulled value to an item with no asset sub-ticket", async () => {
    expect(await applyAsFor(null)).toEqual({});
    expect(mockLock).not.toHaveBeenCalled();
  });
});

describe("listMappedWorkOrders", () => {
  it("returns only the ids with a mapping on this integration", async () => {
    await expect(
      listMappedWorkOrders("int-1", ["sys-1", "sys-2"]),
    ).resolves.toEqual(["sys-1"]);
    expect(mockPrisma.externalWorkOrderMapping.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          integrationId: "int-1",
          externalId: { in: ["sys-1", "sys-2"] },
        },
      }),
    );
  });

  it("does not query for an empty list", async () => {
    await expect(listMappedWorkOrders("int-1", [])).resolves.toEqual([]);
    expect(mockPrisma.externalWorkOrderMapping.findMany).not.toHaveBeenCalled();
  });
});

describe("deletePulledWorkOrders", () => {
  const deletedIds = () =>
    mockPrisma.workOrderTicket.delete.mock.calls.map(([arg]) => arg.where.id);

  beforeEach(() => {
    mockPrisma.$transaction.mockImplementation((fn) => fn(mockPrisma));
    mockPrisma.assetTicket.count.mockResolvedValue(0);
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([]);
    mockDelete.mockImplementation((tx, _params, remove) => remove(tx));
  });

  it("writes a TOMBSTONE for the ticket and each asset sub-ticket", async () => {
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([{ id: "sub-1" }]);

    await deletePulledWorkOrders(run, ["sys-1"]);

    expect(mockPrisma.workOrderTicket.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ticket: { parentTicketId: "ticket-1" } },
      }),
    );
    expect(mockDelete.mock.calls.map(([, params]) => params)).toEqual(
      ["ticket-1", "sub-1"].map((entityId) => ({
        entityType: "WORK_ORDER",
        entityId,
        origin: { source: "INTEGRATION", ...run },
      })),
    );
    expect(deletedIds()).toEqual(["sub-1", "ticket-1"]);
  });

  it("allows more time for a ticket with more asset sub-tickets", async () => {
    mockPrisma.assetTicket.count.mockResolvedValue(100);

    await deletePulledWorkOrders(run, ["sys-1"]);

    expect(mockPrisma.assetTicket.count).toHaveBeenCalledWith({
      where: { parentTicketId: "ticket-1" },
    });
    expect(mockPrisma.$transaction).toHaveBeenCalledWith(expect.anything(), {
      timeout: 35_000,
    });
  });

  it("goes on after a ticket that is already gone", async () => {
    mockPrisma.externalWorkOrderMapping.findMany.mockResolvedValue([
      { itemId: "gone" },
      { itemId: "ticket-1" },
    ]);
    mockDelete.mockRejectedValueOnce(new TRPCError({ code: "NOT_FOUND" }));

    await deletePulledWorkOrders(run, ["sys-0", "sys-1"]);

    expect(deletedIds()).toEqual(["ticket-1"]);
  });
});
