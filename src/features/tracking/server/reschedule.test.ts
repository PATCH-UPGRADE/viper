// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma } = vi.hoisted(() => {
  const prisma = {
    user: { findUnique: vi.fn() },
    workOrderTicket: {
      count: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
    rescheduleRequest: {
      count: vi.fn(),
      create: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    // biome-ignore lint/suspicious/noExplicitAny: callback shape varies
    $transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) =>
      cb(prisma),
    ),
  };
  return { mockPrisma: prisma };
});

vi.mock("@/lib/db", () => ({ default: mockPrisma }));
// The provenance rows are tested in write.test.ts.
const { mockApplyObservation } = vi.hoisted(() => ({
  mockApplyObservation: vi.fn(),
}));
vi.mock("@/lib/provenance/write", () => ({
  applyObservation: mockApplyObservation,
  lockEntity: vi.fn(),
}));
vi.mock("@/features/work-orders/server/payload", () => ({}));
vi.mock("@/features/work-orders/server/submit", () => ({}));
vi.mock("@/inngest/client", () => ({ inngest: { send: vi.fn() } }));

import { createCallerFactory } from "@/trpc/init";
import { trackingRouter } from "./routers";

const caller = createCallerFactory(trackingRouter)({
  auth: { user: { id: "me", name: "Me" } },
} as never);

const from = new Date("2099-01-01T09:00:00Z");
const end = new Date("2099-01-01T10:30:00Z");
const proposedAt = new Date("2099-01-02T13:00:00Z");

const request = {
  id: "r1",
  ticketId: "t1",
  requestedById: "someone",
  requestedBy: { id: "someone", name: "Sam" },
  fromScheduledAt: from,
  proposedAt,
};
const ask = (input = {}) =>
  caller.requestReschedule({ ticketId: "t1", proposedAt, ...input });
const decide = (decision: "approve" | "decline" | "cancel", reason?: string) =>
  caller.decideReschedule({ requestId: "r1", decision, reason });
const decision = () =>
  mockPrisma.rescheduleRequest.updateMany.mock.calls[0][0].data;

beforeEach(() => {
  vi.resetAllMocks();
  mockPrisma.$transaction.mockImplementation(async (cb) => cb(mockPrisma));
  mockPrisma.user.findUnique.mockResolvedValue({ departmentId: "d1" });
  // The user may open the ticket.
  mockPrisma.workOrderTicket.count.mockResolvedValue(1);
  mockPrisma.workOrderTicket.findUniqueOrThrow.mockResolvedValue({
    scheduledAt: from,
    scheduledEndTime: end,
  });
  // No device ticket has an end that the move makes invalid.
  mockPrisma.workOrderTicket.findMany.mockResolvedValue([]);
  mockPrisma.rescheduleRequest.count.mockResolvedValue(0);
  mockPrisma.rescheduleRequest.create.mockResolvedValue({ id: "r1" });
  mockPrisma.rescheduleRequest.findUnique.mockResolvedValue(request);
  mockPrisma.rescheduleRequest.updateMany.mockResolvedValue({ count: 1 });
});

describe("requestReschedule", () => {
  it("creates the request", async () => {
    await ask();

    expect(mockPrisma.rescheduleRequest.create.mock.calls[0][0].data).toEqual({
      ticketId: "t1",
      requestedById: "me",
      fromScheduledAt: from,
      proposedAt,
      reason: null,
    });
  });

  it.each([
    ["a time in the past", { proposedAt: new Date("2000-01-01") }, 0],
    ["the time it already has", { proposedAt: from }, 0],
    ["a second pending request", {}, 1],
  ])("rejects %s", async (_name, input, pending) => {
    mockPrisma.rescheduleRequest.count.mockResolvedValue(pending);
    await expect(ask(input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("reads a device ticket with no time of its own at its work order's time", async () => {
    mockPrisma.workOrderTicket.findUniqueOrThrow.mockResolvedValue({
      scheduledAt: null,
      ticket: { parentTicket: { scheduledAt: from } },
    });

    await expect(ask({ proposedAt: from })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await ask();
    expect(
      mockPrisma.rescheduleRequest.create.mock.calls[0][0].data,
    ).toMatchObject({ fromScheduledAt: from });
  });
});

describe("decideReschedule", () => {
  it("approving moves the ticket and its duration, and no device ticket", async () => {
    await decide("approve");

    // A device ticket with no time of its own follows its work order, so the
    // work order's PATCH is the only write.
    expect(mockApplyObservation.mock.calls.map(([, params]) => params)).toEqual(
      [
        {
          entityType: "WORK_ORDER",
          entityId: "t1",
          kind: "PATCH",
          origin: { source: "MANUAL", actorUserId: "me" },
          fields: {
            scheduledAt: proposedAt,
            scheduledEndTime: new Date("2099-01-02T14:30:00Z"),
          },
        },
      ],
    );
    expect(decision()).toMatchObject({
      status: "APPROVED",
      decisionReason: null,
    });
  });

  it("clears the end of a device ticket that the new start passes", async () => {
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([{ id: "device-1" }]);
    mockPrisma.workOrderTicket.findFirst.mockResolvedValue({ id: "device-1" });
    await decide("approve");

    // Only devices on the work order's start, with an end on or before it.
    const stale = {
      ticket: { parentTicketId: "t1" },
      scheduledAt: null,
      scheduledEndTime: { lte: proposedAt },
    };
    expect(mockPrisma.workOrderTicket.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: stale }),
    );
    // A rule that acts for the approver. The device gets no start of its own.
    expect(mockApplyObservation.mock.calls[1][1]).toEqual({
      entityType: "WORK_ORDER",
      entityId: "device-1",
      kind: "PATCH",
      origin: { source: "AUTOMATION", actorUserId: "me" },
      fields: { scheduledEndTime: null },
    });
  });

  it("leaves a device that changed after the read", async () => {
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([{ id: "device-1" }]);
    mockPrisma.workOrderTicket.findFirst.mockResolvedValue(null);
    await decide("approve");

    expect(mockApplyObservation.mock.calls.map(([, p]) => p.entityId)).toEqual([
      "t1",
    ]);
  });

  it.each([
    ["decline", "DECLINED", "someone"],
    ["cancel", "CANCELLED", "me"],
  ] as const)(
    "%s leaves the time alone and keeps the reason",
    async (choice, status, requestedById) => {
      mockPrisma.rescheduleRequest.findUnique.mockResolvedValue({
        ...request,
        requestedById,
      });
      await decide(choice, "Because");

      expect(mockApplyObservation).not.toHaveBeenCalled();
      expect(decision()).toMatchObject({ status, decisionReason: "Because" });
    },
  );

  it.each([
    ["approve", "me"],
    ["cancel", "someone"],
  ] as const)(
    "does not let the wrong user %s",
    async (decision, requestedById) => {
      mockPrisma.rescheduleRequest.findUnique.mockResolvedValue({
        ...request,
        requestedById,
      });
      await expect(decide(decision)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    },
  );

  it("does not decide a request on a ticket the user cannot open", async () => {
    mockPrisma.workOrderTicket.count.mockResolvedValue(0);
    await expect(decide("approve")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("fails when someone else decided first", async () => {
    mockPrisma.rescheduleRequest.updateMany.mockResolvedValue({ count: 0 });
    await expect(decide("approve")).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(mockApplyObservation).not.toHaveBeenCalled();
  });
});
