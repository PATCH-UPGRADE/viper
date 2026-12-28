// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    question: { findUniqueOrThrow: vi.fn(), count: vi.fn() },
    issue: { findUniqueOrThrow: vi.fn() },
    sourceRecord: { findFirst: vi.fn() },
  },
}));
vi.mock("@/lib/db", () => ({ default: mockPrisma }));

const { mockIsEnabled } = vi.hoisted(() => ({
  mockIsEnabled: vi.fn<(key: string) => boolean>(),
}));
vi.mock("@/lib/features/server", () => ({ isEnabled: mockIsEnabled }));

// The Inngest client pulls in the whole event-schema graph; the function under
// test only needs `createFunction` to hand back its handler.
vi.mock("../../client", () => ({
  inngest: {
    createFunction: (
      _config: unknown,
      _trigger: unknown,
      // biome-ignore lint/suspicious/noExplicitAny: the handler is what we exercise
      handler: any,
    ) => handler,
  },
}));

const {
  mockGatherVexContext,
  mockSortVulnerabilities,
  mockApplyVex,
  mockTriage,
  mockPersistTriage,
  mockFollowUp,
} = vi.hoisted(() => ({
  mockGatherVexContext: vi.fn(),
  mockSortVulnerabilities: vi.fn(),
  mockApplyVex: vi.fn(),
  mockTriage: vi.fn(),
  mockPersistTriage: vi.fn(),
  mockFollowUp: vi.fn(),
}));
vi.mock("@/features/inbox/agent/vex/context", () => ({
  gatherVexContextForIssue: mockGatherVexContext,
}));
vi.mock("@/features/inbox/agent/vex", () => ({
  sortVulnerabilities: mockSortVulnerabilities,
}));
vi.mock("@/features/inbox/agent/vex/process_output", () => ({
  applyVexDeterminations: mockApplyVex,
}));
vi.mock("@/features/inbox/agent/triage", () => ({
  triageNotification: mockTriage,
}));
vi.mock("@/features/inbox/agent/triage/persist", () => ({
  persistTriageResult: mockPersistTriage,
}));
vi.mock("@/features/inbox/agent/question", () => ({
  generateFollowUpQuestion: mockFollowUp,
}));

const { reevaluateIssueOnAnswer } = await import(
  "../reevaluate-issue-on-answer"
);

// A fake `step` that runs everything inline and records what each step returned.
const stepResults = new Map<string, unknown>();
// biome-ignore lint/suspicious/noExplicitAny: Inngest's step tools are stubbed
const step: any = {
  run: async <T>(id: string, fn: () => Promise<T>) => {
    const result = await fn();
    stepResults.set(id, result);
    return result;
  },
};

const run = () =>
  // biome-ignore lint/suspicious/noExplicitAny: the handler takes Inngest's full ctx
  (reevaluateIssueOnAnswer as any)({
    event: { data: { issueId: "issue-1", questionId: "q-1" } },
    step,
  });

const vexContext = { issueId: "issue-1" };

beforeEach(() => {
  vi.clearAllMocks();
  stepResults.clear();
  mockIsEnabled.mockImplementation(() => true);
  mockPrisma.question.findUniqueOrThrow.mockResolvedValue({
    id: "q-1",
    notificationId: "notif-1",
    status: "ANSWERED",
    title: "Is the pump on the clinical VLAN?",
    reasonWhy: "Exposure depends on the network segment",
    answer: "No, it is isolated",
  });
  mockPrisma.question.count.mockResolvedValue(1);
  mockPrisma.issue.findUniqueOrThrow.mockResolvedValue({
    id: "issue-1",
    status: "NOT_AFFECTED",
    affected: { status: "UNDER_INVESTIGATION" },
  });
  mockPrisma.sourceRecord.findFirst.mockResolvedValue({ id: "src-1" });
  mockGatherVexContext.mockResolvedValue(vexContext);
  mockSortVulnerabilities.mockResolvedValue({ determinations: [] });
  mockTriage.mockResolvedValue({ priority: "Monitor" });
});

describe("an answer that settles the issue", () => {
  it("re-sorts the issue, then re-triages its notification", async () => {
    await run();

    expect(mockApplyVex).toHaveBeenCalledWith(vexContext, {
      determinations: [],
    });
    expect(mockTriage).toHaveBeenCalledWith("src-1", "notif-1");
    expect(mockPersistTriage).toHaveBeenCalledWith("notif-1", {
      priority: "Monitor",
    });
    expect(mockFollowUp).not.toHaveBeenCalled();
  });

  it("with inbox.triage off, still re-sorts the issue but doesn't re-triage", async () => {
    mockIsEnabled.mockImplementation((key) => key !== "inbox.triage");

    await run();

    // The VEX re-sort isn't triage, so it still runs.
    expect(mockApplyVex).toHaveBeenCalled();
    expect(stepResults.get("retriage-notification")).toEqual({
      skipped: "feature-disabled",
    });
    expect(mockPrisma.sourceRecord.findFirst).not.toHaveBeenCalled();
    expect(mockTriage).not.toHaveBeenCalled();
    expect(mockPersistTriage).not.toHaveBeenCalled();
  });
});

describe("an answer that leaves the issue under investigation", () => {
  beforeEach(() => {
    mockPrisma.issue.findUniqueOrThrow.mockResolvedValue({
      id: "issue-1",
      status: null,
      affected: { status: "UNDER_INVESTIGATION" },
    });
  });

  it("asks a follow-up question and doesn't re-triage", async () => {
    await run();

    expect(mockFollowUp).toHaveBeenCalledWith("issue-1", "q-1");
    expect(stepResults.has("retriage-notification")).toBe(false);
    expect(mockTriage).not.toHaveBeenCalled();
  });

  it("with inbox.triage off, still asks the follow-up question", async () => {
    mockIsEnabled.mockImplementation((key) => key !== "inbox.triage");

    await run();

    // Questions aren't triage.
    expect(mockFollowUp).toHaveBeenCalledWith("issue-1", "q-1");
  });
});
