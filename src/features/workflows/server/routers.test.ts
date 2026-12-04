// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma, mockGetSession, mockIsEnabled } = vi.hoisted(() => ({
  mockPrisma: {
    workflow: {
      count: vi.fn(),
      create: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
    },
  },
  mockGetSession: vi.fn(),
  mockIsEnabled: vi.fn<(key: string) => boolean>(),
}));

vi.mock("@/lib/db", () => ({ default: mockPrisma }));
vi.mock("@/lib/auth-utils", () => ({
  getSession: mockGetSession,
  verifyApiKey: vi.fn(),
}));
vi.mock("@/lib/features/server", () => ({ isEnabled: mockIsEnabled }));

import { createCallerFactory } from "@/trpc/init";
import { workflowsRouter } from "./routers";

const createCaller = createCallerFactory(workflowsRouter);
const NOT_FOUND = { code: "NOT_FOUND" };

const setup = () => {
  mockGetSession.mockResolvedValue({
    user: { id: "user-test", email: "test@example.com" },
    session: { id: "s1", userId: "user-test" },
  });
  // biome-ignore lint/suspicious/noExplicitAny: test stub for tRPC ctx
  return createCaller({ req: {} as any });
};

beforeEach(() => {
  vi.clearAllMocks();
  mockIsEnabled.mockImplementation(() => true);
});

describe("workflowsRouter — workflows flag", () => {
  it("with workflows off, every kind of call returns NOT_FOUND without touching the database", async () => {
    mockIsEnabled.mockImplementation((key) => key !== "workflows");
    const caller = setup();

    await expect(caller.getMany({})).rejects.toMatchObject(NOT_FOUND);
    await expect(caller.getOne({ id: "wf-1" })).rejects.toMatchObject(
      NOT_FOUND,
    );
    await expect(caller.getManyForLlm({})).rejects.toMatchObject(NOT_FOUND);
    await expect(
      caller.getManyByAsset({ id: "asset-1" }),
    ).rejects.toMatchObject(NOT_FOUND);
    await expect(caller.create()).rejects.toMatchObject(NOT_FOUND);

    expect(mockPrisma.workflow.count).not.toHaveBeenCalled();
    expect(mockPrisma.workflow.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.workflow.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.workflow.create).not.toHaveBeenCalled();
  });

  it("with workflows on, getMany works as before", async () => {
    const caller = setup();
    mockPrisma.workflow.count.mockResolvedValue(0);
    mockPrisma.workflow.findMany.mockResolvedValue([]);

    const result = await caller.getMany({});

    expect(result.items).toEqual([]);
    expect(mockIsEnabled).toHaveBeenCalledWith("workflows");
  });
});
