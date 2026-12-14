// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: { sourceRecord: { findUnique: vi.fn() } },
}));
vi.mock("@/lib/db", () => ({ default: mockPrisma }));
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

const { mockSourceAdapterFor, mockRunPipeline, mockFetchPdfs, mockFitsBudge } =
  vi.hoisted(() => ({
    mockSourceAdapterFor: vi.fn(),
    mockRunPipeline: vi.fn(),
    mockFetchPdfs: vi.fn(),
    mockFitsBudge: vi.fn(),
  }));
vi.mock("@/features/integrations/core/registry", () => ({
  sourceAdapterFor: mockSourceAdapterFor,
}));
vi.mock("@/features/inbox/pipeline", () => ({
  runNotificationPipeline: mockRunPipeline,
}));
vi.mock("@/features/inbox/utils", () => ({
  fetchPdfAttachments: mockFetchPdfs,
  pdfsFitInlineBudget: mockFitsBudge,
}));

const { resumeSourceRecord } = await import("../resume-source-record");

const sendEvent = vi.fn();
const step = {
  run: <T>(_id: string, fn: () => Promise<T>) => fn(),
  sendEvent,
};

const run = () =>
  // biome-ignore lint/suspicious/noExplicitAny: the handler's Inngest ctx is stubbed
  (resumeSourceRecord as any)({
    event: { data: { sourceRecordId: "src-1" } },
    step,
  });

/** A stored record, as the load step selects it. */
const record = (overrides: Record<string, unknown>) => ({
  channel: "Integration",
  raw: {},
  markdown: null,
  links: [],
  mapping: null,
  ...overrides,
});

const doc = { from: "MedISAO", subject: "An advisory", markdown: "# body" };
const pdfs = [{ filename: "advisory.pdf", base64: "AAAA" }];
beforeEach(() => {
  vi.clearAllMocks();
  mockRunPipeline.mockResolvedValue({ notificationId: "notif-1" });
  mockFetchPdfs.mockResolvedValue(pdfs);
  mockFitsBudge.mockReturnValue(true);
});

describe("resumeSourceRecord", () => {
  describe("an integration snapshot", () => {
    beforeEach(() => {
      mockPrisma.sourceRecord.findUnique.mockResolvedValue(
        record({
          raw: { anything: "the platform understands" },
          mapping: { integration: { platform: "MEDISAO" } },
        }),
      );
    });

    it("asks its platform's adapter what the raw means", async () => {
      const prepare = vi.fn().mockReturnValue({ doc, linkEntities: vi.fn() });
      mockSourceAdapterFor.mockReturnValue({ prepare });

      await run();

      expect(mockSourceAdapterFor).toHaveBeenCalledWith("MEDISAO");
      expect(prepare).toHaveBeenCalledWith({
        anything: "the platform understands",
      });
    });

    it("runs the pipeline without linking again", async () => {
      mockSourceAdapterFor.mockReturnValue({
        prepare: () => ({
          doc,
          linkEntities: vi.fn(),
          known: { tlp: "AMBER" },
        }),
      });

      const result = await run();

      const [input] = mockRunPipeline.mock.calls[0];
      expect(input).toEqual({
        step,
        sourceId: "src-1",
        doc,
        known: { tlp: "AMBER" },
      });
      expect(input).not.toHaveProperty("linkEntities");
      expect(result).toEqual({
        sourceRecordId: "src-1",
        notificationId: "notif-1",
      });
    });

    it("fails loudly when the platform declares no adapter", async () => {
      mockSourceAdapterFor.mockReturnValue(undefined);

      await expect(run()).rejects.toThrow(/declares no SourceRecordAdapter/);
      expect(mockRunPipeline).not.toHaveBeenCalled();
    });
  });

  describe("an email", () => {
    it("rebuilds the document from the stored webhook event and markdown", async () => {
      mockPrisma.sourceRecord.findUnique.mockResolvedValue(
        record({
          channel: "Email",
          raw: { from: "vendor@example.com", subject: "Advisory 7" },
          markdown: "# Advisory 7",
        }),
      );

      await run();

      const [input] = mockRunPipeline.mock.calls[0];
      expect(input.doc).toEqual({
        from: "vendor@example.com",
        subject: "Advisory 7",
        markdown: "# Advisory 7",
      });
      expect(input).not.toHaveProperty("linkEntities");
    });

    it("loads the record's PDFs from S3 and passes them to the pipeline", async () => {
      mockPrisma.sourceRecord.findUnique.mockResolvedValue(
        record({ channel: "Email", raw: {}, markdown: "# body" }),
      );
      await run();
      expect(mockFetchPdfs).toHaveBeenCalledWith("src-1");
      expect(mockRunPipeline.mock.calls[0][0].attachments).toEqual(pdfs);
    });

    it("leaves the PDFs to the agents when they are over the inlne budget", async () => {
      mockFitsBudge.mockReturnValue(false);
      mockPrisma.sourceRecord.findUnique.mockResolvedValue(
        record({ channel: "Email", raw: {}, markdown: "# body" }),
      );
      await run();
      expect(mockRunPipeline.mock.calls[0][0].attachments).toBeUndefined();
    });

    it("still runs when the stored event has no sender or subject", async () => {
      mockPrisma.sourceRecord.findUnique.mockResolvedValue(
        record({ channel: "Email", raw: {}, markdown: null }),
      );

      await run();

      expect(mockRunPipeline.mock.calls[0][0].doc).toEqual({
        from: "",
        subject: "",
        markdown: "",
      });
    });
  });

  describe("a TA4 submission", () => {
    it("hands it back to analyze-remediation", async () => {
      mockPrisma.sourceRecord.findUnique.mockResolvedValue(
        record({ channel: "TA4", raw: { remediationId: "rem-1" } }),
      );

      const result = await run();

      expect(sendEvent).toHaveBeenCalledWith("resume-remediation", {
        name: "remediation/analysis.requested",
        data: { remediationId: "rem-1" },
      });
      expect(mockRunPipeline).not.toHaveBeenCalled();
      expect(result).toEqual({
        sourceRecordId: "src-1",
        resumedVia: "analyze-remediation",
      });
    });
  });

  it("does nothing for a record that already has a notification", async () => {
    mockPrisma.sourceRecord.findUnique.mockResolvedValue(
      record({
        links: [{ id: "link-1" }],
        mapping: { integration: { platform: "MEDISAO" } },
      }),
    );

    const result = await run();

    expect(result).toEqual({
      sourceRecordId: "src-1",
      skipped: "already-processed",
    });
    expect(mockRunPipeline).not.toHaveBeenCalled();
    expect(sendEvent).not.toHaveBeenCalled();
  });

  it("fails loudly when the record is gone", async () => {
    mockPrisma.sourceRecord.findUnique.mockResolvedValue(null);

    await expect(run()).rejects.toThrow(/No SourceRecord src-1/);
  });

  it("fails loudly on a record it cannot rebuild", async () => {
    mockPrisma.sourceRecord.findUnique.mockResolvedValue(
      record({ channel: "Integration", mapping: null }),
    );

    await expect(run()).rejects.toThrow(
      /has channel Integration and no mapping/,
    );
    expect(mockRunPipeline).not.toHaveBeenCalled();
  });
});
