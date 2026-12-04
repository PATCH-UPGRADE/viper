// @vitest-environment node
import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assetNameSelect } from "@/features/assets/utils";
import { lockEntity } from "@/lib/provenance/write";

vi.mock("server-only", () => ({}));

const { mockPrisma, mockGetSession } = vi.hoisted(() => {
  const prisma = {
    workOrderTicket: {
      count: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    externalWorkOrderMapping: {
      create: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
    },
    ticketComment: {
      create: vi.fn(),
    },
    ticketSeen: {
      upsert: vi.fn(),
    },
    ticketActivity: {
      create: vi.fn(),
      createMany: vi.fn(),
    },
    asset: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
    assetTicket: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
    workOrderTicketLink: {
      create: vi.fn(),
      delete: vi.fn(),
      findUnique: vi.fn(),
    },
    department: {
      findMany: vi.fn(),
    },
    sourceRecordVulnerabilityMapping: {
      findMany: vi.fn(),
    },
    $queryRaw: vi.fn(),
    // The router uses prisma.$transaction(async (tx) => {...}) — invoke the
    // callback with the same mocked client so call assertions still work.
    $transaction: vi.fn(
      // biome-ignore lint/suspicious/noExplicitAny: callback shape varies
      async (cb: (tx: any) => Promise<unknown>) => cb(prisma),
    ),
  };
  return {
    mockPrisma: prisma,
    mockGetSession: vi.fn(),
  };
});

vi.mock("@/lib/db", () => ({ default: mockPrisma }));

const { mockPromoteDraft, mockApplyObservation, mockUpdateIgnoredFields } =
  vi.hoisted(() => ({
    mockPromoteDraft: vi.fn(),
    // A PATCH runs the callback that writes its sets, and writes its fields.
    mockApplyObservation: vi.fn(
      async (
        // biome-ignore lint/suspicious/noExplicitAny: the callback gets the mock
        tx: any,
        params: {
          entityId: string;
          fields: object;
          sets?: {
            names: string[];
            // biome-ignore lint/suspicious/noExplicitAny: as above
            write: (raw: any) => Promise<unknown>;
          };
        },
      ) => {
        await params.sets?.write(tx);
        if (Object.keys(params.fields).length > 0) {
          await tx.workOrderTicket.update({
            where: { id: params.entityId },
            data: params.fields,
          });
        }
        return true;
      },
    ),
    mockUpdateIgnoredFields: vi.fn(async () => 1),
  }));

// The provenance rows are tested in write.test.ts. Here a create or delete only
// runs its callback.
vi.mock("@/lib/provenance/write", () => ({
  promoteDraft: mockPromoteDraft,
  applyObservation: mockApplyObservation,
  updateIgnoredFields: mockUpdateIgnoredFields,
  lockEntity: vi.fn(),
  createWithObservation: vi.fn(
    // biome-ignore lint/suspicious/noExplicitAny: the callback gets the mock
    async (tx: any, _params: unknown, create: (raw: any) => unknown) =>
      create(tx),
  ),
  deleteWithObservation: vi.fn(
    // biome-ignore lint/suspicious/noExplicitAny: the callback gets the mock
    async (tx: any, _params: unknown, remove: (raw: any) => unknown) =>
      remove(tx),
  ),
}));

vi.mock("@/lib/auth-utils", () => ({
  getSession: mockGetSession,
  verifyApiKey: vi.fn(),
}));

// The submitter and the payload check are exercised in their own tests; here we
// stub them so the router's own decisions are what runs.
const {
  mockValidatePayload,
  mockDispatch,
  mockInngestSend,
  mockPushEdit,
  mockLockedFields,
} = vi.hoisted(() => ({
  mockValidatePayload: vi.fn(),
  mockDispatch: vi.fn(),
  mockInngestSend: vi.fn(),
  mockPushEdit: vi.fn(),
  mockLockedFields: vi.fn(),
}));

vi.mock("@/features/work-orders/server/payload", () => ({
  validatePlatformPayload: mockValidatePayload,
}));

vi.mock("@/features/work-orders/server/submit", () => ({
  dispatchSubmission: mockDispatch,
}));

vi.mock("@/features/work-orders/server/push-edit", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/work-orders/server/push-edit")
  >()),
  pushEditToPlatforms: mockPushEdit,
  lockedFieldsFor: mockLockedFields,
}));

vi.mock("@/inngest/client", () => ({
  inngest: { send: mockInngestSend },
}));

import { createCallerFactory } from "@/trpc/init";
import { ticketDetailInclude, workOrderListInclude } from "../types";
import { trackingRouter } from "./routers";

const createCaller = createCallerFactory(trackingRouter);

const FAKE_USER_ID = "user-test";

// biome-ignore lint/suspicious/noExplicitAny: test fixture
const makeTicketDetail = (overrides: Record<string, any> = {}): any => ({
  id: "t1",
  summary: "Test ticket",
  status: "TO_DO",
  category: "PATCH",
  scheduledAt: null,
  scheduledEndTime: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  lastCommentAt: null,
  parentId: null,
  creatorId: FAKE_USER_ID,
  assigneeId: null,
  sourceLabel: null,
  body: null,
  suggestedAssignee: null,
  chatToolCallId: null,
  priority: "Unsorted",
  priorityReasonWhy: null,
  isDraft: false,
  mitigationPlanId: null,
  notificationId: null,
  departments: [],
  assignee: null,
  creator: { id: FAKE_USER_ID, name: "Test User", email: "test@example.com" },
  parent: null,
  children: [],
  assets: [],
  vulnerabilities: [],
  advisories: [],
  remediations: [],
  issues: [],
  comments: [],
  activities: [],
  sourceLinks: [],
  externalMapping: null,
  notification: null,
  mitigationPlan: null,
  linksAsA: [],
  linksAsB: [],
  targetIntegrationId: null,
  platformPayload: null,
  submissionState: "NONE",
  submissionError: null,
  submittedAt: null,
  ...overrides,
});

// biome-ignore lint/suspicious/noExplicitAny: test fixture
const makeRelatedTicketRef = (overrides: Record<string, any> = {}): any => ({
  id: "rt-1",
  summary: "Related ticket",
  status: "TO_DO",
  departments: [],
  externalMapping: null,
  ...overrides,
});

// biome-ignore lint/suspicious/noExplicitAny: test fixture
const makeTicketComment = (overrides: Record<string, any> = {}): any => ({
  id: "c1",
  ticketId: "t1",
  authorId: FAKE_USER_ID,
  body: "Test comment",
  createdAt: new Date(),
  updatedAt: new Date(),
  author: {
    id: FAKE_USER_ID,
    name: "Test User",
    email: "test@example.com",
    image: null,
    department: null,
  },
  ...overrides,
});

const makeSession = () => ({
  user: {
    id: FAKE_USER_ID,
    name: "Test User",
    email: "test@example.com",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  },
  session: {
    id: "session-1",
    userId: FAKE_USER_ID,
    token: "token",
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(),
    updatedAt: new Date(),
  },
});

const setup = () => {
  mockGetSession.mockResolvedValue(makeSession());
  // biome-ignore lint/suspicious/noExplicitAny: test stub for tRPC ctx
  return createCaller({ req: {} as any });
};

// Minimal "before" shape for snapshotBeforeUpdate. Tests that exercise
// specific diffs override this in-place.
// biome-ignore lint/suspicious/noExplicitAny: test fixture
const makeUpdateBefore = (overrides: Record<string, any> = {}): any => ({
  summary: "Test ticket",
  status: "TO_DO",
  category: "PATCH",
  priority: "Unsorted",
  scheduledAt: null,
  scheduledEndTime: null,
  assigneeId: null,
  assignee: null,
  departments: [],
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  // Sensible defaults for the update-flow mocks so tests that don't care
  // about the diff don't have to set them up individually.
  mockPrisma.workOrderTicket.findUnique.mockResolvedValue(makeUpdateBefore());
  mockPrisma.workOrderTicket.findUniqueOrThrow.mockResolvedValue(
    makeTicketDetail(),
  );
  mockPrisma.department.findMany.mockResolvedValue([]);
  mockPrisma.asset.findUnique.mockResolvedValue(null);
  mockPrisma.asset.findUniqueOrThrow.mockResolvedValue({
    hostname: "host",
    ip: "10.0.0.9",
  });
  mockPrisma.assetTicket.findUnique.mockResolvedValue(null);
  mockPrisma.workOrderTicket.create.mockResolvedValue({ id: "child-1" });
  mockPrisma.workOrderTicket.updateMany.mockResolvedValue({ count: 1 });
  mockPushEdit.mockResolvedValue(undefined);
  mockLockedFields.mockReturnValue([]);
});

describe("trackingRouter.create", () => {
  const parentRow = {
    id: "parent-1",
    summary: "Replace pump",
    body: "Swap the unit",
    category: "MAINTENANCE",
    priority: "High",
    creatorId: FAKE_USER_ID,
    scheduledAt: null,
    sourceLabel: null,
    isDraft: false,
  };

  // What recordCreationActivity reads back from the parent it just wrote.
  const creationRow = {
    creatorId: FAKE_USER_ID,
    category: "MAINTENANCE",
    priority: "High",
    sourceLabel: null,
    notification: null,
    vulnerabilities: [],
    externalMapping: null,
  };

  beforeEach(() => {
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(creationRow);
    // Every requested asset exists unless a test says otherwise.
    mockPrisma.asset.findMany.mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          where.id.in.map((id) => ({
            id,
            hostname: `host-${id}`,
            ip: null,
            serialNumber: null,
            product: null,
          })),
        ),
    );
  });

  it("writes the parent for the current user, its creation activity, and one child per asset", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.create.mockResolvedValueOnce(parentRow);

    await caller.create({
      summary: "Replace pump",
      body: "Swap the unit",
      category: "MAINTENANCE",
      priority: "High",
      departmentIds: ["d1"],
      assigneeId: "u2",
      assetIds: ["a1", "a2", "a1"],
    });

    const [parentCall, ...childCalls] =
      mockPrisma.workOrderTicket.create.mock.calls;
    expect(parentCall[0].data).toMatchObject({
      summary: "Replace pump",
      body: "Swap the unit",
      status: "TO_DO",
      category: "MAINTENANCE",
      priority: "High",
      creatorId: FAKE_USER_ID,
      assigneeId: "u2",
      departments: { connect: [{ id: "d1" }] },
    });

    expect(mockPrisma.ticketActivity.create).toHaveBeenCalledWith({
      data: {
        ticketId: "parent-1",
        userId: FAKE_USER_ID,
        type: "WORK_ORDER_CREATED",
        data: {
          source: null,
          advisoryTitle: null,
          displayId: null,
          externalRecordId: null,
          category: "MAINTENANCE",
          priority: "High",
        },
      },
    });

    // A repeated asset id gets one child.
    expect(childCalls).toHaveLength(2);
    expect(childCalls.map((c) => c[0].data.ticket)).toEqual([
      { create: { assetId: "a1", parentTicketId: "parent-1" } },
      { create: { assetId: "a2", parentTicketId: "parent-1" } },
    ]);
    // The children copy the parent that was just written and the assets read
    // up front, without re-reading either.
    expect(childCalls[0][0].data).toMatchObject({
      summary: "Replace pump — host-a1",
      category: "MAINTENANCE",
      priority: "High",
      isDraft: false,
      parent: { connect: { id: "parent-1" } },
    });
    expect(mockPrisma.asset.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.asset.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(mockPrisma.workOrderTicket.findUniqueOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "parent-1" } }),
    );
  });

  it("gives the transaction more than Prisma's five-second default", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.create.mockResolvedValueOnce(parentRow);

    await caller.create({ summary: "Replace pump" });

    expect(mockPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: expect.any(Number),
    });
    // The mock's signature knows only the callback, so widen the call tuple.
    const calls = mockPrisma.$transaction.mock.calls as unknown as [
      unknown,
      { timeout: number },
    ][];
    expect(calls[0][1].timeout).toBeGreaterThan(5_000);
  });

  it("defaults the status, category, priority and body", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.create.mockResolvedValueOnce(parentRow);

    await caller.create({ summary: "Replace pump", body: "   " });

    expect(
      mockPrisma.workOrderTicket.create.mock.calls[0][0].data,
    ).toMatchObject({
      status: "TO_DO",
      category: "OTHER",
      priority: "Unsorted",
      body: null,
      departments: { connect: [] },
    });
    expect(mockPrisma.workOrderTicket.create).toHaveBeenCalledTimes(1);
  });

  it("rejects an end time that is not after the start time", async () => {
    const caller = setup();

    await expect(
      caller.create({
        summary: "Replace pump",
        scheduledAt: new Date("2026-05-02T10:00:00Z"),
        scheduledEndTime: new Date("2026-05-02T09:00:00Z"),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.create({
        summary: "Replace pump",
        scheduledEndTime: new Date("2026-05-02T09:00:00Z"),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mockPrisma.workOrderTicket.create).not.toHaveBeenCalled();
  });

  it("refuses a missing asset before anything is written", async () => {
    const caller = setup();
    mockPrisma.asset.findMany.mockResolvedValueOnce([]);

    await expect(
      caller.create({ summary: "Replace pump", assetIds: ["missing"] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mockPrisma.workOrderTicket.create).not.toHaveBeenCalled();
  });

  it("maps a missing department to BAD_REQUEST", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.create.mockRejectedValueOnce({ code: "P2025" });

    await expect(
      caller.create({ summary: "Replace pump", departmentIds: ["missing"] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("trackingRouter.update", () => {
  it("passes summary straight through", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.update.mockResolvedValue(makeTicketDetail());

    await caller.update({
      id: "t1",
      summary: "New summary",
    });

    expect(mockPrisma.workOrderTicket.update).toHaveBeenCalledTimes(1);
    const arg = mockPrisma.workOrderTicket.update.mock.calls[0][0];
    expect(arg.where).toEqual({ id: "t1" });
    expect(arg.data).toEqual({
      summary: "New summary",
    });
  });

  it("replaces departments via m2m `set` with all selected ids", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.update.mockResolvedValue(makeTicketDetail());

    await caller.update({
      id: "t1",
      departmentIds: ["d1", "d2", "d3"],
    });

    const arg = mockPrisma.workOrderTicket.update.mock.calls[0][0];
    expect(arg.data.departments).toEqual({
      set: [{ id: "d1" }, { id: "d2" }, { id: "d3" }],
    });
  });

  it("clears all departments when departmentIds is an empty array", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.update.mockResolvedValue(makeTicketDetail());

    await caller.update({ id: "t1", departmentIds: [] });

    const arg = mockPrisma.workOrderTicket.update.mock.calls[0][0];
    expect(arg.data.departments).toEqual({ set: [] });
  });

  it("does not touch departments when departmentIds is omitted", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.update.mockResolvedValue(makeTicketDetail());

    await caller.update({ id: "t1", summary: "only changing summary" });

    const arg = mockPrisma.workOrderTicket.update.mock.calls[0][0];
    expect(arg.data).not.toHaveProperty("departments");
  });

  it("clears assigneeId when null is passed", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.update.mockResolvedValue(makeTicketDetail());

    await caller.update({ id: "t1", assigneeId: null });

    const arg = mockPrisma.workOrderTicket.update.mock.calls[0][0];
    expect(arg.data.assigneeId).toBeNull();
  });

  it("coerces scheduledAt ISO string into a Date", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.update.mockResolvedValue(makeTicketDetail());

    await caller.update({
      id: "t1",
      // biome-ignore lint/suspicious/noExplicitAny: exercising z.coerce.date
      scheduledAt: "2026-06-01T15:30:00.000Z" as any,
    });

    const arg = mockPrisma.workOrderTicket.update.mock.calls[0][0];
    expect(arg.data.scheduledAt).toBeInstanceOf(Date);
    expect((arg.data.scheduledAt as Date).toISOString()).toBe(
      "2026-06-01T15:30:00.000Z",
    );
  });

  it("clears scheduledAt when null is passed", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.update.mockResolvedValue(makeTicketDetail());

    await caller.update({ id: "t1", scheduledAt: null });

    const arg = mockPrisma.workOrderTicket.update.mock.calls[0][0];
    expect(arg.data.scheduledAt).toBeNull();
  });

  describe("scheduled end time", () => {
    const start = new Date("2026-06-01T09:00:00Z");
    const end = new Date("2026-06-01T10:30:00Z");
    const before = new Date("2026-06-01T08:00:00Z");
    const stored = (overrides = {}) =>
      mockPrisma.workOrderTicket.findUnique.mockResolvedValue(
        makeUpdateBefore({
          scheduledAt: start,
          scheduledEndTime: end,
          ...overrides,
        }),
      );
    const updateData = () =>
      mockPrisma.workOrderTicket.update.mock.calls[0][0].data;

    beforeEach(() => {
      mockPrisma.workOrderTicket.update.mockResolvedValue(makeTicketDetail());
    });

    it.each([
      ["an end before the start", { scheduledEndTime: before }, {}],
      ["an end equal to the start", { scheduledEndTime: start }, {}],
      [
        "an end without a start",
        { scheduledEndTime: end },
        { scheduledAt: null, scheduledEndTime: null },
      ],
      ["a start at or past the stored end", { scheduledAt: end }, {}],
    ])("rejects %s", async (_name, input, overrides) => {
      stored(overrides);
      await expect(
        setup().update({ id: "t1", ...input }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(mockPrisma.workOrderTicket.update).not.toHaveBeenCalled();
    });

    it("writes an end after the start", async () => {
      stored();
      const scheduledEndTime = new Date("2026-06-01T11:00:00Z");
      await setup().update({ id: "t1", scheduledEndTime });
      expect(updateData()).toMatchObject({ scheduledEndTime });
    });

    it("skips the check when the request changes no time", async () => {
      stored({ scheduledEndTime: before });
      await setup().update({ id: "t1", summary: "New summary" });
      expect(updateData()).toMatchObject({ summary: "New summary" });
    });

    it("rejects an invalid window before it reaches a platform", async () => {
      stored();
      await expect(
        setup().update({ id: "t1", scheduledEndTime: before }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(mockPushEdit).not.toHaveBeenCalled();
    });
  });

  describe("a ticket that a platform holds", () => {
    beforeEach(() => {
      mockPrisma.workOrderTicket.update.mockResolvedValue(makeTicketDetail());
    });

    it("pushes the edit before it saves", async () => {
      const order: string[] = [];
      mockPushEdit.mockImplementation(async () => {
        order.push("push");
      });
      mockPrisma.workOrderTicket.update.mockImplementation(async () => {
        order.push("save");
        return makeTicketDetail();
      });

      await setup().update({ id: "t1", summary: "New summary" });

      expect(mockPushEdit).toHaveBeenCalledWith(
        "t1",
        expect.objectContaining({ summary: "Test ticket" }),
        expect.objectContaining({ summary: "New summary" }),
      );
      expect(order).toEqual(["push", "save"]);
    });

    it("saves nothing when the platform refuses the edit", async () => {
      mockPushEdit.mockRejectedValue(
        new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "refused" }),
      );

      await expect(
        setup().update({ id: "t1", summary: "New summary" }),
      ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
      expect(mockPrisma.workOrderTicket.update).not.toHaveBeenCalled();
    });

    it("returns the fields the platform owns", async () => {
      mockLockedFields.mockReturnValue([
        { field: "status", managedBy: "ServiceNow" },
      ]);

      const result = await setup().update({ id: "t1", summary: "New" });

      expect(result.lockedFields).toEqual([
        { field: "status", managedBy: "ServiceNow" },
      ]);
    });
  });

  it("rejects an empty summary", async () => {
    const caller = setup();
    await expect(caller.update({ id: "t1", summary: "   " })).rejects.toThrow();
    expect(mockPrisma.workOrderTicket.update).not.toHaveBeenCalled();
  });

  it("throws UNAUTHORIZED when not authenticated", async () => {
    mockGetSession.mockResolvedValue(null);
    // biome-ignore lint/suspicious/noExplicitAny: stub req
    const caller = createCaller({ req: {} as any });

    await expect(
      caller.update({ id: "t1", summary: "anything" }),
    ).rejects.toThrow();
    expect(mockPrisma.workOrderTicket.update).not.toHaveBeenCalled();
  });
});

describe("trackingRouter.update — Done cascade", () => {
  // A rule that acts for the user who finished the child.
  const markedDone = (id: string) =>
    expect.objectContaining({
      entityId: id,
      kind: "PATCH",
      origin: { source: "AUTOMATION", actorUserId: FAKE_USER_ID },
      fields: { status: "DONE" },
      reason: "all-child-tickets-done",
    });
  const untouched = (id: string) => expect.objectContaining({ entityId: id });

  const mockCascadeParents = (
    parents: Record<
      string,
      {
        parentId: string;
        parent: { status: string; children: { status: string }[] };
      }
    > = {},
    status = "TO_DO",
  ) => {
    mockPrisma.workOrderTicket.findUnique.mockImplementation(
      async ({ where, select }) =>
        select?.parent
          ? (parents[where.id] ?? null)
          : makeUpdateBefore({ status }),
    );
  };

  beforeEach(() => {
    mockCascadeParents();
    mockPrisma.workOrderTicket.findUniqueOrThrow.mockResolvedValue({
      ...makeTicketDetail(),
      status: "IN_PROGRESS",
    });
  });

  async function updateStatus(id: string, status: string) {
    const caller = setup();
    await caller.update({ id, status: status as never });
  }

  it("leaves the parent alone when a sibling is still not Done", async () => {
    mockCascadeParents({
      "child-1": {
        parentId: "parent-1",
        parent: {
          status: "IN_PROGRESS",
          children: [{ status: "DONE" }, { status: "TO_DO" }],
        },
      },
    });

    await updateStatus("child-1", "DONE");

    expect(mockApplyObservation).not.toHaveBeenCalledWith(
      mockPrisma,
      untouched("parent-1"),
    );
  });

  it("checks the parent cascade even when the child was already Done", async () => {
    mockCascadeParents({}, "DONE");

    await updateStatus("child-1", "DONE");

    expect(mockPrisma.workOrderTicket.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "child-1" },
        select: expect.objectContaining({ parent: expect.anything() }),
      }),
    );
  });

  it("flips the parent to Done when an ordinary child completes last", async () => {
    mockCascadeParents({
      "child-1": {
        parentId: "parent-1",
        parent: {
          status: "IN_PROGRESS",
          children: [{ status: "DONE" }, { status: "DONE" }],
        },
      },
    });

    await updateStatus("child-1", "DONE");

    expect(mockApplyObservation).toHaveBeenCalledWith(
      mockPrisma,
      markedDone("parent-1"),
    );
    expect(mockPrisma.ticketActivity.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        ticketId: "parent-1",
        type: "STATUS_CHANGED",
        data: expect.objectContaining({ cause: "all-child-tickets-done" }),
      }),
    });
  });

  it("cascades completion through two levels", async () => {
    mockCascadeParents({
      "child-1": {
        parentId: "parent-1",
        parent: {
          status: "IN_PROGRESS",
          children: [{ status: "DONE" }],
        },
      },
      "parent-1": {
        parentId: "grandparent-1",
        parent: {
          status: "IN_PROGRESS",
          children: [{ status: "DONE" }],
        },
      },
    });

    await updateStatus("child-1", "DONE");

    expect(mockApplyObservation).toHaveBeenCalledWith(
      mockPrisma,
      markedDone("parent-1"),
    );
    expect(mockApplyObservation).toHaveBeenCalledWith(
      mockPrisma,
      markedDone("grandparent-1"),
    );
  });

  it("leaves a parent whose status a platform locks", async () => {
    mockCascadeParents({
      "child-1": {
        parentId: "parent-1",
        parent: {
          status: "IN_PROGRESS",
          children: [{ status: "DONE" }],
        },
      },
    });
    mockLockedFields.mockReturnValue([
      { field: "status", managedBy: "ServiceNow" },
    ]);

    await updateStatus("child-1", "DONE");

    expect(mockApplyObservation).not.toHaveBeenCalledWith(
      mockPrisma,
      untouched("parent-1"),
    );
    expect(mockPrisma.ticketActivity.create).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ ticketId: "parent-1" }),
      }),
    );
  });

  it("cascades to a parent whose platform locks a different field", async () => {
    mockCascadeParents({
      "child-1": {
        parentId: "parent-1",
        parent: {
          status: "IN_PROGRESS",
          children: [{ status: "DONE" }],
        },
      },
    });
    mockLockedFields.mockReturnValue([
      { field: "priority", managedBy: "ServiceNow" },
    ]);

    await updateStatus("child-1", "DONE");

    expect(mockApplyObservation).toHaveBeenCalledWith(
      mockPrisma,
      markedDone("parent-1"),
    );
  });

  it("does not update or re-log a parent that's already Done", async () => {
    mockCascadeParents({
      "child-1": {
        parentId: "parent-1",
        parent: {
          status: "DONE",
          children: [{ status: "DONE" }],
        },
      },
    });

    await updateStatus("child-1", "DONE");

    expect(mockApplyObservation).not.toHaveBeenCalledWith(
      mockPrisma,
      untouched("parent-1"),
    );
    expect(mockPrisma.ticketActivity.create).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ ticketId: "parent-1" }),
      }),
    );
  });

  // A detach locks the parent and then the child, so Done, which can change
  // the parent, has to lock in that order too or the two deadlock.
  it("locks the ancestors, the root first, before the ticket", async () => {
    const parentOf: Record<string, string | null> = {
      "child-1": "parent-1",
      "parent-1": "root-1",
      "root-1": null,
    };
    mockPrisma.workOrderTicket.findUnique.mockImplementation(
      async ({ where, select }) =>
        select?.parentId && Object.keys(select).length === 1
          ? { parentId: parentOf[where.id] ?? null }
          : makeUpdateBefore({ status: "TO_DO" }),
    );

    await updateStatus("child-1", "DONE");

    expect(vi.mocked(lockEntity).mock.calls.map(([, , id]) => id)).toEqual([
      "root-1",
      "parent-1",
      "child-1",
    ]);
  });

  // A ticket with no parent leaves none when it moves, so another change can
  // put it under one between the read of its chain and its lock.
  it("throws CONFLICT for a parent that appears before the ticket's lock", async () => {
    let locked = false;
    vi.mocked(lockEntity).mockImplementationOnce(async () => {
      locked = true;
    });
    mockPrisma.workOrderTicket.findUnique.mockImplementation(
      async ({ where, select }) =>
        select?.parentId && Object.keys(select).length === 1
          ? { parentId: where.id === "child-1" && locked ? "parent-1" : null }
          : makeUpdateBefore({ status: "TO_DO" }),
    );

    await expect(updateStatus("child-1", "DONE")).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(mockApplyObservation).not.toHaveBeenCalled();
  });

  it("locks only the ticket for another status", async () => {
    await updateStatus("child-1", "IN_PROGRESS");

    expect(vi.mocked(lockEntity).mock.calls.map(([, , id]) => id)).toEqual([
      "child-1",
    ]);
  });
});

describe("trackingRouter.getOne", () => {
  it("returns the ticket when found", async () => {
    const caller = setup();
    const ticket = makeTicketDetail({ summary: "Found" });
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(ticket);

    const result = await caller.getOne({ id: "t1" });
    expect(result).toMatchObject({ id: "t1", summary: "Found" });
  });

  it("throws NOT_FOUND when the ticket does not exist", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(null);

    await expect(caller.getOne({ id: "missing" })).rejects.toThrow(
      /not found/i,
    );
  });

  it("flattens both link sides into relatedTickets, oldest first", async () => {
    const caller = setup();
    const older = new Date("2026-01-01T00:00:00Z");
    const newer = new Date("2026-02-01T00:00:00Z");
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(
      makeTicketDetail({
        linksAsA: [
          {
            id: "link-b",
            reason: "Same CVE",
            createdAt: newer,
            ticketB: makeRelatedTicketRef({ id: "rt-b", summary: "B side" }),
          },
        ],
        linksAsB: [
          {
            id: "link-a",
            reason: null,
            createdAt: older,
            ticketA: makeRelatedTicketRef({ id: "rt-a", summary: "A side" }),
          },
        ],
      }),
    );

    const result = await caller.getOne({ id: "t1" });

    expect(result.relatedTickets).toEqual([
      {
        source: "manual",
        linkId: "link-a",
        reason: null,
        samePlan: false,
        createdAt: older,
        ticket: expect.objectContaining({ id: "rt-a", summary: "A side" }),
      },
      {
        source: "manual",
        linkId: "link-b",
        reason: "Same CVE",
        samePlan: false,
        createdAt: newer,
        ticket: expect.objectContaining({ id: "rt-b", summary: "B side" }),
      },
    ]);
    expect(result).not.toHaveProperty("linksAsA");
    expect(result).not.toHaveProperty("linksAsB");
  });

  it("merges plan siblings into relatedTickets, without self, and dedupes linked siblings", async () => {
    const caller = setup();
    const planCreatedAt = new Date("2026-01-01T00:00:00Z");
    const linkedAt = new Date("2026-02-01T00:00:00Z");
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(
      makeTicketDetail({
        id: "t1",
        mitigationPlanId: "plan-1",
        mitigationPlan: {
          title: "Segment, then patch",
          createdAt: planCreatedAt,
          workOrders: [
            makeRelatedTicketRef({ id: "t1", summary: "Self" }),
            makeRelatedTicketRef({ id: "sib-1", summary: "Sibling" }),
            makeRelatedTicketRef({ id: "sib-2", summary: "Linked sibling" }),
          ],
        },
        linksAsA: [
          {
            id: "link-1",
            reason: "Compensating control",
            createdAt: linkedAt,
            ticketB: makeRelatedTicketRef({
              id: "sib-2",
              summary: "Linked sibling",
            }),
          },
        ],
      }),
    );

    const result = await caller.getOne({ id: "t1" });

    expect(result.relatedTickets).toEqual([
      {
        source: "plan",
        linkId: null,
        reason: "Same mitigation plan: Segment, then patch",
        samePlan: true,
        createdAt: planCreatedAt,
        ticket: expect.objectContaining({ id: "sib-1" }),
      },
      {
        source: "manual",
        linkId: "link-1",
        reason: "Compensating control",
        samePlan: true,
        createdAt: linkedAt,
        ticket: expect.objectContaining({ id: "sib-2" }),
      },
    ]);
    expect(result.mitigationPlan).toEqual({ title: "Segment, then patch" });
  });
});

describe("trackingRouter.addComment", () => {
  it("creates a comment with the authenticated user as author", async () => {
    const caller = setup();
    mockPrisma.ticketComment.create.mockResolvedValue(makeTicketComment());
    mockPrisma.workOrderTicket.update.mockResolvedValue({});

    await caller.addComment({ ticketId: "t1", body: "Hello world" });

    expect(mockPrisma.ticketComment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          ticketId: "t1",
          authorId: FAKE_USER_ID,
          body: "Hello world",
        },
      }),
    );
  });

  it("stamps the ticket's lastCommentAt in the same transaction", async () => {
    const caller = setup();
    mockPrisma.ticketComment.create.mockResolvedValue(makeTicketComment());
    mockPrisma.workOrderTicket.update.mockResolvedValue({});

    await caller.addComment({ ticketId: "t1", body: "Hello" });

    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mockUpdateIgnoredFields).toHaveBeenCalledExactlyOnceWith(
      mockPrisma,
      "WORK_ORDER",
      { id: "t1" },
      { lastCommentAt: expect.any(Date) },
    );
  });

  it("trims whitespace and rejects empty bodies", async () => {
    const caller = setup();

    await expect(
      caller.addComment({ ticketId: "t1", body: "   " }),
    ).rejects.toThrow();
    expect(mockPrisma.ticketComment.create).not.toHaveBeenCalled();
    expect(mockPrisma.workOrderTicket.update).not.toHaveBeenCalled();
  });
});

describe("trackingRouter.list", () => {
  const emptyResults = () => {
    mockPrisma.workOrderTicket.count.mockResolvedValue(0);
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([]);
  };

  const baseInput = {
    page: 1,
    pageSize: 25,
    search: "",
    sort: "",
    lastUpdatedStartTime: "",
    lastUpdatedEndTime: "",
  };

  it("issues a query with no filters when none are provided", async () => {
    const caller = setup();
    emptyResults();

    await caller.list(baseInput);

    expect(mockPrisma.workOrderTicket.count).toHaveBeenCalledTimes(1);
    expect(mockPrisma.workOrderTicket.findMany).toHaveBeenCalledTimes(1);
    const findManyArg = mockPrisma.workOrderTicket.findMany.mock.calls[0][0];
    // The isDraft filter and the (empty) search filter end up in the AND list
    expect(findManyArg.where.AND).toEqual([
      { isDraft: false, ticket: null },
      {},
    ]);
  });

  it("filters by departmentIds via m2m `some` + `in`", async () => {
    const caller = setup();
    emptyResults();

    await caller.list({ ...baseInput, departmentIds: ["d1", "d2"] });

    const findManyArg = mockPrisma.workOrderTicket.findMany.mock.calls[0][0];
    expect(findManyArg.where.AND).toContainEqual({
      departments: { some: { id: { in: ["d1", "d2"] } } },
    });
  });

  it("ignores an empty departmentIds array", async () => {
    const caller = setup();
    emptyResults();

    await caller.list({ ...baseInput, departmentIds: [] });

    const findManyArg = mockPrisma.workOrderTicket.findMany.mock.calls[0][0];
    expect(JSON.stringify(findManyArg.where)).not.toContain("departments");
  });

  it("filters by assigneeIds using `assigneeId in [...]`", async () => {
    const caller = setup();
    emptyResults();

    await caller.list({ ...baseInput, assigneeIds: ["u1", "u2"] });

    const findManyArg = mockPrisma.workOrderTicket.findMany.mock.calls[0][0];
    expect(findManyArg.where.AND).toContainEqual({
      assigneeId: { in: ["u1", "u2"] },
    });
  });

  it("combines all filters with AND", async () => {
    const caller = setup();
    emptyResults();

    await caller.list({
      ...baseInput,
      departmentIds: ["d1"],
      assigneeIds: ["u1"],
    });

    const findManyArg = mockPrisma.workOrderTicket.findMany.mock.calls[0][0];
    const and = findManyArg.where.AND as Array<Record<string, unknown>>;
    expect(and).toEqual(
      expect.arrayContaining([
        { departments: { some: { id: { in: ["d1"] } } } },
        { assigneeId: { in: ["u1"] } },
      ]),
    );
  });

  it("forwards the linked-entity include shape to findMany", async () => {
    const caller = setup();
    emptyResults();

    await caller.list(baseInput);

    const findManyArg = mockPrisma.workOrderTicket.findMany.mock.calls[0][0];
    expect(findManyArg.include).toMatchObject({
      departments: expect.any(Object),
      assignee: expect.any(Object),
      assets: expect.any(Object),
      vulnerabilities: expect.any(Object),
      remediations: expect.any(Object),
    });
  });

  it("paginates results with the requested page and pageSize", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.count.mockResolvedValue(42);
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([]);

    const result = await caller.list({ ...baseInput, page: 3, pageSize: 10 });

    const findManyArg = mockPrisma.workOrderTicket.findMany.mock.calls[0][0];
    expect(findManyArg.skip).toBe(20);
    expect(findManyArg.take).toBe(10);
    expect(result.totalCount).toBe(42);
    expect(result.page).toBe(3);
    expect(result.pageSize).toBe(10);
    expect(result.totalPages).toBe(5);
  });

  it("applies a fuzzy search filter on summary and body", async () => {
    const caller = setup();
    emptyResults();

    await caller.list({ ...baseInput, search: "ICU" });

    const findManyArg = mockPrisma.workOrderTicket.findMany.mock.calls[0][0];
    expect(findManyArg.where.AND).toContainEqual({
      OR: [
        { summary: { contains: "ICU", mode: "insensitive" } },
        { body: { contains: "ICU", mode: "insensitive" } },
      ],
    });
  });

  it("throws UNAUTHORIZED when not authenticated", async () => {
    mockGetSession.mockResolvedValue(null);
    // biome-ignore lint/suspicious/noExplicitAny: stub req
    const caller = createCaller({ req: {} as any });

    await expect(caller.list(baseInput)).rejects.toThrow();
    expect(mockPrisma.workOrderTicket.findMany).not.toHaveBeenCalled();
  });
});

describe("trackingRouter.getMany", () => {
  it("flags unread comments when the latest comment is newer than seenAt", async () => {
    const caller = setup();
    const base = {
      _count: {
        comments: 1,
        issues: 0,
        vulnerabilities: 0,
        remediations: 0,
        advisories: 0,
        assets: 0,
      },
      vulnerabilities: [],
      assets: [],
      children: [],
    };
    mockPrisma.workOrderTicket.count.mockResolvedValue(2);
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      {
        id: "unread",
        ...base,
        lastCommentAt: new Date("2026-05-20T00:00:00Z"),
        seenBy: [{ seenAt: new Date("2026-05-10T00:00:00Z") }],
      },
      {
        id: "read",
        ...base,
        lastCommentAt: new Date("2026-05-05T00:00:00Z"),
        seenBy: [{ seenAt: new Date("2026-05-10T00:00:00Z") }],
      },
    ]);

    const result = await caller.getMany({
      page: 1,
      pageSize: 5,
      search: "",
      sort: "",
      lastUpdatedStartTime: "",
      lastUpdatedEndTime: "",
    });

    expect(result.items[0]).toMatchObject({
      id: "unread",
      hasUnreadComments: true,
    });
    expect(result.items[1]).toMatchObject({
      id: "read",
      hasUnreadComments: false,
    });
  });
});

describe("trackingRouter.getManyByAssetId", () => {
  it("returns open work orders linked through AssetTicket", async () => {
    const caller = setup();
    mockPrisma.asset.findUnique.mockResolvedValue({ id: "a1" });
    const ticket = {
      id: "direct",
      summary: "Ticket",
      body: null,
      status: "TO_DO",
      category: "OTHER",
      scheduledAt: null,
      departments: [],
      _count: { comments: 0 },
    };
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([ticket]);

    const result = await caller.getManyByAssetId({ assetId: "a1" });

    expect(result).toEqual([
      expect.objectContaining({ id: "direct", commentCount: 0 }),
    ]);
    expect(result[0]).not.toHaveProperty("_count");
    expect(mockPrisma.workOrderTicket.findMany.mock.calls[0][0].where).toEqual({
      isDraft: false,
      status: { not: "DONE" },
      ticket: { assetId: "a1" },
    });
  });

  it("throws NOT_FOUND for a missing asset", async () => {
    const caller = setup();
    mockPrisma.asset.findUnique.mockResolvedValue(null);

    await expect(
      caller.getManyByAssetId({ assetId: "missing" }),
    ).rejects.toThrow(/not found/i);
  });
});

describe("trackingRouter.getManyLinked", () => {
  const ticket = {
    id: "t1",
    summary: "Ticket",
    body: null,
    status: "DONE",
    category: "OTHER",
    scheduledAt: null,
    departments: [],
    _count: { comments: 2 },
  };

  it("pages the per-asset sub-tickets of an asset, finished work last", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.count.mockResolvedValue(1);
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([ticket]);

    const result = await caller.getManyLinked({ assetId: "a1", pageSize: 10 });

    expect(result.totalCount).toBe(1);
    expect(result.items).toEqual([
      expect.objectContaining({ id: "t1", commentCount: 2 }),
    ]);
    expect(result.items[0]).not.toHaveProperty("_count");
    const args = mockPrisma.workOrderTicket.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ isDraft: false, ticket: { assetId: "a1" } });
    expect(args.orderBy).toEqual([
      { status: "asc" },
      { updatedAt: "desc" },
      { id: "desc" },
    ]);
  });

  it("lists the top-level tickets that name a vulnerability or one of its issues", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.count.mockResolvedValue(0);
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([]);

    await caller.getManyLinked({ vulnerabilityId: "v1" });

    expect(mockPrisma.workOrderTicket.findMany.mock.calls[0][0].where).toEqual({
      isDraft: false,
      ticket: null,
      OR: [
        { vulnerabilities: { some: { id: "v1" } } },
        { issues: { some: { vulnerabilityId: "v1" } } },
      ],
    });
  });

  it("requires exactly one of assetId and vulnerabilityId", async () => {
    const caller = setup();

    await expect(caller.getManyLinked({})).rejects.toThrow(/exactly one/i);
    await expect(
      caller.getManyLinked({ assetId: "a1", vulnerabilityId: "v1" }),
    ).rejects.toThrow(/exactly one/i);
    expect(mockPrisma.workOrderTicket.findMany).not.toHaveBeenCalled();
  });
});

describe("trackingRouter.getOtherAssetWorkOrders", () => {
  const otherTicket = (
    id: string,
    scheduledAt: Date | null = null,
    summary = `Work order ${id}`,
  ) => ({
    id,
    summary,
    status: "TO_DO",
    scheduledAt,
    departments: [],
  });

  const child = (workOrderId: string, assetId: string) => ({
    id: `${workOrderId}-${assetId}`,
    status: "TO_DO" as const,
  });

  it("returns an empty list without querying when no assets are linked", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue({
      id: "t1",
      parentId: null,
      assets: [],
    });

    await expect(
      caller.getOtherAssetWorkOrders({ ticketId: "t1" }),
    ).resolves.toEqual([]);
    expect(mockPrisma.assetTicket.findMany).not.toHaveBeenCalled();
  });

  it("throws NOT_FOUND for a missing ticket", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(null);

    await expect(
      caller.getOtherAssetWorkOrders({ ticketId: "missing" }),
    ).rejects.toThrow(/not found/i);
  });

  it("de-duplicates a work order that touches two linked assets, with sorted assetIds", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue({
      id: "t1",
      parentId: null,
      assets: [{ assetId: "a1" }, { assetId: "a2" }],
    });
    // Reversed on purpose: the query has no orderBy, so row order is arbitrary.
    mockPrisma.assetTicket.findMany.mockResolvedValue([
      {
        assetId: "a2",
        ticket: child("w1", "a2"),
        parentTicket: otherTicket("w1"),
      },
      {
        assetId: "a1",
        ticket: child("w1", "a1"),
        parentTicket: otherTicket("w1"),
      },
    ]);

    const result = await caller.getOtherAssetWorkOrders({ ticketId: "t1" });

    expect(result).toHaveLength(1);
    expect(result[0]?.assetTickets).toEqual([
      { assetId: "a1", ticketId: "w1-a1", status: "TO_DO" },
      { assetId: "a2", ticketId: "w1-a2", status: "TO_DO" },
    ]);
  });

  it("carries each asset's own child ticket status, not the parent's", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue({
      id: "t1",
      parentId: null,
      assets: [{ assetId: "a1" }],
    });
    mockPrisma.assetTicket.findMany.mockResolvedValue([
      {
        assetId: "a1",
        ticket: { id: "w1-a1", status: "TO_DO" },
        parentTicket: { ...otherTicket("w1"), status: "IN_PROGRESS" },
      },
    ]);

    const result = await caller.getOtherAssetWorkOrders({ ticketId: "t1" });

    expect(result[0]?.status).toBe("IN_PROGRESS");
    expect(result[0]?.assetTickets[0]?.status).toBe("TO_DO");
  });

  it("excludes this ticket, its parent, its sub-tickets, drafts, Done parents, Done per-asset children, and child rows", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue({
      id: "child",
      parentId: "parent",
      assets: [{ assetId: "a1" }],
    });
    mockPrisma.assetTicket.findMany.mockResolvedValue([]);

    await caller.getOtherAssetWorkOrders({ ticketId: "child" });

    expect(mockPrisma.assetTicket.findMany.mock.calls[0][0].where).toEqual({
      assetId: { in: ["a1"] },
      ticket: { status: { not: "DONE" } },
      parentTicket: {
        id: { notIn: ["child", "parent"] },
        isDraft: false,
        status: { not: "DONE" },
        ticket: null,
        OR: [{ parentId: null }, { parentId: { not: "child" } }],
      },
    });
  });

  it("excludes only this ticket when it has no parent", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue({
      id: "t1",
      parentId: null,
      assets: [{ assetId: "a1" }],
    });
    mockPrisma.assetTicket.findMany.mockResolvedValue([]);

    await caller.getOtherAssetWorkOrders({ ticketId: "t1" });

    expect(
      mockPrisma.assetTicket.findMany.mock.calls[0][0].where.parentTicket.id,
    ).toEqual({ notIn: ["t1"] });
  });

  it("sorts soonest-scheduled first, with unscheduled work orders last", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue({
      id: "t1",
      parentId: null,
      assets: [{ assetId: "a1" }],
    });
    mockPrisma.assetTicket.findMany.mockResolvedValue([
      {
        assetId: "a1",
        ticket: child("late", "a1"),
        parentTicket: otherTicket("late", new Date("2026-09-02")),
      },
      {
        assetId: "a1",
        ticket: child("none", "a1"),
        parentTicket: otherTicket("none", null),
      },
      {
        assetId: "a1",
        ticket: child("early", "a1"),
        parentTicket: otherTicket("early", new Date("2026-08-08")),
      },
    ]);

    const result = await caller.getOtherAssetWorkOrders({ ticketId: "t1" });

    expect(result.map((w) => w.id)).toEqual(["early", "late", "none"]);
  });
});

describe("trackingRouter.getManyForLlm", () => {
  const row = (overrides: Record<string, unknown> = {}) => ({
    id: "wo_1",
    summary: "Patch EternalBlue",
    status: "IN_PROGRESS",
    category: "PATCH",
    notificationId: null,
    mitigationPlan: null,
    _count: { assets: 5, children: 5, comments: 0 },
    ...overrides,
  });

  const whereOf = () =>
    mockPrisma.workOrderTicket.findMany.mock.calls[0][0].where.AND;

  beforeEach(() => {
    mockPrisma.workOrderTicket.count.mockResolvedValue(1);
    mockPrisma.sourceRecordVulnerabilityMapping.findMany.mockResolvedValue([]);
  });

  it("excludes drafts, per-asset tickets, sub-tickets, and DONE by default", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([row()]);

    await caller.getManyForLlm({});

    expect(whereOf()).toContainEqual({
      isDraft: false,
      ticket: null,
      status: { not: "DONE" },
      parentId: null,
    });
  });

  it("lists a sub-ticket for a department only when its parent lacks it", async () => {
    // Otherwise the model sees the sub-ticket twice: as a row, and in its
    // parent's children.
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([]);

    await caller.getManyForLlm({ departmentId: "d1" });

    expect(whereOf()).toContainEqual({
      isDraft: false,
      ticket: null,
      status: { not: "DONE" },
      departments: { some: { id: "d1" } },
      OR: [
        { parentId: null },
        { parent: { departments: { none: { id: "d1" } } } },
      ],
    });
  });

  it("uses an explicit status filter instead of the default", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([]);

    await caller.getManyForLlm({ status: ["DONE"] });

    expect(whereOf()).toContainEqual({
      isDraft: false,
      ticket: null,
      status: { in: ["DONE"] },
      parentId: null,
    });
  });

  it("matches a notification directly, by plan, or by shared vulnerability", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([]);
    mockPrisma.sourceRecordVulnerabilityMapping.findMany.mockResolvedValue([
      { vulnerabilityId: "v1", confidence: "Matched" },
      { vulnerabilityId: "v2", confidence: null },
    ]);

    await caller.getManyForLlm({ notificationId: "n1" });

    expect(whereOf()).toContainEqual({
      OR: [
        { notificationId: "n1" },
        { mitigationPlan: { notificationId: "n1" } },
        { vulnerabilities: { some: { id: { in: ["v1", "v2"] } } } },
      ],
    });
    expect(
      mockPrisma.sourceRecordVulnerabilityMapping.findMany,
    ).toHaveBeenCalledWith({
      where: { sourceRecord: { links: { some: { notificationId: "n1" } } } },
      select: { vulnerabilityId: true, confidence: true },
    });
  });

  it("labels each row with how it relates to the notification", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      row({ id: "direct", notificationId: "n1" }),
      row({ id: "plan", mitigationPlan: { notificationId: "n1" } }),
      row({ id: "shared" }),
    ]);

    const result = await caller.getManyForLlm({ notificationId: "n1" });

    expect(
      result.items.map((i) => [i.id, "relation" in i ? i.relation : null]),
    ).toEqual([
      ["direct", "direct"],
      ["plan", "direct"],
      ["shared", "sharedVulnerability"],
    ]);
    expect(result.items[0]).not.toHaveProperty("notificationId");
    expect(result.items[0]).not.toHaveProperty("mitigationPlan");
  });

  it("omits relation when no notification was asked about", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([row()]);

    const result = await caller.getManyForLlm({});

    expect(result.items[0]).not.toHaveProperty("relation");
  });

  it("filters by vulnerability and asset", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([]);

    await caller.getManyForLlm({ vulnerabilityId: "v1", assetId: "a1" });

    expect(whereOf()).toEqual(
      expect.arrayContaining([
        { vulnerabilities: { some: { id: "v1" } } },
        { assets: { some: { assetId: "a1" } } },
      ]),
    );
  });
});

describe("trackingRouter.getOneForLlm", () => {
  it("flattens each asset with its per-asset status and external id", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue({
      id: "wo_1",
      summary: "Patch EternalBlue",
      _count: { assets: 25, children: 0, comments: 1 },
      assets: [
        {
          asset: { id: "a1", hostname: "pacs-01" },
          ticket: {
            status: "IN_PROGRESS",
            externalMapping: {
              externalId: "fleet-9",
              webUrl: null,
              integration: null,
            },
          },
        },
      ],
      comments: [{ body: "Started", createdAt: new Date(), author: null }],
    });

    const result = await caller.getOneForLlm({ id: "wo_1" });

    expect(result.assets).toEqual([
      {
        id: "a1",
        hostname: "pacs-01",
        status: "IN_PROGRESS",
        externalMapping: {
          externalId: "fleet-9",
          webUrl: null,
          integration: null,
        },
      },
    ]);
    expect(result.comments).toHaveLength(1);
  });

  it("throws NOT_FOUND for a missing ticket", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(null);

    await expect(caller.getOneForLlm({ id: "missing" })).rejects.toThrow(
      /not found/i,
    );
  });
});

describe("trackingRouter.markSeen", () => {
  it("upserts a TicketSeen row for (current user, ticket)", async () => {
    const caller = setup();
    mockPrisma.ticketSeen.upsert.mockResolvedValue({});

    await caller.markSeen({ ticketId: "t1" });

    expect(mockPrisma.ticketSeen.upsert).toHaveBeenCalledTimes(1);
    const arg = mockPrisma.ticketSeen.upsert.mock.calls[0][0];
    expect(arg.where).toEqual({
      userId_ticketId: { userId: FAKE_USER_ID, ticketId: "t1" },
    });
    expect(arg.create.seenAt).toBeInstanceOf(Date);
    expect(arg.update.seenAt).toBeInstanceOf(Date);
  });

  it("throws UNAUTHORIZED when not authenticated", async () => {
    mockGetSession.mockResolvedValue(null);
    // biome-ignore lint/suspicious/noExplicitAny: stub req
    const caller = createCaller({ req: {} as any });

    await expect(caller.markSeen({ ticketId: "t1" })).rejects.toThrow();
    expect(mockPrisma.ticketSeen.upsert).not.toHaveBeenCalled();
  });
});

describe("trackingRouter sort param", () => {
  const baseGetManyInput = {
    page: 1,
    pageSize: 5,
    search: "",
    sort: "",
    lastUpdatedStartTime: "",
    lastUpdatedEndTime: "",
  };

  const baseListInput = {
    page: 1,
    pageSize: 25,
    search: "",
    sort: "",
    lastUpdatedStartTime: "",
    lastUpdatedEndTime: "",
  };

  const emptyResults = () => {
    mockPrisma.workOrderTicket.count.mockResolvedValue(0);
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([]);
  };

  describe("getMany", () => {
    it("defaults to updatedAt desc when sort is empty", async () => {
      const caller = setup();
      emptyResults();
      await caller.getMany(baseGetManyInput);
      expect(
        mockPrisma.workOrderTicket.findMany.mock.calls[0][0].orderBy,
      ).toEqual([{ updatedAt: "desc" }]);
    });

    it("parses a single ascending field", async () => {
      const caller = setup();
      emptyResults();
      await caller.getMany({ ...baseGetManyInput, sort: "summary" });
      expect(
        mockPrisma.workOrderTicket.findMany.mock.calls[0][0].orderBy,
      ).toEqual([{ summary: "asc" }]);
    });

    it("treats a leading dash as descending", async () => {
      const caller = setup();
      emptyResults();
      await caller.getMany({ ...baseGetManyInput, sort: "-createdAt" });
      expect(
        mockPrisma.workOrderTicket.findMany.mock.calls[0][0].orderBy,
      ).toEqual([{ createdAt: "desc" }]);
    });

    it("parses multi-column sort preserving order", async () => {
      const caller = setup();
      emptyResults();
      await caller.getMany({
        ...baseGetManyInput,
        sort: "status,-updatedAt",
      });
      expect(
        mockPrisma.workOrderTicket.findMany.mock.calls[0][0].orderBy,
      ).toEqual([{ status: "asc" }, { updatedAt: "desc" }]);
    });

    it("drops fields that aren't on the whitelist", async () => {
      const caller = setup();
      emptyResults();
      await caller.getMany({
        ...baseGetManyInput,
        sort: "summary,assigneeName",
      });
      expect(
        mockPrisma.workOrderTicket.findMany.mock.calls[0][0].orderBy,
      ).toEqual([{ summary: "asc" }]);
    });

    it("falls back to the default when every requested field is invalid", async () => {
      const caller = setup();
      emptyResults();
      await caller.getMany({ ...baseGetManyInput, sort: "wholeNonsense" });
      expect(
        mockPrisma.workOrderTicket.findMany.mock.calls[0][0].orderBy,
      ).toEqual([{ updatedAt: "desc" }]);
    });

    it.each([
      ["scheduledAt", "asc"],
      ["-scheduledAt", "desc"],
    ])("puts unscheduled work orders last for %s", async (sort, direction) => {
      const caller = setup();
      emptyResults();
      await caller.getMany({ ...baseGetManyInput, sort });
      expect(
        mockPrisma.workOrderTicket.findMany.mock.calls[0][0].orderBy,
      ).toEqual([{ scheduledAt: { sort: direction, nulls: "last" } }]);
    });
  });

  describe("list", () => {
    it("forwards the parsed sort to findMany", async () => {
      const caller = setup();
      emptyResults();
      await caller.list({ ...baseListInput, sort: "-scheduledAt" });
      expect(
        mockPrisma.workOrderTicket.findMany.mock.calls[0][0].orderBy,
      ).toEqual([{ scheduledAt: { sort: "desc", nulls: "last" } }]);
    });

    it("defaults to updatedAt desc when sort is empty", async () => {
      const caller = setup();
      emptyResults();
      await caller.list(baseListInput);
      expect(
        mockPrisma.workOrderTicket.findMany.mock.calls[0][0].orderBy,
      ).toEqual([{ updatedAt: "desc" }]);
    });
  });
});

describe("trackingRouter.attachChild", () => {
  it("moves the child from its parent, with a PATCH of each parent's children", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique
      .mockResolvedValueOnce({ parentId: "p0", ticket: null })
      // p1 has no parent, so there is no cycle.
      .mockResolvedValueOnce({ parentId: null });

    await caller.attachChild({ parentId: "p1", childId: "c1" });

    expect(mockUpdateIgnoredFields).toHaveBeenCalledWith(
      mockPrisma,
      "WORK_ORDER",
      { id: "c1", parentId: "p0" },
      { parentId: "p1" },
    );
    // In id order, so two moves can't deadlock.
    expect(
      mockApplyObservation.mock.calls.map(([, params]) => [
        params.entityId,
        params.sets?.names,
      ]),
    ).toEqual([
      ["p0", ["children"]],
      ["p1", ["children"]],
    ]);
  });

  it("rejects self-attachment", async () => {
    const caller = setup();
    await expect(
      caller.attachChild({ parentId: "t1", childId: "t1" }),
    ).rejects.toThrow(/own sub-ticket/i);
    expect(mockPrisma.workOrderTicket.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.workOrderTicket.update).not.toHaveBeenCalled();
  });

  it("rejects attaching a ticket that's already someone's dedicated asset-ticket", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue({
      ticket: { id: "at-1" },
    });

    await expect(
      caller.attachChild({ parentId: "p1", childId: "c1" }),
    ).rejects.toThrow(/linked to an asset/i);
    expect(mockPrisma.workOrderTicket.update).not.toHaveBeenCalled();
  });

  it("rejects attaching an ancestor beneath its descendant", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique
      .mockResolvedValueOnce({ ticket: null })
      .mockResolvedValueOnce({ parentId: "ancestor" });

    await expect(
      caller.attachChild({ parentId: "descendant", childId: "ancestor" }),
    ).rejects.toThrow(/cycle/i);
    expect(mockPrisma.workOrderTicket.update).not.toHaveBeenCalled();
  });

  it("returns NOT_FOUND when the candidate child does not exist", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(null);

    await expect(
      caller.attachChild({ parentId: "p1", childId: "missing" }),
    ).rejects.toThrow(/not found/i);
    expect(mockPrisma.workOrderTicket.update).not.toHaveBeenCalled();
  });
});

describe("trackingRouter.detachChild", () => {
  it("clears parentId on the given ticket", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue({
      parentId: "p1",
      ticket: null,
    });

    await caller.detachChild({ ticketId: "c1" });

    expect(mockUpdateIgnoredFields).toHaveBeenCalledWith(
      mockPrisma,
      "WORK_ORDER",
      { id: "c1", parentId: "p1" },
      { parentId: null },
    );
  });

  it("rejects detaching a ticket that's a dedicated asset-ticket", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue({
      parentId: "p1",
      ticket: { id: "at-1" },
    });

    await expect(caller.detachChild({ ticketId: "c1" })).rejects.toThrow(
      /linked assets tab/i,
    );
    expect(mockPrisma.workOrderTicket.update).not.toHaveBeenCalled();
  });
});

describe("trackingRouter.listAttachableChildren", () => {
  it("excludes the parent itself and any ticket that's already a dedicated asset-ticket", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([]);

    await caller.listAttachableChildren({ parentId: "p1" });

    const arg = mockPrisma.workOrderTicket.findMany.mock.calls[0][0];
    expect(arg.where).toEqual({
      id: { not: "p1" },
      ticket: null,
      isDraft: false,
    });
    expect(arg.select.parent).toEqual({
      select: { id: true, summary: true },
    });
    expect(arg.take).toBe(100);
  });

  it("orders no-parent tickets first (alphabetically) then parented ones (alphabetically)", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      {
        id: "charlie",
        summary: "Charlie",
        status: "TO_DO",
        parent: { id: "p2", summary: "P2" },
      },
      {
        id: "delta",
        summary: "Delta",
        status: "TO_DO",
        parent: null,
      },
      {
        id: "alpha",
        summary: "Alpha",
        status: "TO_DO",
        parent: { id: "p2", summary: "P2" },
      },
      {
        id: "bravo",
        summary: "Bravo",
        status: "TO_DO",
        parent: null,
      },
    ]);

    const result = await caller.listAttachableChildren({ parentId: "p1" });

    expect(result.map((t) => t.id)).toEqual([
      // No parent, alphabetical
      "bravo",
      "delta",
      // Has parent, alphabetical
      "alpha",
      "charlie",
    ]);
  });
});

describe("trackingRouter.linkTicket", () => {
  const bothTickets = [
    { id: "b1", summary: "Ticket B", isDraft: false },
    { id: "a1", summary: "Ticket A", isDraft: false },
  ];

  it("stores the pair in canonical order with the reason", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue(bothTickets);
    mockPrisma.workOrderTicketLink.create.mockResolvedValue({ id: "link-1" });

    const result = await caller.linkTicket({
      ticketId: "b1",
      relatedTicketId: "a1",
      reason: "Same exposure",
    });

    expect(mockPrisma.workOrderTicketLink.create).toHaveBeenCalledWith({
      data: { ticketAId: "a1", ticketBId: "b1", reason: "Same exposure" },
      select: { id: true },
    });
    expect(result).toEqual({ linkId: "link-1", ticketIds: ["b1", "a1"] });
  });

  it("stores a null reason when none is given", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue(bothTickets);
    mockPrisma.workOrderTicketLink.create.mockResolvedValue({ id: "link-1" });

    await caller.linkTicket({ ticketId: "a1", relatedTicketId: "b1" });

    expect(
      mockPrisma.workOrderTicketLink.create.mock.calls[0][0].data.reason,
    ).toBeNull();
  });

  it("rejects linking a ticket to itself", async () => {
    const caller = setup();
    await expect(
      caller.linkTicket({ ticketId: "t1", relatedTicketId: "t1" }),
    ).rejects.toThrow(/related to itself/i);
    expect(mockPrisma.workOrderTicketLink.create).not.toHaveBeenCalled();
  });

  it("returns NOT_FOUND when either ticket is missing", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([bothTickets[0]]);

    await expect(
      caller.linkTicket({ ticketId: "b1", relatedTicketId: "missing" }),
    ).rejects.toThrow(/not found/i);
    expect(mockPrisma.workOrderTicketLink.create).not.toHaveBeenCalled();
  });

  it("rejects a link when either ticket is still a draft", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      bothTickets[0],
      { id: "a1", summary: "Ticket A", isDraft: true },
    ]);

    await expect(
      caller.linkTicket({ ticketId: "b1", relatedTicketId: "a1" }),
    ).rejects.toThrow(/draft/i);
    expect(mockPrisma.workOrderTicketLink.create).not.toHaveBeenCalled();
  });

  it("maps a unique violation to CONFLICT", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue(bothTickets);
    mockPrisma.workOrderTicketLink.create.mockRejectedValue({ code: "P2002" });

    await expect(
      caller.linkTicket({ ticketId: "a1", relatedTicketId: "b1" }),
    ).rejects.toThrow(/already linked/i);
  });
});

describe("trackingRouter.unlinkTicket", () => {
  it("deletes the link and returns both ticket ids", async () => {
    const caller = setup();
    mockPrisma.workOrderTicketLink.findUnique.mockResolvedValue({
      reason: null,
      ticketA: { id: "a1", summary: "Ticket A" },
      ticketB: { id: "b1", summary: "Ticket B" },
    });

    const result = await caller.unlinkTicket({ linkId: "link-1" });

    expect(mockPrisma.workOrderTicketLink.delete).toHaveBeenCalledWith({
      where: { id: "link-1" },
    });
    expect(result).toEqual({ linkId: "link-1", ticketIds: ["a1", "b1"] });
  });

  it("returns NOT_FOUND when the link does not exist", async () => {
    const caller = setup();
    mockPrisma.workOrderTicketLink.findUnique.mockResolvedValue(null);

    await expect(caller.unlinkTicket({ linkId: "missing" })).rejects.toThrow(
      /not found/i,
    );
    expect(mockPrisma.workOrderTicketLink.delete).not.toHaveBeenCalled();
  });
});

describe("trackingRouter.listLinkableTickets", () => {
  it("excludes self, drafts, asset-tickets, and tickets already linked on either side", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([]);

    await caller.listLinkableTickets({ ticketId: "t1" });

    const arg = mockPrisma.workOrderTicket.findMany.mock.calls[0][0];
    expect(arg.where).toEqual({
      id: { not: "t1" },
      ticket: null,
      isDraft: false,
      linksAsA: { none: { ticketBId: "t1" } },
      linksAsB: { none: { ticketAId: "t1" } },
    });
    expect(arg.take).toBe(100);
  });
});

describe("trackingRouter.attachAsset", () => {
  it("creates a dedicated child ticket + AssetTicket join row for the asset", async () => {
    const caller = setup();

    await caller.attachAsset({ ticketId: "t1", assetId: "a1" });

    expect(mockPrisma.workOrderTicket.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          parent: { connect: { id: "t1" } },
          ticket: { create: { assetId: "a1", parentTicketId: "t1" } },
        }),
      }),
    );
  });

  it("refuses a draft, which has no children until it is approved", async () => {
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue({ isDraft: true });

    await expect(
      setup().attachAsset({ ticketId: "t1", assetId: "a1" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mockPrisma.workOrderTicket.create).not.toHaveBeenCalled();
  });

  it("maps a lost create-race to CONFLICT instead of a raw 500", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.create.mockRejectedValueOnce({ code: "P2002" });

    await expect(
      caller.attachAsset({ ticketId: "t1", assetId: "a1" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("trackingRouter.detachAsset", () => {
  it("deletes the asset's dedicated child ticket, cascading the AssetTicket row", async () => {
    const caller = setup();
    mockPrisma.assetTicket.findUnique.mockResolvedValue({
      ticketId: "child-9",
      asset: { hostname: "host-9", ip: "10.0.0.9" },
    });

    await caller.detachAsset({ ticketId: "t1", assetId: "a1" });

    expect(mockPrisma.assetTicket.findUnique).toHaveBeenCalledWith({
      where: {
        parentTicketId_assetId: { parentTicketId: "t1", assetId: "a1" },
      },
      select: {
        ticketId: true,
        asset: { select: assetNameSelect },
      },
    });
    expect(mockPrisma.workOrderTicket.delete).toHaveBeenCalledWith({
      where: { id: "child-9" },
      select: { id: true },
    });
  });

  it("throws NOT_FOUND when the asset isn't linked to this ticket", async () => {
    const caller = setup();
    mockPrisma.assetTicket.findUnique.mockResolvedValue(null);

    await expect(
      caller.detachAsset({ ticketId: "t1", assetId: "a1" }),
    ).rejects.toThrow(/not linked/i);
    expect(mockPrisma.workOrderTicket.delete).not.toHaveBeenCalled();
  });
});

describe("trackingRouter.listAttachableAssets", () => {
  it("returns assets that are not already attached to this ticket", async () => {
    const caller = setup();
    mockPrisma.asset.findMany.mockResolvedValue([]);

    await caller.listAttachableAssets({ ticketId: "t1" });

    const arg = mockPrisma.asset.findMany.mock.calls[0][0];
    expect(arg.where).toEqual({
      assetTickets: { none: { parentTicketId: "t1" } },
    });
    expect(arg.take).toBe(100);
    expect(arg.orderBy).toEqual([{ hostname: "asc" }, { ip: "asc" }]);
  });

  it("searches every field the display name can use, so serial-named assets are reachable past the 100-row cap", async () => {
    const caller = setup();
    mockPrisma.asset.findMany.mockResolvedValue([]);

    await caller.listAttachableAssets({ ticketId: "t1", search: "63014" });

    const arg = mockPrisma.asset.findMany.mock.calls[0][0];
    const insensitive = { contains: "63014", mode: "insensitive" };
    expect(arg.where).toEqual({
      assetTickets: { none: { parentTicketId: "t1" } },
      OR: [
        { hostname: insensitive },
        { ip: insensitive },
        { serialNumber: insensitive },
        {
          product: { is: { deviceType: { is: { displayName: insensitive } } } },
        },
      ],
    });
  });
});

describe("linked-asset include and output schema", () => {
  const fieldsLinkedAssetSchemaRequires = [
    "id",
    "hostname",
    "ip",
    "serialNumber",
    "role",
  ];

  it("is selected by the list include — dropping one here makes every GET /work-orders response fail output validation", () => {
    expect(
      Object.keys(workOrderListInclude.assets.select.asset.select),
    ).toEqual(expect.arrayContaining(fieldsLinkedAssetSchemaRequires));
  });

  it("is selected by the detail include — dropping one here makes every GET /work-orders/{id} response fail output validation", () => {
    expect(Object.keys(ticketDetailInclude.assets.select.asset.select)).toEqual(
      expect.arrayContaining(fieldsLinkedAssetSchemaRequires),
    );
  });
});

describe("activity writes", () => {
  it("writes one STATUS_CHANGED activity row when status changes", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(
      makeUpdateBefore({ status: "TO_DO" }),
    );

    await caller.update({ id: "t1", status: "IN_PROGRESS" });

    expect(mockPrisma.ticketActivity.createMany).toHaveBeenCalledTimes(1);
    const [arg] = mockPrisma.ticketActivity.createMany.mock.calls[0];
    expect(arg.data).toEqual([
      expect.objectContaining({
        ticketId: "t1",
        userId: FAKE_USER_ID,
        type: "STATUS_CHANGED",
        data: { from: "TO_DO", to: "IN_PROGRESS" },
      }),
    ]);
  });

  it("writes nothing when the update is a no-op (status unchanged)", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(
      makeUpdateBefore({ status: "TO_DO" }),
    );

    await caller.update({ id: "t1", status: "TO_DO" });

    expect(mockPrisma.ticketActivity.createMany).not.toHaveBeenCalled();
  });

  it("writes one PRIORITY_CHANGED activity row when priority changes", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(
      makeUpdateBefore({ priority: "High" }),
    );

    await caller.update({ id: "t1", priority: "Critical" });

    expect(mockPrisma.ticketActivity.createMany).toHaveBeenCalledTimes(1);
    const [arg] = mockPrisma.ticketActivity.createMany.mock.calls[0];
    expect(arg.data).toEqual([
      expect.objectContaining({
        ticketId: "t1",
        userId: FAKE_USER_ID,
        type: "PRIORITY_CHANGED",
        data: { from: "High", to: "Critical" },
      }),
    ]);
  });

  it("writes one SCHEDULED_END_CHANGED row when only the end time changes", async () => {
    const start = new Date("2026-06-01T09:00:00Z");
    const end = new Date("2026-06-01T10:30:00Z");
    const later = new Date("2026-06-01T11:00:00Z");
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(
      makeUpdateBefore({ scheduledAt: start, scheduledEndTime: end }),
    );

    await setup().update({ id: "t1", scheduledEndTime: later });

    const [arg] = mockPrisma.ticketActivity.createMany.mock.calls[0];
    expect(arg.data).toEqual([
      expect.objectContaining({
        type: "SCHEDULED_END_CHANGED",
        data: { from: end, to: later },
      }),
    ]);
  });

  it("writes only SCHEDULED_AT_CHANGED when the end moves with the start", async () => {
    const start = new Date("2026-06-01T09:00:00Z");
    const end = new Date("2026-06-01T10:30:00Z");
    const newStart = new Date("2026-06-02T13:00:00Z");
    const newEnd = new Date("2026-06-02T14:30:00Z");
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(
      makeUpdateBefore({ scheduledAt: start, scheduledEndTime: end }),
    );

    await setup().update({
      id: "t1",
      scheduledAt: newStart,
      scheduledEndTime: newEnd,
    });

    const [arg] = mockPrisma.ticketActivity.createMany.mock.calls[0];
    expect(arg.data).toEqual([
      expect.objectContaining({
        type: "SCHEDULED_AT_CHANGED",
        data: { from: start, to: newStart },
      }),
    ]);
  });

  it("writes no SCHEDULED_END_CHANGED row when the end time is unchanged", async () => {
    const start = new Date("2026-06-01T09:00:00Z");
    const end = new Date("2026-06-01T10:30:00Z");
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(
      makeUpdateBefore({ scheduledAt: start, scheduledEndTime: end }),
    );

    await setup().update({ id: "t1", scheduledEndTime: new Date(end) });

    expect(mockPrisma.ticketActivity.createMany).not.toHaveBeenCalled();
  });

  it("records assignee changes with before/after user snapshots", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(
      makeUpdateBefore({
        assigneeId: "u1",
        assignee: { id: "u1", name: "Alice" },
      }),
    );
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: "u2",
      name: "Bob",
    });

    await caller.update({ id: "t1", assigneeId: "u2" });

    const [arg] = mockPrisma.ticketActivity.createMany.mock.calls[0];
    expect(arg.data[0]).toMatchObject({
      type: "ASSIGNEE_CHANGED",
      data: {
        from: { id: "u1", name: "Alice" },
        to: { id: "u2", name: "Bob" },
      },
    });
  });

  it("records department add/remove diffs", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(
      makeUpdateBefore({
        departments: [
          { id: "d-old", name: "Old", color: null },
          { id: "d-keep", name: "Keep", color: null },
        ],
      }),
    );
    mockPrisma.department.findMany.mockResolvedValueOnce([
      { id: "d-new", name: "New", color: "blue" },
    ]);

    await caller.update({
      id: "t1",
      departmentIds: ["d-keep", "d-new"],
    });

    const [arg] = mockPrisma.ticketActivity.createMany.mock.calls[0];
    expect(arg.data[0]).toMatchObject({
      type: "DEPARTMENTS_CHANGED",
      data: {
        added: [{ id: "d-new", name: "New", color: "blue" }],
        removed: [{ id: "d-old", name: "Old", color: null }],
      },
    });
  });

  it("records CHILD_ATTACHED with the child's summary snapshot", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findUnique
      .mockResolvedValueOnce({ parentId: null, ticket: null })
      .mockResolvedValueOnce({ parentId: null })
      .mockResolvedValueOnce({ id: "c1", summary: "Patch ICU pumps" });

    await caller.attachChild({ parentId: "p1", childId: "c1" });

    expect(mockPrisma.ticketActivity.create).toHaveBeenCalledWith({
      data: {
        ticketId: "p1",
        userId: FAKE_USER_ID,
        type: "CHILD_ATTACHED",
        data: { childId: "c1", childSummary: "Patch ICU pumps" },
      },
    });
  });

  it("records ASSET_ATTACHED with the asset's hostname snapshot", async () => {
    const caller = setup();
    mockPrisma.asset.findUniqueOrThrow.mockResolvedValueOnce({
      hostname: "host-icu-1",
      ip: "10.0.0.1",
    });

    await caller.attachAsset({ ticketId: "t1", assetId: "a1" });

    expect(mockPrisma.ticketActivity.create).toHaveBeenCalledWith({
      data: {
        ticketId: "t1",
        userId: FAKE_USER_ID,
        type: "ASSET_ATTACHED",
        data: { assetId: "a1", assetLabel: "host-icu-1" },
      },
    });
  });

  it("records ASSET_DETACHED falling back to IP when hostname is null", async () => {
    const caller = setup();
    mockPrisma.assetTicket.findUnique.mockResolvedValue({
      ticketId: "child-9",
      asset: { hostname: null, ip: "10.0.0.42" },
    });

    await caller.detachAsset({ ticketId: "t1", assetId: "a1" });

    expect(mockPrisma.ticketActivity.create).toHaveBeenCalledWith({
      data: {
        ticketId: "t1",
        userId: FAKE_USER_ID,
        type: "ASSET_DETACHED",
        data: { assetId: "a1", assetLabel: "10.0.0.42" },
      },
    });
  });

  it("records TICKET_LINKED on both tickets, each naming the other", async () => {
    const caller = setup();
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      { id: "a1", summary: "Ticket A", isDraft: false },
      { id: "b1", summary: "Ticket B", isDraft: false },
    ]);
    mockPrisma.workOrderTicketLink.create.mockResolvedValue({ id: "link-1" });

    await caller.linkTicket({
      ticketId: "a1",
      relatedTicketId: "b1",
      reason: "Same CVE",
    });

    expect(mockPrisma.ticketActivity.createMany).toHaveBeenCalledWith({
      data: [
        {
          ticketId: "a1",
          userId: FAKE_USER_ID,
          type: "TICKET_LINKED",
          data: {
            relatedTicketId: "b1",
            relatedTicketSummary: "Ticket B",
            reason: "Same CVE",
          },
        },
        {
          ticketId: "b1",
          userId: FAKE_USER_ID,
          type: "TICKET_LINKED",
          data: {
            relatedTicketId: "a1",
            relatedTicketSummary: "Ticket A",
            reason: "Same CVE",
          },
        },
      ],
    });
  });

  it("records TICKET_UNLINKED on both tickets", async () => {
    const caller = setup();
    mockPrisma.workOrderTicketLink.findUnique.mockResolvedValue({
      reason: null,
      ticketA: { id: "a1", summary: "Ticket A" },
      ticketB: { id: "b1", summary: "Ticket B" },
    });

    await caller.unlinkTicket({ linkId: "link-1" });

    expect(mockPrisma.ticketActivity.createMany).toHaveBeenCalledWith({
      data: [
        {
          ticketId: "a1",
          userId: FAKE_USER_ID,
          type: "TICKET_UNLINKED",
          data: {
            relatedTicketId: "b1",
            relatedTicketSummary: "Ticket B",
            reason: null,
          },
        },
        {
          ticketId: "b1",
          userId: FAKE_USER_ID,
          type: "TICKET_UNLINKED",
          data: {
            relatedTicketId: "a1",
            relatedTicketSummary: "Ticket A",
            reason: null,
          },
        },
      ],
    });
  });

  it("names the child ticket and the ASSET_ATTACHED row by serial number when the asset has no hostname or ip", async () => {
    const caller = setup();
    mockPrisma.asset.findUniqueOrThrow.mockResolvedValueOnce({
      id: "a1",
      hostname: null,
      ip: null,
      serialNumber: "63014",
      role: "Computed Tomography (CT)",
    });

    await caller.attachAsset({ ticketId: "t1", assetId: "a1" });

    expect(mockPrisma.workOrderTicket.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ summary: "Test ticket — 63014" }),
      }),
    );
    expect(mockPrisma.ticketActivity.create).toHaveBeenCalledWith({
      data: {
        ticketId: "t1",
        userId: FAKE_USER_ID,
        type: "ASSET_ATTACHED",
        data: { assetId: "a1", assetLabel: "63014" },
      },
    });
  });
});

describe("trackingRouter.approveWorkOrder", () => {
  const DRAFT = {
    id: "t-draft",
    isDraft: true,
    mitigationPlanId: null,
    targetIntegrationId: "int-fleet",
    platformPayload: { supportType: "technical" },
    submissionState: "PENDING",
  };

  const setup = () =>
    createCaller({
      auth: { user: { id: FAKE_USER_ID, name: "Test User" } },
    } as never);

  beforeEach(() => {
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue(DRAFT);
    mockPrisma.workOrderTicket.update.mockResolvedValue(DRAFT);
    mockPrisma.workOrderTicket.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.workOrderTicket.findUniqueOrThrow.mockResolvedValue(DRAFT);
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([{ id: "t-child" }]);
    mockValidatePayload.mockResolvedValue({ ok: true, payload: {} });
    mockDispatch.mockResolvedValue({ submissionState: "SUBMITTING" });
  });

  it("promotes the draft, then hands the filing to the submitter", async () => {
    const result = await setup().approveWorkOrder({ ticketId: "t-draft" });

    // Promoted before the job runs: a filing that fails must still leave a
    // tracked order. The per-asset children are promoted with the parent, each
    // with its own CREATE.
    const origin = { source: "AUTOMATION", actorUserId: FAKE_USER_ID };
    expect(mockPromoteDraft.mock.calls).toEqual([
      [mockPrisma, { ticketId: "t-draft", origin }],
      [mockPrisma, { ticketId: "t-child", origin }],
    ]);
    expect(mockPrisma.workOrderTicket.findMany).toHaveBeenCalledWith({
      where: { parentId: "t-draft", isDraft: true },
      select: { id: true },
    });
    expect(mockDispatch).toHaveBeenCalledWith("t-draft", FAKE_USER_ID);
    expect(result.submissionState).toBe("SUBMITTING");
  });

  it("tracks an order no platform manages, and sends nothing", async () => {
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue({
      ...DRAFT,
      targetIntegrationId: null,
      submissionState: "NONE",
    });

    const result = await setup().approveWorkOrder({ ticketId: "t-draft" });

    expect(result.submissionState).toBe("NONE");
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it("refuses a payload the platform no longer accepts", async () => {
    // The proposal was valid when drafted; the rules can move under it.
    mockValidatePayload.mockResolvedValue({
      ok: false,
      reason: "Siemens requires a phone call for a patient-safety issue.",
    });

    await expect(
      setup().approveWorkOrder({ ticketId: "t-draft" }),
    ).rejects.toThrow(/phone call/);
    // Still a draft, so the card can offer Approve again once it is corrected.
    expect(mockPromoteDraft).not.toHaveBeenCalled();
  });

  it("refuses a mitigation-plan ticket, which the plan's accept flow owns", async () => {
    mockPrisma.workOrderTicket.findUnique.mockResolvedValue({
      ...DRAFT,
      mitigationPlanId: "plan-1",
    });

    await expect(
      setup().approveWorkOrder({ ticketId: "t-draft" }),
    ).rejects.toThrow(/mitigation plan/);
    expect(mockPromoteDraft).not.toHaveBeenCalled();
  });

  // One approver is waiting on the answer, so a failure to queue is theirs to
  // see. The accepted-plan path swallows the same failure on purpose.
  it("reports a failure to queue the job", async () => {
    mockDispatch.mockResolvedValue({
      submissionState: "FAILED",
      error: "event bus unavailable",
    });

    await expect(
      setup().approveWorkOrder({ ticketId: "t-draft" }),
    ).rejects.toThrow(/event bus unavailable/);
  });

  // The claim race itself lives in dispatchSubmission now, and is covered by
  // "sends nothing when the claim is lost" in submit.test.ts. All this router
  // owes is to report back whatever state the dispatch settled on.
  it("reports the state a lost claim settled on", async () => {
    mockDispatch.mockResolvedValue({ submissionState: "SUBMITTED" });

    const result = await setup().approveWorkOrder({ ticketId: "t-draft" });

    expect(result.submissionState).toBe("SUBMITTED");
  });
});
