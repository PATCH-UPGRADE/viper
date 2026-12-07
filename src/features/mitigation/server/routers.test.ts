// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma, mockGetSession, mockIsEnabled } = vi.hoisted(() => {
  const prisma = {
    mitigationPlan: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    workOrderTicket: {
      findMany: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    deviceGroupMatching: {
      findMany: vi.fn(),
    },
    asset: {
      findMany: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
    assetTicket: {
      findUnique: vi.fn(),
    },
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
    mockIsEnabled: vi.fn<(key: string) => boolean>(),
  };
});

vi.mock("@/lib/db", () => ({ default: mockPrisma }));

const { mockPromoteDraft, mockApplyObservation, mockUpdateIgnoredFields } =
  vi.hoisted(() => ({
    mockPromoteDraft: vi.fn(),
    // A PATCH only runs the callback that writes its sets.
    mockApplyObservation: vi.fn(
      // biome-ignore lint/suspicious/noExplicitAny: the callback gets the mock
      async (tx: any, params: { sets?: { write: (raw: any) => unknown } }) =>
        params.sets?.write(tx),
    ),
    mockUpdateIgnoredFields: vi.fn(async () => 1),
  }));

vi.mock("@/lib/provenance/write", () => ({
  promoteDraft: mockPromoteDraft,
  applyObservation: mockApplyObservation,
  updateIgnoredFields: mockUpdateIgnoredFields,
  createWithObservation: vi.fn(
    // biome-ignore lint/suspicious/noExplicitAny: the callback gets the mock
    async (tx: any, _params: unknown, create: (raw: any) => unknown) =>
      create(tx),
  ),
}));

vi.mock("@/lib/auth-utils", () => ({
  getSession: mockGetSession,
  verifyApiKey: vi.fn(),
}));

vi.mock("@/lib/features/server", () => ({ isEnabled: mockIsEnabled }));

const { mockGenerateBriefing } = vi.hoisted(() => ({
  mockGenerateBriefing: vi.fn(),
}));

// getBriefing's LLM call: with the flag off it must never be reached.
vi.mock("@/features/inbox/agent/briefing", () => ({
  generateBriefing: mockGenerateBriefing,
}));

const { mockValidatePayload, mockDispatch } = vi.hoisted(() => ({
  mockValidatePayload: vi.fn(),
  mockDispatch: vi.fn(),
}));

vi.mock("@/features/work-orders/server/payload", () => ({
  validatePlatformPayload: mockValidatePayload,
}));

vi.mock("@/features/work-orders/server/submit", () => ({
  dispatchSubmission: mockDispatch,
}));

import { createCallerFactory } from "@/trpc/init";
import { mitigationRouter } from "./routers";

const createCaller = createCallerFactory(mitigationRouter);

const FAKE_USER_ID = "user-test";
const PLAN_ID = "plan-1";
const NOTIFICATION_ID = "notif-1";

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

const makeEdit = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  summary: "Block TCP 32912 at the imaging VLAN boundary",
  body: "Update the boundary ACL on FW-IMG-201.",
  category: "NETWORK_REMEDIATION" as const,
  priority: "High" as const,
  departmentIds: ["dept-network"],
  assigneeId: "user-net",
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockIsEnabled.mockImplementation(() => true);
  mockPrisma.mitigationPlan.findUnique.mockResolvedValue({
    id: PLAN_ID,
    notificationId: NOTIFICATION_ID,
  });
  mockPrisma.mitigationPlan.findUniqueOrThrow.mockResolvedValue({
    id: PLAN_ID,
    workOrders: [],
  });
  mockPrisma.workOrderTicket.findMany.mockResolvedValue([]);
  mockPrisma.assetTicket.findUnique.mockResolvedValue(null);
  mockValidatePayload.mockResolvedValue({ ok: true, payload: {} });
  mockDispatch.mockResolvedValue({ submissionState: "SUBMITTING" });
});

describe("mitigationRouter.accept — filing", () => {
  /** A promoted draft, as the accept transaction reads it back. */
  const promoted = (id: string, targetIntegrationId: string | null) => ({
    id,
    targetIntegrationId,
    deviceGroups: [],
  });

  it("files the work orders a platform manages", async () => {
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      promoted("t-fleet", "int-fleet"),
    ]);
    mockPrisma.workOrderTicket.findUniqueOrThrow.mockResolvedValue({
      targetIntegrationId: "int-fleet",
      platformPayload: {},
    });

    await setup().accept({ planId: PLAN_ID });

    expect(mockDispatch).toHaveBeenCalledWith("t-fleet", FAKE_USER_ID);
  });

  it("sends nothing for a work order VIPER tracks alone", async () => {
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      promoted("t-viper", null),
    ]);

    await setup().accept({ planId: PLAN_ID });

    expect(mockDispatch).not.toHaveBeenCalled();
  });

  // A plan is accepted as a whole. One device's platform problem must not stop
  // the other work orders from being created, so the ticket falls back to what
  // VIPER can always do — track it, and record why it went no further.
  it("keeps accepting when a payload no longer fits its platform", async () => {
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      promoted("t-stale", "int-fleet"),
    ]);
    mockPrisma.workOrderTicket.findUniqueOrThrow.mockResolvedValue({
      targetIntegrationId: "int-fleet",
      platformPayload: {},
    });
    mockValidatePayload.mockResolvedValue({
      ok: false,
      reason: "That asset has no equipment key.",
    });

    await expect(setup().accept({ planId: PLAN_ID })).resolves.toBeDefined();

    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockUpdateIgnoredFields).toHaveBeenLastCalledWith(
      mockPrisma,
      "WORK_ORDER",
      { id: "t-stale" },
      expect.objectContaining({
        targetIntegrationId: null,
        submissionError: "That asset has no equipment key.",
      }),
    );
  });

  // The claim is taken and the event queued outside the transaction. An event
  // sent inside one that later rolls back files a vendor order for a ticket
  // that does not exist, and nothing would ever recall it.
  it("files only after the transaction commits", async () => {
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      promoted("t-fleet", "int-fleet"),
    ]);
    mockPrisma.workOrderTicket.findUniqueOrThrow.mockResolvedValue({
      targetIntegrationId: "int-fleet",
      platformPayload: {},
    });
    let committed = false;
    mockPrisma.$transaction.mockImplementation(
      // biome-ignore lint/suspicious/noExplicitAny: callback shape varies
      async (cb: (tx: any) => Promise<unknown>) => {
        const result = await cb(mockPrisma);
        committed = true;
        return result;
      },
    );
    mockDispatch.mockImplementation(async () => {
      expect(committed).toBe(true);
      return { submissionState: "SUBMITTING" };
    });

    await setup().accept({ planId: PLAN_ID });

    expect(mockDispatch).toHaveBeenCalled();
  });

  // Accepting is what the user asked for. A queue that is down is worth logging,
  // not worth losing their decision over.
  it("still accepts when the job cannot be queued", async () => {
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      promoted("t-fleet", "int-fleet"),
    ]);
    mockPrisma.workOrderTicket.findUniqueOrThrow.mockResolvedValue({
      targetIntegrationId: "int-fleet",
      platformPayload: {},
    });
    mockDispatch.mockResolvedValue({
      submissionState: "FAILED",
      error: "event bus unavailable",
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(setup().accept({ planId: PLAN_ID })).resolves.toBeDefined();

    logged.mockRestore();
  });
});

describe("mitigationRouter.accept", () => {
  it("throws NOT_FOUND when the plan does not exist", async () => {
    mockPrisma.mitigationPlan.findUnique.mockResolvedValue(null);
    const caller = setup();

    await expect(caller.accept({ planId: PLAN_ID })).rejects.toThrow(
      "Plan not found",
    );
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("marks the plan accepted and promotes its drafts to real tickets", async () => {
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      { id: "wo-1", deviceGroups: [] },
    ]);
    const caller = setup();

    await caller.accept({ planId: PLAN_ID });

    // Every other plan on the notification loses its accepted flag first.
    expect(mockPrisma.mitigationPlan.updateMany).toHaveBeenCalledWith({
      where: { notificationId: NOTIFICATION_ID },
      data: { isAccepted: false },
    });
    expect(mockPrisma.mitigationPlan.update).toHaveBeenCalledWith({
      where: { id: PLAN_ID },
      data: { isAccepted: true },
    });
    // Losing plans go back to drafts; this plan's become real tickets.
    expect(mockUpdateIgnoredFields).toHaveBeenCalledWith(
      mockPrisma,
      "WORK_ORDER",
      { notificationId: NOTIFICATION_ID, mitigationPlanId: { not: PLAN_ID } },
      { isDraft: true },
    );
    expect(mockPromoteDraft).toHaveBeenCalledExactlyOnceWith(mockPrisma, {
      ticketId: "wo-1",
      origin: { source: "AUTOMATION", actorUserId: FAKE_USER_ID },
    });
  });

  it("only re-matches assets for tickets this plan hasn't already promoted", async () => {
    const caller = setup();

    await caller.accept({ planId: PLAN_ID });

    // A repeated accept call on the same plan must not re-run asset matching
    // (and re-record ASSET_ATTACHED activity) for tickets an earlier call
    // already promoted — isDraft: true excludes those.
    expect(mockPrisma.workOrderTicket.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { mitigationPlanId: PLAN_ID, isDraft: true },
      }),
    );
  });

  // The CREATE holds the draft as it was proposed, so the edits come after it.
  it("promotes the drafts before it applies the user's edits", async () => {
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      { id: "wo-1", deviceGroups: [] },
      { id: "wo-2", deviceGroups: [] },
    ]);
    const caller = setup();

    await caller.accept({
      planId: PLAN_ID,
      edits: [makeEdit("wo-1"), makeEdit("wo-2", { assigneeId: null })],
    });

    // The person's PATCH, with the departments written through its sets.
    expect(mockApplyObservation).toHaveBeenCalledWith(mockPrisma, {
      entityType: "WORK_ORDER",
      entityId: "wo-1",
      kind: "PATCH",
      origin: { source: "MANUAL", actorUserId: FAKE_USER_ID },
      fields: {
        summary: "Block TCP 32912 at the imaging VLAN boundary",
        body: "Update the boundary ACL on FW-IMG-201.",
        category: "NETWORK_REMEDIATION",
        priority: "High",
        assigneeId: "user-net",
      },
      sets: expect.objectContaining({ names: ["departments"] }),
    });
    expect(mockPrisma.workOrderTicket.update).toHaveBeenCalledWith({
      where: { id: "wo-1" },
      data: { departments: { set: [{ id: "dept-network" }] } },
      select: { id: true },
    });
    expect(mockPromoteDraft.mock.invocationCallOrder.at(-1)).toBeLessThan(
      mockApplyObservation.mock.invocationCallOrder[0],
    );
  });

  it("rejects edits for work orders that belong to another plan", async () => {
    // Only one of the two ids is owned by this plan.
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([{ id: "wo-1" }]);
    const caller = setup();

    await expect(
      caller.accept({
        planId: PLAN_ID,
        edits: [makeEdit("wo-1"), makeEdit("wo-other")],
      }),
    ).rejects.toThrow("Edited work order does not belong to this plan");

    expect(mockPrisma.workOrderTicket.update).not.toHaveBeenCalled();
    expect(mockPrisma.mitigationPlan.update).not.toHaveBeenCalled();
  });

  const prismaError = (code: string) =>
    Object.assign(new Error(`Prisma ${code}`), { code });

  it.each([
    ["an assignee", "P2003"],
    ["a department", "P2025"],
  ])("rejects an edit naming %s that does not exist", async (_, code) => {
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      { id: "wo-1", deviceGroups: [] },
    ]);
    mockApplyObservation.mockRejectedValueOnce(prismaError(code));

    await expect(
      setup().accept({ planId: PLAN_ID, edits: [makeEdit("wo-1")] }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "An assignee or department does not exist",
    });
  });

  // Only the edit's write is about an assignee or a department. A plan deleted
  // mid-accept is a different error.
  it("does not blame the edits for a record-not-found elsewhere", async () => {
    mockPrisma.mitigationPlan.update.mockRejectedValueOnce(
      prismaError("P2025"),
    );

    await expect(setup().accept({ planId: PLAN_ID })).rejects.toThrow(
      "Prisma P2025",
    );
  });

  it("resolves matched assets for a device-group-linked ticket and spawns per-asset children", async () => {
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      { id: "wo-dg", deviceGroups: [{ deviceGroupMatchingId: "dgm-1" }] },
    ]);
    mockPrisma.deviceGroupMatching.findMany.mockResolvedValue([
      {
        manufacturerId: "manufacturer-icu",
        productId: "product-plum",
        versionId: null,
        versionRange: null,
      },
    ]);
    mockPrisma.asset.findMany.mockResolvedValue([
      {
        id: "asset-1",
        manufacturerId: "manufacturer-icu",
        productId: "product-plum",
        versionId: null,
        version: null,
      },
      {
        id: "asset-2",
        manufacturerId: "manufacturer-other",
        productId: null,
        versionId: null,
        version: null,
      },
    ]);
    mockPrisma.workOrderTicket.findUniqueOrThrow.mockResolvedValue({
      summary: "Patch ICU pumps",
      body: null,
      category: "PATCH",
      priority: "Unsorted",
      creatorId: FAKE_USER_ID,
      scheduledAt: null,
      sourceLabel: null,
    });
    mockPrisma.asset.findUniqueOrThrow.mockResolvedValue({
      hostname: "host-icu-1",
      ip: "10.0.0.1",
    });
    mockPrisma.workOrderTicket.create.mockResolvedValue({ id: "child-1" });
    const caller = setup();

    await caller.accept({ planId: PLAN_ID });

    expect(mockPrisma.deviceGroupMatching.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ["dgm-1"] } } }),
    );
    expect(mockPrisma.workOrderTicket.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.workOrderTicket.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          ticket: { create: { assetId: "asset-1", parentTicketId: "wo-dg" } },
        }),
      }),
    );
  });

  it("creates one child ticket for an asset matched by more than one deviceGroupMatchingId", async () => {
    mockPrisma.workOrderTicket.findMany.mockResolvedValue([
      {
        id: "wo-dg",
        deviceGroups: [
          { deviceGroupMatchingId: "dgm-specific" },
          { deviceGroupMatchingId: "dgm-wildcard" },
        ],
      },
    ]);
    // A specific manufacturer+product matching and a wildcard
    // manufacturer-only matching that both apply to the same asset below.
    mockPrisma.deviceGroupMatching.findMany.mockResolvedValue([
      {
        manufacturerId: "manufacturer-icu",
        productId: "product-plum",
        versionId: null,
        versionRange: null,
      },
      {
        manufacturerId: "manufacturer-icu",
        productId: null,
        versionId: null,
        versionRange: null,
      },
    ]);
    // A real findMany can't return the same row twice, but this exercises
    // the attachedAssetIds guard directly rather than relying on that.
    const sameAsset = {
      id: "asset-1",
      manufacturerId: "manufacturer-icu",
      productId: "product-plum",
      versionId: null,
      version: null,
    };
    mockPrisma.asset.findMany.mockResolvedValue([sameAsset, sameAsset]);
    mockPrisma.workOrderTicket.findUniqueOrThrow.mockResolvedValue({
      summary: "Patch ICU pumps",
      body: null,
      category: "PATCH",
      priority: "Unsorted",
      creatorId: FAKE_USER_ID,
      scheduledAt: null,
      sourceLabel: null,
    });
    mockPrisma.asset.findUniqueOrThrow.mockResolvedValue({
      hostname: "host-icu-1",
      ip: "10.0.0.1",
    });
    mockPrisma.workOrderTicket.create.mockResolvedValue({ id: "child-1" });
    const caller = setup();

    await caller.accept({ planId: PLAN_ID });

    expect(mockPrisma.workOrderTicket.create).toHaveBeenCalledTimes(1);
  });
});

describe("mitigationRouter.getForNotification", () => {
  it("returns the notification's plans in order", async () => {
    mockPrisma.mitigationPlan.findMany.mockResolvedValue([]);
    const caller = setup();

    await caller.getForNotification({ notificationId: NOTIFICATION_ID });

    expect(mockPrisma.mitigationPlan.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { notificationId: NOTIFICATION_ID },
        orderBy: { order: "asc" },
      }),
    );
  });
});
describe("mitigationRouter — inbox.mitigation flag", () => {
  const NOT_FOUND = { code: "NOT_FOUND" };

  it("with inbox.mitigation off, every procedure returns NOT_FOUND without touching the database", async () => {
    mockIsEnabled.mockImplementation((key) => key !== "inbox.mitigation");
    const caller = setup();

    await expect(
      caller.getForNotification({ notificationId: NOTIFICATION_ID }),
    ).rejects.toMatchObject(NOT_FOUND);
    await expect(caller.accept({ planId: PLAN_ID })).rejects.toMatchObject(
      NOT_FOUND,
    );
    await expect(caller.getBriefing({ planId: PLAN_ID })).rejects.toMatchObject(
      NOT_FOUND,
    );
    await expect(
      caller.updateBriefing({
        planId: PLAN_ID,
        audience: "ciso",
        content: "Edited",
      }),
    ).rejects.toMatchObject(NOT_FOUND);

    expect(mockPrisma.mitigationPlan.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.mitigationPlan.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    // No paid LLM call for a briefing, and no work orders filed.
    expect(mockGenerateBriefing).not.toHaveBeenCalled();
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it("with inbox.mitigation on, getForNotification works as before", async () => {
    mockPrisma.mitigationPlan.findMany.mockResolvedValue([]);
    const caller = setup();

    await expect(
      caller.getForNotification({ notificationId: NOTIFICATION_ID }),
    ).resolves.toEqual([]);
    expect(mockIsEnabled).toHaveBeenCalledWith("inbox.mitigation");
  });
});
