// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockApply } = vi.hoisted(() => ({ mockApply: vi.fn() }));
const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    notification: { create: vi.fn() },
    sourceLink: { create: vi.fn() },
    sourceRecord: { update: vi.fn() },
    sourceRecordVulnerabilityMapping: { findMany: vi.fn() },
    $transaction: vi.fn(async (fn) => fn(mockPrisma)),
  },
}));
vi.mock("@/lib/db", () => ({ default: mockPrisma }));
const { mockIsEnabled } = vi.hoisted(() => ({
  mockIsEnabled: vi.fn<(key: string) => boolean>(),
}));
vi.mock("@/lib/features/server", () => ({ isEnabled: mockIsEnabled }));

// The provenance rows are tested in write.test.ts. Here a create only runs its
// callback.
vi.mock("@/lib/provenance/write", () => ({
  applyObservation: mockApply,
  createWithObservation: vi.fn(
    // biome-ignore lint/suspicious/noExplicitAny: the callback gets the mock
    async (tx: any, _params: unknown, create: (raw: any) => unknown) =>
      create(tx),
  ),
}));
vi.mock("@/lib/provenance/origin", () => ({
  sourceRecordOrigin: async () => ({ source: "EMAIL", actorUserId: "auto" }),
}));

const {
  mockClassify,
  mockTriage,
  mockPersistTriage,
  mockVex,
  mockQuestions,
  mockMitigation,
} = vi.hoisted(() => ({
  mockClassify: vi.fn(),
  mockTriage: vi.fn(),
  mockPersistTriage: vi.fn(),
  mockVex: vi.fn(),
  mockQuestions: vi.fn(),
  mockMitigation: vi.fn(),
}));
vi.mock("../agent/classify", () => ({ classifyNotification: mockClassify }));
vi.mock("../agent/triage", () => ({ triageNotification: mockTriage }));
vi.mock("../agent/triage/persist", () => ({
  persistTriageResult: mockPersistTriage,
}));
vi.mock("../agent/vex", () => ({ sortNotificationVulnerabilities: mockVex }));
vi.mock("../agent/question", () => ({
  generateQuestionForNotification: mockQuestions,
}));
vi.mock("../agent/mitigation/persist", () => ({
  persistMitigationPlans: mockMitigation,
}));

const { mockMarkInventoryMatch } = vi.hoisted(() => ({
  mockMarkInventoryMatch: vi.fn<(sourceRecordId: string) => Promise<boolean>>(),
}));
vi.mock("../server/inventory-match", () => ({
  markInventoryMatch: mockMarkInventoryMatch,
}));

const { runNotificationPipeline } = await import("../pipeline");

const stepResults = new Map<string, unknown>();

// biome-ignore lint/suspicious/noExplicitAny: Inngest's step tools are stubbed
const step: any = {
  run: async <T>(id: string, fn: () => Promise<T>) => {
    const result = await fn();
    stepResults.set(id, result);
    return result;
  },
};

const doc = { from: "MedISAO", subject: "An advisory", markdown: "# body" };

const run = (known?: { tlp?: string }) =>
  runNotificationPipeline({
    step,
    sourceId: "src-1",
    doc,
    linkEntities: async () => ({ linked: 0 }),
    // biome-ignore lint/suspicious/noExplicitAny: narrowing Tlp is not the point here
    known: known as any,
  });

beforeEach(() => {
  vi.clearAllMocks();
  stepResults.clear();
  mockIsEnabled.mockImplementation(() => true);
  mockMarkInventoryMatch.mockResolvedValue(true);
  mockClassify.mockResolvedValue({
    action: "create",
    type: "Advisory",
    title: "An advisory",
    summary: "a summary",
    tlp: null,
  });
  mockPrisma.notification.create.mockResolvedValue({ id: "notif-1" });
  mockPrisma.sourceRecordVulnerabilityMapping.findMany.mockResolvedValue([]);
  mockTriage.mockResolvedValue({
    priority: "Monitor",
    priorityReasonWhy: "why",
    hospitalImpact: {},
  });
  mockMitigation.mockResolvedValue(null);
});

describe("the link step", () => {
  it("runs on the record before the classifier, so the classifier sees the links", async () => {
    const order: string[] = [];
    const linkEntities = vi.fn(async () => {
      order.push("link");
      return { linked: 1 };
    });
    mockClassify.mockImplementation(async () => {
      order.push("classify");
      return {
        action: "create",
        type: "Advisory",
        title: "An advisory",
        summary: "a summary",
        tlp: null,
      };
    });

    await runNotificationPipeline({
      step,
      sourceId: "src-1",
      doc,
      linkEntities,
    });

    expect(order).toEqual(["link", "classify"]);
    expect(linkEntities).toHaveBeenCalledWith(step, {
      sourceId: "src-1",
      attachments: undefined,
    });
  });
});

describe("a marking the source stated", () => {
  it("is stored, where the classifier read none", async () => {
    await run({ tlp: "CLEAR" });

    expect(mockPrisma.sourceRecord.update.mock.calls[0][0]).toEqual({
      where: { id: "src-1" },
      data: { tlp: "CLEAR" },
    });
  });

  it("overrides the classifier, which only inferred it from prose", async () => {
    mockClassify.mockResolvedValue({
      action: "create",
      type: "Advisory",
      title: "An advisory",
      summary: "a summary",
      tlp: "RED",
    });

    await run({ tlp: "CLEAR" });

    expect(mockPrisma.sourceRecord.update.mock.calls[0][0]).toEqual({
      where: { id: "src-1" },
      data: { tlp: "CLEAR" },
    });
  });

  it("is stored when the source updates an advisory we already hold", async () => {
    mockClassify.mockResolvedValue({
      action: "update",
      notificationId: "notif-1",
      type: "Advisory",
      title: "An advisory",
      summary: "a summary",
      tlp: null,
      reasonWhy: "same advisory",
    });

    await run({ tlp: "AMBER" });
    expect(mockPrisma.sourceRecord.update.mock.calls[0][0]).toEqual({
      where: { id: "src-1" },
      data: { tlp: "AMBER" },
    });
    // The classifier's values are a PATCH from whoever sent the record.
    expect(mockApply).toHaveBeenCalledWith(mockPrisma, {
      entityType: "NOTIFICATION",
      entityId: "notif-1",
      kind: "PATCH",
      origin: { source: "EMAIL", actorUserId: "auto" },
      sourceRecordId: "src-1",
      fields: { type: "Advisory", title: "An advisory", summary: "a summary" },
    });
    expect(mockPrisma.sourceLink.create).toHaveBeenCalledWith({
      data: {
        notificationId: "notif-1",
        sourceRecordId: "src-1",
        sourceType: "Link",
        reasonWhy: "same advisory",
      },
    });
  });
});

describe("a source that states nothing", () => {
  it("leaves the classifier's reading in place", async () => {
    mockClassify.mockResolvedValue({
      action: "create",
      type: "Advisory",
      title: "An advisory",
      summary: "a summary",
      tlp: "GREEN",
    });

    await run();

    expect(mockPrisma.sourceRecord.update.mock.calls[0][0]).toEqual({
      where: { id: "src-1" },
      data: { tlp: "GREEN" },
    });
  });
});
describe("the inbox.triage and inbox.mitigation flags", () => {
  it("with both on, triages the notification and creates its mitigation plans", async () => {
    await run();

    expect(mockTriage).toHaveBeenCalledWith("src-1", "notif-1", undefined);
    expect(mockPersistTriage).toHaveBeenCalledWith(
      "notif-1",
      expect.objectContaining({ priority: "Monitor" }),
    );
    expect(stepResults.get("triage-notification")).toEqual({
      priority: "Monitor",
      priorityReasonWhy: "why",
    });
    expect(mockMitigation).toHaveBeenCalledWith("src-1", "notif-1", undefined);
  });

  it("with inbox.triage off, skips triage and leaves the priority alone", async () => {
    mockIsEnabled.mockImplementation((key) => key !== "inbox.triage");

    await run();

    expect(mockTriage).not.toHaveBeenCalled();
    expect(mockPersistTriage).not.toHaveBeenCalled();
    expect(stepResults.get("triage-notification")).toEqual({
      skipped: "feature-disabled",
    });
    // Mitigation is a separate flag and still runs.
    expect(mockMitigation).toHaveBeenCalled();
  });

  it("with inbox.mitigation off, creates no plans", async () => {
    mockIsEnabled.mockImplementation((key) => key !== "inbox.mitigation");

    const result = await run();

    expect(mockMitigation).not.toHaveBeenCalled();
    expect(stepResults.get("create-mitigation-plans")).toEqual({
      skipped: "feature-disabled",
    });
    expect(result.mitigationSummary).toEqual({ skipped: "feature-disabled" });
    // Triage is a separate flag and still runs.
    expect(mockTriage).toHaveBeenCalled();
  });

  it("with both off, still classifies the email and keeps every step", async () => {
    mockIsEnabled.mockImplementation(
      (key) => key !== "inbox.triage" && key !== "inbox.mitigation",
    );

    await run();

    expect(mockClassify).toHaveBeenCalled();
    expect(mockPrisma.notification.create).toHaveBeenCalled();
    // Step ids are Inngest's durable contract: every step still runs, it just returns early.
    expect([...stepResults.keys()]).toEqual(
      expect.arrayContaining([
        "triage-notification",
        "create-mitigation-plans",
        "generate-questions",
      ]),
    );
    expect(mockTriage).not.toHaveBeenCalled();
    expect(mockMitigation).not.toHaveBeenCalled();
  });
});

describe("the inventory check", () => {
  it("runs after linking and before the classifier, as its own step", async () => {
    const order: string[] = [];
    const linkEntities = vi.fn(async () => {
      order.push("link");
      return { linked: 1 };
    });
    mockMarkInventoryMatch.mockImplementation(async () => {
      order.push("check");
      return true;
    });
    mockClassify.mockImplementation(async () => {
      order.push("classify");
      return {
        action: "create",
        type: "Advisory",
        title: "An advisory",
        summary: "a summary",
        tlp: null,
      };
    });

    await runNotificationPipeline({
      step,
      sourceId: "src-1",
      doc,
      linkEntities,
    });

    expect(order).toEqual(["link", "check", "classify"]);
    expect(mockMarkInventoryMatch).toHaveBeenCalledWith("src-1");
    expect(stepResults.get("check-inventory")).toBe(true);
  });

  it("stops before every LLM step when nothing the record names is owned", async () => {
    mockMarkInventoryMatch.mockResolvedValue(false);

    const result = await run();

    expect(result).toEqual({
      notificationId: null,
      linkSummary: { linked: 0 },
      vexSummary: null,
      mitigationSummary: null,
      questionSummary: null,
    });
    expect(mockClassify).not.toHaveBeenCalled();
    expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    expect(mockVex).not.toHaveBeenCalled();
    expect(mockQuestions).not.toHaveBeenCalled();
    expect(mockTriage).not.toHaveBeenCalled();
    expect(mockMitigation).not.toHaveBeenCalled();
    expect([...stepResults.keys()]).toEqual(["check-inventory"]);
  });

  it("goes on to the classifier when the record names something owned", async () => {
    const result = await run();

    expect(mockClassify).toHaveBeenCalled();
    expect(result.notificationId).toBe("notif-1");
  });
});

describe("a resumed record (no linkEntities)", () => {
  it("skips linking and still checks the inventory and classifies", async () => {
    const result = await runNotificationPipeline({
      step,
      sourceId: "src-1",
      doc,
    });

    expect(result.linkSummary).toBeNull();
    expect(mockMarkInventoryMatch).toHaveBeenCalledWith("src-1");
    expect(mockClassify).toHaveBeenCalled();
    expect(result.notificationId).toBe("notif-1");
  });
});
