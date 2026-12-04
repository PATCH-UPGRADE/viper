// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma, mockGetSession, mockIsEnabled } = vi.hoisted(() => ({
  mockPrisma: {
    asset: { findMany: vi.fn() },
    deviceGroupMatching: { findMany: vi.fn() },
    issue: { findMany: vi.fn() },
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
import { assetsRouter } from "../routers";

const createCaller = createCallerFactory(assetsRouter);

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
});

// Only the workflow editor and the agent's workflow lookups use these two.
describe("assetsRouter — the workflow-only procedures follow the workflows flag", () => {
  it("with workflows off, getManyByWorkflow and getManyWithVulns return NOT_FOUND", async () => {
    mockIsEnabled.mockImplementation((key) => key !== "workflows");
    const caller = setup();

    await expect(
      caller.getManyByWorkflow({ id: "wf-1" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.getManyWithVulns({ assetIds: ["asset-1"] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mockPrisma.asset.findMany).not.toHaveBeenCalled();
  });
});
