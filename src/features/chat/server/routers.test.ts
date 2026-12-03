// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FeatureKey } from "@/config/features";

vi.mock("server-only", () => ({}));

const { mockPrisma, mockGetSession, mockIsEnabled } = vi.hoisted(() => ({
  mockPrisma: {
    chatThread: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
    },
    chatReport: { delete: vi.fn() },
    chatMessage: { findMany: vi.fn() },
    $transaction: vi.fn((ops: unknown[]) => Promise.all(ops)),
  },
  mockGetSession: vi.fn(),
  mockIsEnabled: vi.fn<(key: FeatureKey) => boolean>(),
}));

vi.mock("@/lib/db", () => ({ default: mockPrisma }));
vi.mock("@/lib/auth-utils", () => ({
  getSession: mockGetSession,
  verifyApiKey: vi.fn(),
}));
vi.mock("@/lib/features/server", () => ({ isEnabled: mockIsEnabled }));

import { createCallerFactory } from "@/trpc/init";
import { chatRouter } from "./routers";

const createCaller = createCallerFactory(chatRouter);
const FAKE_USER_ID = "user-test";

const setup = () => {
  mockGetSession.mockResolvedValue({
    user: { id: FAKE_USER_ID, email: "test@example.com" },
    session: { id: "s1", userId: FAKE_USER_ID },
  });
  // biome-ignore lint/suspicious/noExplicitAny: test stub for tRPC ctx
  return createCaller({ req: {} as any });
};

beforeEach(() => {
  vi.clearAllMocks();
  mockIsEnabled.mockImplementation(() => true);
});

// A fresh /reports thread has no ChatThread row yet — the dehydrated
// prefetch of these two queries must resolve gracefully, not reject.
describe("chatRouter — rowless threadId", () => {
  it("getUIMessages returns empty history instead of throwing", async () => {
    const caller = setup();
    mockPrisma.chatThread.findFirst.mockResolvedValue(null);

    await expect(
      caller.getUIMessages({ threadId: "no-such-thread" }),
    ).resolves.toEqual({ messages: [] });
    expect(mockPrisma.chatMessage.findMany).not.toHaveBeenCalled();
  });

  it("getReportThread returns null report instead of throwing", async () => {
    const caller = setup();
    mockPrisma.chatThread.findFirst.mockResolvedValue(null);

    await expect(
      caller.getReportThread({ threadId: "no-such-thread" }),
    ).resolves.toEqual({ report: null, title: null });
  });

  it("getReportThread unwraps the ChatReport relation's content and title", async () => {
    const caller = setup();
    mockPrisma.chatThread.findFirst.mockResolvedValue({
      report: { content: "# Report", title: "CT Scanner Report" },
    });

    await expect(caller.getReportThread({ threadId: "t1" })).resolves.toEqual({
      report: "# Report",
      title: "CT Scanner Report",
    });
  });
});

// The /reports sidebar lists every thread with a linked ChatReport, including
// blank ("") ones created up front by the "New" button. Prisma enforces the
// `reportId: { not: null }` filter, so the unit check is that it's passed.
describe("chatRouter — report thread list & creation", () => {
  it("getReportThreads filters on a linked report, not report content", async () => {
    const caller = setup();
    const row = (id: string, messages: number) => ({
      id,
      userId: FAKE_USER_ID,
      title: id,
      reportId: "report-1",
      createdAt: new Date(),
      updatedAt: new Date(),
      _count: { messages },
    });
    mockPrisma.chatThread.findMany.mockResolvedValue([
      row("blank", 0),
      row("written", 3),
    ]);

    const res = await caller.getReportThreads({ limit: 50 });

    expect(mockPrisma.chatThread.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: FAKE_USER_ID, reportId: { not: null } },
      }),
    );
    expect(res.threads.map((t) => t.id)).toEqual(["blank", "written"]);
  });

  it("deleteThread also deletes the thread's linked ChatReport", async () => {
    const caller = setup();
    mockPrisma.chatThread.findFirst.mockResolvedValue({ reportId: "rep-9" });

    await caller.deleteThread({ threadId: "t9" });

    expect(mockPrisma.chatThread.delete).toHaveBeenCalledWith({
      where: { id: "t9" },
    });
    expect(mockPrisma.chatReport.delete).toHaveBeenCalledWith({
      where: { id: "rep-9" },
    });
  });

  it("deleteThread skips the report delete when the thread has none", async () => {
    const caller = setup();
    mockPrisma.chatThread.findFirst.mockResolvedValue({ reportId: null });

    await caller.deleteThread({ threadId: "t10" });

    expect(mockPrisma.chatReport.delete).not.toHaveBeenCalled();
  });

  it("createReportThread creates the thread with a blank linked report", async () => {
    const caller = setup();
    mockPrisma.chatThread.create.mockResolvedValue({ id: "new-id" });

    await expect(
      caller.createReportThread({ threadId: "new-id" }),
    ).resolves.toEqual({ success: true });

    expect(mockPrisma.chatThread.create).toHaveBeenCalledWith({
      data: {
        id: "new-id",
        user: { connect: { id: FAKE_USER_ID } },
        report: { create: { content: "" } },
      },
    });
  });
});

describe("chatRouter — feature flags", () => {
  const NOT_FOUND = { code: "NOT_FOUND" };

  /** Turn off the listed flags; every other flag stays on. */
  const turnOff = (...off: FeatureKey[]) => {
    mockIsEnabled.mockImplementation((key) => !off.includes(key));
  };

  it("with chat off, every chat procedure returns NOT_FOUND without touching the database", async () => {
    turnOff("chat", "reports"); // reports requires chat, so a real deployment never has one without the other
    const caller = setup();

    await expect(caller.getManyThreads({ limit: 50 })).rejects.toMatchObject(
      NOT_FOUND,
    );
    await expect(
      caller.getReportThread({ threadId: "t1" }),
    ).rejects.toMatchObject(NOT_FOUND);
    await expect(
      caller.getUIMessages({ threadId: "t1" }),
    ).rejects.toMatchObject(NOT_FOUND);
    await expect(caller.deleteThread({ threadId: "t1" })).rejects.toMatchObject(
      NOT_FOUND,
    );

    expect(mockPrisma.chatThread.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.chatThread.findFirst).not.toHaveBeenCalled();
    expect(mockPrisma.chatThread.delete).not.toHaveBeenCalled();
  });

  it("with reports off, the /reports procedures return NOT_FOUND", async () => {
    turnOff("reports");
    const caller = setup();

    await expect(caller.getReportThreads({ limit: 50 })).rejects.toMatchObject(
      NOT_FOUND,
    );
    await expect(
      caller.createReportThread({ threadId: "new-id" }),
    ).rejects.toMatchObject(NOT_FOUND);

    expect(mockPrisma.chatThread.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.chatThread.create).not.toHaveBeenCalled();
  });

  // turn off reports on purpose as getReportThread is gated on chat, not reports, so it must keep working
  it("with reports off, chat keeps working, including getReportThread", async () => {
    turnOff("reports");
    const caller = setup();
    mockPrisma.chatThread.findMany.mockResolvedValue([]);
    mockPrisma.chatThread.findFirst.mockResolvedValue(null);

    await expect(caller.getManyThreads({ limit: 50 })).resolves.toEqual({
      threads: [],
      hasMore: false,
      total: 0,
    });
    await expect(caller.getReportThread({ threadId: "t1" })).resolves.toEqual({
      report: null,
      title: null,
    });
  });

  it("with reports on, the thread list still includes report threads", async () => {
    const caller = setup();
    mockPrisma.chatThread.findMany.mockResolvedValue([]);

    await caller.getManyThreads({ limit: 50 });

    expect(mockPrisma.chatThread.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: FAKE_USER_ID } }),
    );
  });

  it("with reports off, deleting a report thread returns NOT_FOUND and deletes nothing", async () => {
    turnOff("reports");
    const caller = setup();
    mockPrisma.chatThread.findFirst.mockResolvedValue({ reportId: "rep-9" });

    await expect(caller.deleteThread({ threadId: "t9" })).rejects.toMatchObject(
      NOT_FOUND,
    );

    expect(mockPrisma.chatThread.delete).not.toHaveBeenCalled();
    expect(mockPrisma.chatReport.delete).not.toHaveBeenCalled();
  });

  it("with reports off, deleting a plain chat thread still works", async () => {
    turnOff("reports");
    const caller = setup();
    mockPrisma.chatThread.findFirst.mockResolvedValue({ reportId: null });

    await expect(caller.deleteThread({ threadId: "t10" })).resolves.toEqual({
      success: true,
    });
  });
});
