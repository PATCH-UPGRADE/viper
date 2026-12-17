// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveMatchingIdentity: vi.fn(
    async (item: {
      manufacturer: { name: string };
      version: { status?: string };
    }) => ({
      manufacturerId: `mf-${item.manufacturer.name}`,
      productId: "p-1",
      versionId: null,
      versionRange: null,
      versionStatus: item.version.status ?? "KNOWN",
      versionName: null,
    }),
  ),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/router-utils", () => ({
  resolveMatchingIdentity: mocks.resolveMatchingIdentity,
}));

import { recordDataFromInput, recordPatchFromInput } from "../record-input";

const SARIF = { version: "2.1.0", runs: [] };
const affected = [
  {
    manufacturer: { name: "Baxter" },
    product: { name: "Sigma Spectrum" },
    version: { range: "vers:all/*" },
  },
];

beforeEach(() => vi.clearAllMocks());

describe("recordDataFromInput", () => {
  it("makes a record with a TA3 submission a TA3 record", async () => {
    const data = await recordDataFromInput(
      { affected, ta3Submission: { sarif: SARIF } },
      { userId: "user-1" },
    );
    expect(data.source).toBe("TA3");
    expect(data.userId).toBe("user-1");
  });

  it("makes a record without one an OTHER record", async () => {
    const data = await recordDataFromInput({ affected }, { userId: "user-1" });
    expect(data.source).toBe("OTHER");
  });

  it("rejects a TA3 submission on an OTHER record", async () => {
    await expect(
      recordDataFromInput(
        { source: "OTHER", affected, ta3Submission: { sarif: SARIF } },
        { userId: "user-1" },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("rejects a TA3 record without a TA3 submission", async () => {
    await expect(
      recordDataFromInput({ source: "TA3", affected }, { userId: "user-1" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("uses a fixed source over the input's", async () => {
    const data = await recordDataFromInput(
      { affected },
      { source: "AI", userId: null },
    );
    expect(data.source).toBe("AI");
    expect(data.userId).toBeNull();
  });

  it("resolves each product and fills in the default status", async () => {
    const data = await recordDataFromInput({ affected }, { userId: "user-1" });
    expect(mocks.resolveMatchingIdentity).toHaveBeenCalledWith(affected[0]);
    expect(data.reports).toEqual([
      {
        matching: {
          manufacturerId: "mf-Baxter",
          productId: "p-1",
          versionId: null,
          versionRange: null,
          versionStatus: "KNOWN",
          versionName: null,
        },
        status: "AFFECTED",
        justification: null,
        impactStatement: null,
        fixedVersions: [],
      },
    ]);
  });
  it("starts a product with no version under investigation", async () => {
    const data = await recordDataFromInput(
      {
        affected: [{ ...affected[0], version: { status: "UNKNOWN" as const } }],
      },
      { userId: "user-1" },
    );
    expect(data.reports?.[0].status).toBe("UNDER_INVESTIGATION");
  });

  it("keeps the status and justification the source gave", async () => {
    const data = await recordDataFromInput(
      {
        affected: [
          {
            ...affected[0],
            status: "NOT_AFFECTED" as const,
            justification: "COMPONENT_NOT_PRESENT" as const,
            fixedVersions: ["8.02"],
          },
        ],
      },
      { userId: "user-1" },
    );
    expect(data.reports?.[0]).toMatchObject({
      status: "NOT_AFFECTED",
      justification: "COMPONENT_NOT_PRESENT",
      fixedVersions: ["8.02"],
    });
  });
  it("keeps the source's own ID for the statement", async () => {
    const data = await recordDataFromInput(
      { affected, sourceId: "GHSA-jfh8-c2jp-5v3q" },
      { userId: "user-1" },
    );
    expect(data.sourceId).toBe("GHSA-jfh8-c2jp-5v3q");
  });

  it("parses publishedAt", async () => {
    const data = await recordDataFromInput(
      { affected, publishedAt: "2024-05-01T12:00:00Z" },
      { userId: "user-1" },
    );
    expect(data.publishedAt).toEqual(new Date("2024-05-01T12:00:00Z"));
  });
});

describe("recordPatchFromInput", () => {
  it("leaves out what the update doesn't change", async () => {
    const patch = await recordPatchFromInput({ summary: "New summary" });
    expect(patch).toMatchObject({
      summary: "New summary",
      publishedAt: undefined,
      reports: undefined,
      ta3Submission: undefined,
    });
    expect(mocks.resolveMatchingIdentity).not.toHaveBeenCalled();
  });

  it("clears publishedAt when it is null", async () => {
    const patch = await recordPatchFromInput({ publishedAt: null });
    expect(patch.publishedAt).toBeNull();
  });
});
