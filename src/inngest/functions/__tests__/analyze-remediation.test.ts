// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma, writes } = vi.hoisted(() => {
  const writes: string[] = [];
  const mockPrisma = {
    remediation: { findUnique: vi.fn() },
    sourceRecord: { findUnique: vi.fn(), create: vi.fn() },
    notification: { create: vi.fn() },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn(mockPrisma),
    ),
  };
  return { mockPrisma, writes };
});
vi.mock("@/lib/db", () => ({ default: mockPrisma }));
const { mockIsEnabled } = vi.hoisted(() => ({
  mockIsEnabled: vi.fn<(key: string) => boolean>(),
}));
vi.mock("@/lib/features/server", () => ({ isEnabled: mockIsEnabled }));

// The provenance rows are tested in write.test.ts. Here a create only runs its
// callback.
vi.mock("@/lib/provenance/write", () => ({
  createWithObservation: vi.fn(
    // biome-ignore lint/suspicious/noExplicitAny: the callback gets the mock
    async (tx: any, _params: unknown, create: (raw: any) => unknown) =>
      create(tx),
  ),
}));
vi.mock("@/lib/automation-user", () => ({
  getAutomationUser: async () => ({ id: "auto" }),
}));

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

const { mockVex, mockTriage, mockPersistTriage, mockMitigation, mockQuestion } =
  vi.hoisted(() => ({
    mockVex: vi.fn(),
    mockTriage: vi.fn(),
    mockPersistTriage: vi.fn(),
    mockMitigation: vi.fn(),
    mockQuestion: vi.fn(),
  }));
vi.mock("@/features/inbox/agent/vex", () => ({
  sortNotificationVulnerabilities: mockVex,
}));
vi.mock("@/features/inbox/agent/triage", () => ({
  triageNotification: mockTriage,
}));
vi.mock("@/features/inbox/agent/triage/persist", () => ({
  persistTriageResult: mockPersistTriage,
}));
vi.mock("@/features/inbox/agent/mitigation/persist", () => ({
  persistMitigationPlans: mockMitigation,
}));
vi.mock("@/features/inbox/agent/question", () => ({
  generateQuestionForNotification: mockQuestion,
}));

const { mockMarkInventoryMatch } = vi.hoisted(() => ({
  mockMarkInventoryMatch:
    vi.fn<(sourceRecordId: string, client?: unknown) => Promise<boolean>>(),
}));
vi.mock("@/features/inbox/server/inventory-match", () => ({
  markInventoryMatch: mockMarkInventoryMatch,
}));

const { analyzeRemediation } = await import("../analyze-remediation");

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
  (analyzeRemediation as any)({
    event: { data: { remediationId: "rem-1" } },
    step,
  });

beforeEach(() => {
  vi.clearAllMocks();
  writes.length = 0;
  stepResults.clear();
  mockIsEnabled.mockImplementation(() => true);
  mockPrisma.remediation.findUnique.mockResolvedValue({
    description: "Apply firmware 2.1",
    narrative: null,
    vulnerabilities: [
      { id: "vuln-1", displayId: "CVE-2026-0001" },
      { id: "vuln-2", displayId: "CVE-2026-0002" },
    ],
  });
  mockPrisma.sourceRecord.findUnique.mockResolvedValue(null);
  mockPrisma.sourceRecord.create.mockImplementation(async () => {
    writes.push("sourceRecord");
    return { id: "src-1" };
  });
  mockPrisma.notification.create.mockImplementation(async () => {
    writes.push("notification");
    return { id: "notif-1" };
  });
  mockMarkInventoryMatch.mockImplementation(async () => {
    writes.push("inventory-check");
    return true;
  });
  mockVex.mockResolvedValue({ sorted: 2 });
  mockTriage.mockResolvedValue({ priority: "High" });
  mockMitigation.mockResolvedValue(null);
  mockQuestion.mockResolvedValue({ asked: 0 });
});

describe("a new TA4 submission", () => {
  it("creates the record and what it names, checks the inventory, then creates the notification", async () => {
    await run();

    expect(writes).toEqual(["sourceRecord", "inventory-check", "notification"]);
  });
  it("checks the inventory inside the transaction that created the record", async () => {
    await run();
    expect(mockMarkInventoryMatch).toHaveBeenCalledWith("src-1", mockPrisma);
  });

  it("links the vulnerabilities and the remediation with no confidence, as stated facts", async () => {
    await run();

    const { data } = mockPrisma.sourceRecord.create.mock.calls[0][0];
    expect(data.vulnerabilities).toEqual({
      create: [{ vulnerabilityId: "vuln-1" }, { vulnerabilityId: "vuln-2" }],
    });
    expect(data.remediations).toEqual({ create: { remediationId: "rem-1" } });
    expect(data).not.toHaveProperty("remediationId");
  });

  it("links the notification to the record as its source", async () => {
    const result = await run();

    expect(mockPrisma.notification.create.mock.calls[0][0]).toEqual({
      data: {
        type: "UpdateAvailable",
        title: "Update available for CVE-2026-0001 and 1 more",
        summary: "Apply firmware 2.1",
        sourceLinks: {
          create: { sourceRecordId: "src-1", sourceType: "Source" },
        },
      },
      select: { id: true },
    });
    expect(result).toMatchObject({
      notificationId: "notif-1",
      sourceId: "src-1",
    });
  });
});

describe("a submission seen before", () => {
  it("reuses its notification and writes nothing", async () => {
    mockPrisma.sourceRecord.findUnique.mockResolvedValue({
      id: "src-old",
      links: [{ notificationId: "notif-old" }],
    });

    const result = await run();

    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      notificationId: "notif-old",
      sourceId: "src-old",
    });
  });
});

describe("a submission whose vulnerabilities touch nothing the hospital owns", () => {
  beforeEach(() => {
    mockMarkInventoryMatch.mockResolvedValue(false);
  });

  it("keeps the record, so an inventory change can resume it", async () => {
    await run();

    expect(mockPrisma.sourceRecord.create).toHaveBeenCalledTimes(1);
  });

  it("creates no notification and runs no agent", async () => {
    const result = await run();

    expect(result).toEqual({
      skipped: "no-inventory-match",
      remediationId: "rem-1",
    });
    expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    expect(mockVex).not.toHaveBeenCalled();
    expect(mockTriage).not.toHaveBeenCalled();
    expect(mockMitigation).not.toHaveBeenCalled();
    expect(mockQuestion).not.toHaveBeenCalled();
  });
});

// resume-source-record re-sends the event for a TA4 record that was skipped.
describe("a submission seen before and skipped, resumed", () => {
  beforeEach(() => {
    mockPrisma.sourceRecord.findUnique.mockResolvedValue({
      id: "src-old",
      links: [],
    });
  });

  it("creates the notification on the existing record when it now matches", async () => {
    const result = await run();

    expect(mockPrisma.sourceRecord.create).not.toHaveBeenCalled();
    expect(mockMarkInventoryMatch).toHaveBeenCalledWith("src-old", mockPrisma);
    expect(
      mockPrisma.notification.create.mock.calls[0][0].data.sourceLinks,
    ).toEqual({
      create: { sourceRecordId: "src-old", sourceType: "Source" },
    });
    expect(result).toMatchObject({
      notificationId: "notif-1",
      sourceId: "src-old",
    });
    expect(mockTriage).toHaveBeenCalledWith("src-old", "notif-1");
  });

  it("is skipped again when it still matches nothing", async () => {
    mockMarkInventoryMatch.mockResolvedValue(false);

    const result = await run();

    expect(result).toEqual({
      skipped: "no-inventory-match",
      remediationId: "rem-1",
    });
    expect(mockPrisma.sourceRecord.create).not.toHaveBeenCalled();
    expect(mockPrisma.notification.create).not.toHaveBeenCalled();
  });
});

describe("a remediation with no vulnerability", () => {
  it("is skipped", async () => {
    mockPrisma.remediation.findUnique.mockResolvedValue({
      description: null,
      narrative: null,
      vulnerabilities: [],
    });

    const result = await run();

    expect(result).toEqual({
      skipped: "no-vulnerability",
      remediationId: "rem-1",
    });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
});

describe("the inbox.triage and inbox.mitigation flags", () => {
  it("with both on, triages the notification and creates its mitigation plans", async () => {
    await run();

    expect(mockTriage).toHaveBeenCalledWith("src-1", "notif-1");
    expect(mockPersistTriage).toHaveBeenCalledWith("notif-1", {
      priority: "High",
    });
    expect(stepResults.get("triage-notification")).toEqual({
      priority: "High",
    });
    expect(mockMitigation).toHaveBeenCalledWith("src-1", "notif-1");
  });

  it("with inbox.triage off, skips triage and leaves the priority alone", async () => {
    mockIsEnabled.mockImplementation((key) => key !== "inbox.triage");

    await run();

    expect(mockTriage).not.toHaveBeenCalled();
    expect(mockPersistTriage).not.toHaveBeenCalled();
    expect(stepResults.get("triage-notification")).toEqual({
      skipped: "feature-disabled",
    });
    expect(mockMitigation).toHaveBeenCalled();
  });

  it("with inbox.mitigation off, creates no plans and says why in the result", async () => {
    mockIsEnabled.mockImplementation((key) => key !== "inbox.mitigation");

    const result = await run();

    expect(mockMitigation).not.toHaveBeenCalled();
    expect(result.mitigationSummary).toEqual({ skipped: "feature-disabled" });
    expect(mockTriage).toHaveBeenCalled();
  });

  it("with both off, still sorts the vulnerabilities and asks its questions", async () => {
    mockIsEnabled.mockImplementation(
      (key) => key !== "inbox.triage" && key !== "inbox.mitigation",
    );

    await run();

    expect(mockVex).toHaveBeenCalledWith("notif-1");
    expect(mockQuestion).toHaveBeenCalledWith("src-1", "notif-1");
    expect(mockTriage).not.toHaveBeenCalled();
    expect(mockMitigation).not.toHaveBeenCalled();
  });
});
