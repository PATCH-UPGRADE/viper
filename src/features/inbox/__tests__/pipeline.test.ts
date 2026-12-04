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

const { runNotificationPipeline } = await import("../pipeline");

// biome-ignore lint/suspicious/noExplicitAny: Inngest's step tools are stubbed
const step: any = { run: <T>(_id: string, fn: () => Promise<T>) => fn() };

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
