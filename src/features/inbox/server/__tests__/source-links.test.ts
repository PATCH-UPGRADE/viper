// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ default: {} }));

import {
  collectMappings,
  linked,
  notificationWhereForAsset,
  notificationWhereForVulnerability,
  payloadLinks,
} from "../source-links";

type Row = {
  id: string;
  vulnerabilityId: string;
  confidence: "NeedsReview" | "Matched" | "Confirmed" | "Rejected" | null;
};

const row = (
  id: string,
  vulnerabilityId: string,
  confidence: Row["confidence"],
): Row => ({
  id,
  vulnerabilityId,
  confidence,
});

describe("collectMappings", () => {
  it("keeps one row per entity, the first one seen", () => {
    const rows = [
      row("a", "v1", "Matched"),
      row("b", "v1", "NeedsReview"),
      row("c", "v2", null),
    ];

    const out = collectMappings(rows, (r) => r.vulnerabilityId);

    expect(out.map((r) => r.id)).toEqual(["a", "c"]);
  });

  it("hides an entity that any row rejects, even one another row still names", () => {
    const rows = [
      row("a", "v1", "Matched"),
      row("b", "v1", "Rejected"),
      row("c", "v2", "Matched"),
    ];

    const out = collectMappings(rows, (r) => r.vulnerabilityId);

    expect(out.map((r) => r.vulnerabilityId)).toEqual(["v2"]);
  });

  it("keeps a row whose confidence is null", () => {
    const out = collectMappings(
      [row("a", "v1", null)],
      (r) => r.vulnerabilityId,
    );

    expect(out).toHaveLength(1);
  });
});

describe("linked", () => {
  it("reads one kind across every source record of a notification", () => {
    const sourceLinks = [
      { sourceRecord: { vulnerabilities: [row("a", "v1", "Matched")] } },
      {
        sourceRecord: {
          vulnerabilities: [
            row("b", "v1", "Matched"),
            row("c", "v2", "Matched"),
          ],
        },
      },
      { sourceRecord: { vulnerabilities: [row("d", "v2", "Rejected")] } },
    ];

    const out = linked(sourceLinks, "vulnerabilities");

    expect(out.map((r) => r.id)).toEqual(["a"]);
  });
});

describe("payloadLinks", () => {
  const link = (sourceRecord: Record<string, unknown>) => ({
    sourceType: "Source",
    sourceRecord: { channel: "Email" as const, raw: {}, ...sourceRecord },
  });

  it("drops the mapping rows and keeps the rest of the record", () => {
    const sourceLinks = [
      link({
        id: "src-1",
        vulnerabilities: [row("a", "v1", "Matched")],
        deviceGroupMatchings: [],
      }),
    ];

    expect(payloadLinks(sourceLinks)).toEqual([
      {
        sourceType: "Source",
        sourceRecord: {
          id: "src-1",
          channel: "Email",
          emailFrom: null,
          emailSubject: null,
        },
      },
    ]);
  });

  it("sends the sender and the subject of an email in place of raw", () => {
    const raw = {
      from: "Nephrotek Product Security <ps@nephrotek.com>",
      subject: "Advisory NPT-PSA-2026-014",
      html: "<p>The whole body</p>",
    };

    const [{ sourceRecord }] = payloadLinks([link({ raw })]);

    expect(sourceRecord).toEqual({
      channel: "Email",
      emailFrom: raw.from,
      emailSubject: raw.subject,
    });
  });

  it("reads no email headers from another channel", () => {
    const raw = { from: "a field of the platform", subject: "another" };

    const [{ sourceRecord }] = payloadLinks([
      link({ channel: "Integration", raw }),
    ]);

    expect(sourceRecord).toEqual({
      channel: "Integration",
      emailFrom: null,
      emailSubject: null,
    });
  });
});

describe("notificationWhereForVulnerability", () => {
  it("keeps a notification that names the vulnerability on a record that is not rejected", () => {
    expect(notificationWhereForVulnerability("v1")).toEqual({
      AND: [
        {
          sourceLinks: {
            some: {
              sourceRecord: {
                vulnerabilities: { some: { vulnerabilityId: "v1" } },
              },
            },
          },
        },
        {
          sourceLinks: {
            none: {
              sourceRecord: {
                vulnerabilities: {
                  some: { vulnerabilityId: "v1", confidence: "Rejected" },
                },
              },
            },
          },
        },
      ],
    });
  });
});

describe("notificationWhereForAsset", () => {
  it("accepts a direct asset link or any matching that applies, each unless rejected", () => {
    const linking = (
      kind: "assets" | "deviceGroupMatchings",
      row: Record<string, string>,
    ) => ({
      AND: [
        { sourceLinks: { some: { sourceRecord: { [kind]: { some: row } } } } },
        {
          sourceLinks: {
            none: {
              sourceRecord: {
                [kind]: { some: { ...row, confidence: "Rejected" } },
              },
            },
          },
        },
      ],
    });

    expect(notificationWhereForAsset("a1", ["m1", "m2"])).toEqual({
      OR: [
        linking("assets", { assetId: "a1" }),
        linking("deviceGroupMatchings", { deviceGroupMatchingId: "m1" }),
        linking("deviceGroupMatchings", { deviceGroupMatchingId: "m2" }),
      ],
    });
  });

  it("falls back to the direct link alone when no matching applies", () => {
    expect(notificationWhereForAsset("a1", []).OR).toHaveLength(1);
  });
});
