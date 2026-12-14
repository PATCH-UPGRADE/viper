// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma, mockSend } = vi.hoisted(() => ({
  mockPrisma: { sourceRecord: { findMany: vi.fn() } },
  mockSend: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ default: mockPrisma }));
vi.mock("@/inngest/client", () => ({ inngest: { send: mockSend } }));

const { dispatchUnprocessedSnapshots, SOURCE_RECORD_RECORDED } = await import(
  "../source-records"
);

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.sourceRecord.findMany.mockResolvedValue([]);
});

describe("dispatchUnprocessedSnapshots", () => {
  it("asks only for unlinked snapshots the pipeline did not skip on purpose", async () => {
    await dispatchUnprocessedSnapshots("int-1", ["ext-1", "ext-2"]);

    const [{ where }] = mockPrisma.sourceRecord.findMany.mock.calls[0];
    expect(where).toEqual({
      mapping: {
        integrationId: "int-1",
        externalId: { in: ["ext-1", "ext-2"] },
      },
      links: { none: {} },
      notificationSkippedAt: null,
    });
  });

  it("sends one event per snapshot it found", async () => {
    mockPrisma.sourceRecord.findMany.mockResolvedValue([
      { id: "src-1", mappingId: "map-1" },
      { id: "src-2", mappingId: "map-2" },
    ]);

    const sent = await dispatchUnprocessedSnapshots("int-1", ["ext-1"]);

    expect(sent).toBe(2);
    expect(mockSend).toHaveBeenCalledWith([
      { name: SOURCE_RECORD_RECORDED, data: { sourceRecordId: "src-1" } },
      { name: SOURCE_RECORD_RECORDED, data: { sourceRecordId: "src-2" } },
    ]);
  });

  it("sends nothing when there is nothing to process", async () => {
    expect(await dispatchUnprocessedSnapshots("int-1", ["ext-1"])).toBe(0);
    expect(mockSend).not.toHaveBeenCalled();
  });
});
