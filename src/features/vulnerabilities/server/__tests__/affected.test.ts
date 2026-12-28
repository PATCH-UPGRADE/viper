// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AffectedStatus,
  type VulnerabilitySource,
} from "@/generated/prisma";

const mocks = vi.hoisted(() => ({
  findOrCreateMatchingInTx: vi.fn(async () => "m-wide"),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/router-utils", () => ({
  findOrCreateMatchingInTx: mocks.findOrCreateMatchingInTx,
}));

import {
  refreshAffected,
  replaceRecordReports,
  resolveAffectedStatus,
  winningReport,
} from "../affected";

const report = (
  source: VulnerabilitySource,
  status: AffectedStatus,
  day: number,
) => ({
  source,
  status,
  updatedAt: new Date(Date.UTC(2026, 0, day)),
});

describe("resolveAffectedStatus", () => {
  it("lets the vendor beat a newer TA3 report", () => {
    expect(
      resolveAffectedStatus([
        report("VENDOR_ADVISORY", "NOT_AFFECTED", 1),
        report("TA3", "AFFECTED", 2),
      ]),
    ).toBe("NOT_AFFECTED");
  });

  it("lets TA3 beat a newer INBOX report", () => {
    expect(
      resolveAffectedStatus([
        report("INBOX", "FIXED", 3),
        report("TA3", "AFFECTED", 1),
      ]),
    ).toBe("AFFECTED");
  });

  it("takes the newest among the unranked sources, in any order", () => {
    const reports = [
      report("AI", "AFFECTED", 1),
      report("OTHER", "FIXED", 3),
      report("INBOX", "UNDER_INVESTIGATION", 2),
    ];
    expect(resolveAffectedStatus(reports)).toBe("FIXED");
    expect(resolveAffectedStatus([...reports].reverse())).toBe("FIXED");
  });

  it("is null with no reports", () => {
    expect(resolveAffectedStatus([])).toBeNull();
  });
});

describe("winningReport", () => {
  it("picks the vendor's report among same-status reports, in either order", () => {
    const vendor = {
      ...report("VENDOR_ADVISORY", "NOT_AFFECTED", 1),
      justification: "COMPONENT_NOT_PRESENT",
    };
    const inbox = {
      ...report("INBOX", "NOT_AFFECTED", 2),
      justification: "INLINE_MITIGATIONS_ALREADY_EXIST",
    };
    expect(winningReport([vendor, inbox])).toBe(vendor);
    expect(winningReport([inbox, vendor])).toBe(vendor);
  });
});

/** Rows affectedRowFor finds (it includes the matching), and rows refreshAffected reads (it selects). */
let productRows: unknown[] = [];
let refreshRows: unknown[] = [];

const tx = {
  affected: {
    findMany: vi.fn(async (args: { select?: unknown }) =>
      args.select ? refreshRows : productRows,
    ),
    findUnique: vi.fn(async () => null),
    create: vi.fn(async () => ({ id: "a-new" })),
    update: vi.fn(async () => ({})),
    deleteMany: vi.fn(async () => ({ count: 0 })),
  },
  affectedReport: {
    upsert: vi.fn(async () => ({})),
    findMany: vi.fn(async () => [] as { affectedId: string }[]),
    deleteMany: vi.fn(async () => ({ count: 0 })),
  },
  issue: { createMany: vi.fn(async () => ({ count: 1 })) },
};
const run = (fn: (t: never) => Promise<void>) => fn(tx as never);

const product = { manufacturerId: "mf-1", productId: "p-1" };
const exact = (name: string) => ({
  ...product,
  versionId: `ver-${name}`,
  versionRange: null,
  versionStatus: "KNOWN" as const,
  versionName: name,
});
/** An Affected row as affectedRowFor loads it. */

const productRow = (
  id: string,
  name: string,
  reports: { status: string; justification: string | null }[] = [
    { status: "AFFECTED", justification: null },
  ],
) => ({
  id,
  deviceGroupMatching: {
    id: `m-${name}`,
    ...exact(name),
    version: { canonicalName: name },
  },
  reports,
});

const NO_STATE = {
  assets: 0,
  workOrderTickets: 0,
  issueRemediations: 0,
  questions: 0,
};
/** An Affected row as refreshAffected reads it. */
const refreshRow = (
  id: string,
  reports: { status: string; source: string; day: number }[],
  issue: { status: string | null; _count: typeof NO_STATE } | null = null,
) => ({
  id,
  vulnerabilityId: "v-1",
  reports: reports.map(({ status, source, day }) => ({
    status,
    updatedAt: new Date(Date.UTC(2026, 0, day)),
    record: { source },
  })),
  issue,
});

beforeEach(() => {
  vi.clearAllMocks();
  productRows = [];
  refreshRows = [];
});

describe("replaceRecordReports", () => {
  it("widens the product's row for a new exact version, with no second row", async () => {
    productRows = [productRow("a-1", "9.33")];
    refreshRows = [
      refreshRow("a-1", [
        { status: "AFFECTED", source: "VENDOR_ADVISORY", day: 2 },
      ]),
    ];

    await run((t) =>
      replaceRecordReports(t, "rec-2", "v-1", [
        { matching: exact("12.1"), status: "AFFECTED" },
      ]),
    );

    expect(mocks.findOrCreateMatchingInTx).toHaveBeenCalledWith(tx, {
      ...product,
      versionId: null,
      versionRange: "vers:generic/9.33|12.1",
      versionStatus: "KNOWN",
    });
    expect(tx.affected.update).toHaveBeenCalledWith({
      where: { id: "a-1" },
      data: { deviceGroupMatchingId: "m-wide" },
    });
    expect(tx.affected.create).not.toHaveBeenCalled();
    expect(tx.affectedReport.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          affectedId_recordId: { affectedId: "a-1", recordId: "rec-2" },
        },
      }),
    );
  });

  it("creates a row for a product the vulnerability has none for", async () => {
    refreshRows = [
      refreshRow("a-new", [{ status: "AFFECTED", source: "TA3", day: 1 }]),
    ];

    await run((t) =>
      replaceRecordReports(t, "rec-1", "v-1", [
        { matching: exact("9.33"), status: "AFFECTED" },
      ]),
    );

    expect(tx.affected.create).toHaveBeenCalledOnce();
    expect(tx.issue.createMany).toHaveBeenCalledWith({
      data: [{ affectedId: "a-new" }],
      skipDuplicates: true,
    });
  });

  it("drops the reports the record no longer makes", async () => {
    productRows = [productRow("a-1", "9.33")];
    tx.affectedReport.findMany.mockResolvedValueOnce([{ affectedId: "a-2" }]);
    refreshRows = [
      refreshRow("a-1", [{ status: "AFFECTED", source: "TA3", day: 1 }]),
      refreshRow("a-2", []),
    ];

    await run((t) =>
      replaceRecordReports(t, "rec-1", "v-1", [
        { matching: exact("9.33"), status: "AFFECTED" },
      ]),
    );

    expect(tx.affectedReport.deleteMany).toHaveBeenCalledWith({
      where: { recordId: "rec-1", affectedId: { in: ["a-2"] } },
    });
    expect(tx.affected.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: { in: ["a-1", "a-2"] } } }),
    );
  });

  it("gives a version its own row when the row's reports say something else", async () => {
    productRows = [
      productRow("a-1", "7", [
        { status: "NOT_AFFECTED", justification: "COMPONENT_NOT_PRESENT" },
      ]),
    ];

    await run((t) =>
      replaceRecordReports(t, "rec-2", "v-1", [
        { matching: exact("8"), status: "AFFECTED" },
      ]),
    );

    expect(tx.affected.update).not.toHaveBeenCalled();
    expect(tx.affected.create).toHaveBeenCalled();
    expect(tx.affectedReport.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          affectedId_recordId: { affectedId: "a-new", recordId: "rec-2" },
        },
      }),
    );
  });

  it("reuses the row when a report repeats a VERS range", async () => {
    const range = {
      ...product,
      versionId: null,
      versionRange: "vers:semver/>=2.1.2|<=2.1.4",
      versionStatus: "KNOWN" as const,
    };
    productRows = [
      {
        id: "a-1",
        deviceGroupMatching: { id: "m-1", ...range, version: null },
        reports: [
          {
            status: "AFFECTED",
            justification: null,
          },
        ],
      },
    ];
    refreshRows = [
      refreshRow("a-1", [
        { status: "AFFECTED", source: "VENDOR_ADVISORY", day: 2 },
      ]),
    ];
    await run((t) =>
      replaceRecordReports(t, "rec-1", "v-1", [
        { matching: { ...range, versionName: null }, status: "AFFECTED" },
      ]),
    );
    expect(mocks.findOrCreateMatchingInTx).not.toHaveBeenCalled();
    expect(tx.affected.create).not.toHaveBeenCalled();
    expect(tx.affectedReport.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          affectedId_recordId: { affectedId: "a-1", recordId: "rec-1" },
        },
      }),
    );
  });
});

describe("refreshAffected", () => {
  it("gives a NOT_AFFECTED-only row no Issue", async () => {
    refreshRows = [
      refreshRow("a-1", [
        { status: "NOT_AFFECTED", source: "VENDOR_ADVISORY", day: 1 },
      ]),
    ];

    await run((t) => refreshAffected(t, ["a-1"]));

    expect(tx.affected.update).toHaveBeenCalledWith({
      where: { id: "a-1" },
      data: { status: "NOT_AFFECTED" },
    });
    expect(tx.issue.createMany).not.toHaveBeenCalled();
  });

  it("creates the Issue when a later report makes the row AFFECTED", async () => {
    refreshRows = [
      refreshRow("a-1", [
        { status: "NOT_AFFECTED", source: "INBOX", day: 1 },
        { status: "AFFECTED", source: "INBOX", day: 2 },
      ]),
    ];

    await run((t) => refreshAffected(t, ["a-1"]));

    expect(tx.issue.createMany).toHaveBeenCalledWith({
      data: [{ affectedId: "a-1" }],
      skipDuplicates: true,
    });
  });

  it("keeps the Issue when the row goes back to NOT_AFFECTED", async () => {
    refreshRows = [
      refreshRow(
        "a-1",
        [{ status: "NOT_AFFECTED", source: "VENDOR_ADVISORY", day: 3 }],
        {
          status: null,
          _count: NO_STATE,
        },
      ),
    ];

    await run((t) => refreshAffected(t, ["a-1"]));

    expect(tx.affected.update).toHaveBeenCalledWith({
      where: { id: "a-1" },
      data: { status: "NOT_AFFECTED" },
    });
    expect(tx.affected.deleteMany).not.toHaveBeenCalled();
    expect(tx.issue.createMany).not.toHaveBeenCalled();
  });

  it("deletes an orphan row whose Issue has no hospital state", async () => {
    refreshRows = [refreshRow("a-1", [], { status: null, _count: NO_STATE })];

    await run((t) => refreshAffected(t, ["a-1"]));

    expect(tx.affected.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["a-1"] } },
    });
  });

  it.each([
    ["a work order", { ...NO_STATE, workOrderTickets: 1 }],
    ["an IssueAsset row", { ...NO_STATE, assets: 1 }],
  ])("keeps an orphan row whose Issue has %s", async (_label, _count) => {
    refreshRows = [refreshRow("a-1", [], { status: null, _count })];

    await run((t) => refreshAffected(t, ["a-1"]));

    expect(tx.affected.deleteMany).not.toHaveBeenCalled();
    expect(tx.affected.update).not.toHaveBeenCalled();
  });
});
