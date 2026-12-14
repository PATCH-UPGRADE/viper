// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: { sourceRecord: { findMany: vi.fn() } },
}));
vi.mock("@/lib/db", () => ({ default: mockPrisma }));

const { created } = vi.hoisted(() => ({
  created: [] as { config: unknown; trigger: unknown }[],
}));
vi.mock("../../client", () => ({
  inngest: {
    createFunction: (
      config: unknown,
      trigger: unknown,
      // biome-ignore lint/suspicious/noExplicitAny: the handler is what we exercise
      handler: any,
    ) => {
      created.push({ config, trigger });
      return handler;
    },
  },
}));

const { resumeSkippedSourceRecords } = await import(
  "../resume-skipped-source-records"
);
const { sourceRecordInInventory } = await import(
  "@/features/inbox/server/inventory-match"
);

const sendEvent = vi.fn();
const step = {
  run: <T>(_id: string, fn: () => Promise<T>) => fn(),
  sendEvent,
};

const run = () =>
  // biome-ignore lint/suspicious/noExplicitAny: the handler's Inngest ctx is stubbed
  (resumeSkippedSourceRecords as any)({ event: { data: {} }, step });

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.sourceRecord.findMany.mockResolvedValue([]);
});

describe("resumeSkippedSourceRecords", () => {
  // A Fleet sync or a CSV import sends many events in a minute: run once.
  it("runs on an inventory change, debounced, one run at a time", () => {
    expect(created[0]).toEqual({
      config: expect.objectContaining({
        id: "resume-skipped-source-records",
        debounce: { period: "1m", timeout: "10m" },
        concurrency: { limit: 1 },
      }),
      trigger: { event: "inbox/inventory.changed" },
    });
  });

  it("looks for records skipped on purpose, still unlinked, that now touch the inventory", async () => {
    await run();

    const [args] = mockPrisma.sourceRecord.findMany.mock.calls[0];
    expect(args.where).toEqual({
      notificationSkippedAt: { not: null },
      links: { none: {} },
      AND: [sourceRecordInInventory],
    });
    expect(args.orderBy).toEqual({ observedAt: "asc" });
  });

  // Whatever is left is picked up by the next inventory change.
  it("takes at most 100 records a run", async () => {
    await run();

    expect(mockPrisma.sourceRecord.findMany.mock.calls[0][0].take).toBe(100);
  });

  it("resumes each record it found, with one event per record", async () => {
    mockPrisma.sourceRecord.findMany.mockResolvedValue([
      { id: "src-1" },
      { id: "src-2" },
    ]);

    const result = await run();

    expect(sendEvent).toHaveBeenCalledWith("send-resumes", [
      { name: "inbox/source-record.resume", data: { sourceRecordId: "src-1" } },
      { name: "inbox/source-record.resume", data: { sourceRecordId: "src-2" } },
    ]);
    expect(result).toEqual({ resumed: 2 });
  });

  it("sends nothing when no skipped record matches yet", async () => {
    const result = await run();

    expect(sendEvent).not.toHaveBeenCalled();
    expect(result).toEqual({ resumed: 0 });
  });
});
