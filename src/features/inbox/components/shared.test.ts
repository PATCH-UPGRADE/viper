// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  attachmentDownloadPath,
  emailSenderName,
  emailSubject,
  notificationActivityRows,
  nvdUrl,
  sourceLabel,
} from "./shared";

describe("emailSenderName", () => {
  it("extracts the display name from a From header", () => {
    const raw = {
      data: { from: "Nephrotek Product Security <ps@nephrotek.com>" },
    };
    expect(emailSenderName(raw)).toBe("Nephrotek Product Security");
  });

  it("falls back to the bare address when the display name is empty", () => {
    expect(emailSenderName({ data: { from: "<ps@nephrotek.com>" } })).toBe(
      "ps@nephrotek.com",
    );
  });

  it("returns a From header that is only an address", () => {
    expect(emailSenderName({ data: { from: "ps@nephrotek.com" } })).toBe(
      "ps@nephrotek.com",
    );
  });

  it("strips the quotes email headers add around a name with a comma or period", () => {
    expect(
      emailSenderName({
        data: { from: '"Nephrotek Product Security, Inc." <ps@nephrotek.com>' },
      }),
    ).toBe("Nephrotek Product Security, Inc.");
  });

  it("falls back to the address when the quoted name is empty", () => {
    expect(emailSenderName({ data: { from: '"" <ps@nephrotek.com>' } })).toBe(
      "ps@nephrotek.com",
    );
  });

  it("returns null for payloads that are not emails", () => {
    expect(emailSenderName({ remediationId: "rem_1" })).toBeNull();
    expect(emailSenderName(null)).toBeNull();
    expect(emailSenderName({ data: {} })).toBeNull();
  });
});

describe("emailSubject", () => {
  it("reads the subject from an email payload", () => {
    expect(
      emailSubject({ data: { subject: "SSA-016040: Insecure Password" } }),
    ).toBe("SSA-016040: Insecure Password");
  });

  it("distinguishes two messages from the same sender", () => {
    const from = "Nephrotek Product Security <ps@nephrotek.com>";
    const first = { data: { from, subject: "Advisory NPT-PSA-2026-014" } };
    const second = { data: { from, subject: "Follow-up: corrected firmware" } };
    expect(emailSenderName(first)).toBe(emailSenderName(second));
    expect(emailSubject(first)).not.toBe(emailSubject(second));
  });

  it("returns null when there is no subject to show", () => {
    expect(emailSubject({ remediationId: "rem_1" })).toBeNull();
    expect(emailSubject({ data: {} })).toBeNull();
    expect(emailSubject(null)).toBeNull();
  });
});

describe("nvdUrl", () => {
  it("builds the NVD detail link for a CVE id", () => {
    expect(nvdUrl("CVE-2026-31847")).toBe(
      "https://nvd.nist.gov/vuln/detail/CVE-2026-31847",
    );
  });
});

describe("attachmentDownloadPath", () => {
  it("builds the download route path for an attachment id", () => {
    expect(attachmentDownloadPath("att_1")).toBe(
      "/api/notifications/attachments/att_1",
    );
  });
});

describe("notificationActivityRows", () => {
  const user = { id: "u1", name: "Alice", image: null };
  const createdAt = new Date("2026-08-06T21:12:00Z");
  const changedAt = new Date("2026-08-08T10:00:00Z");
  const notification = {
    sourceLinks: [
      {
        sourceType: "Source" as const,
        reasonWhy: null,
        createdAt: new Date("2026-08-06T21:12:00Z"),
        sourceRecord: {
          id: "s1",
          channel: "Email" as const,
          raw: {
            data: { from: "Nephrotek Product Security <ps@nephrotek.com>" },
          },
        },
      },
      {
        sourceType: "Link" as const,
        reasonWhy: "Same advisory, firmware build now available.",
        createdAt: new Date("2026-08-07T09:00:00Z"),
        sourceRecord: { id: "s2", channel: "TA4" as const, raw: {} },
      },
    ],
    history: [
      {
        id: "o1",
        kind: "CREATE" as const,
        source: "EMAIL" as const,
        integrationName: null,
        actor: null,
        reason: null,
        changes: [
          {
            field: "type",
            oldValue: null,
            newValue: "Advisory",
            changedAt: createdAt,
          },
          {
            field: "title",
            oldValue: null,
            newValue: "NPT-PSA",
            changedAt: createdAt,
          },
        ],
      },
      {
        id: "o2",
        kind: "PATCH" as const,
        source: "MANUAL" as const,
        integrationName: null,
        actor: user,
        reason: "Machines are already segmented.",
        changes: [
          {
            field: "priority",
            oldValue: "Critical",
            newValue: "High",
            changedAt,
          },
        ],
      },
    ],
  };

  it("turns the CREATE into one created row, by its source, named after the sender", () => {
    expect(notificationActivityRows(notification)).toContainEqual({
      kind: "NOTIFICATION_CREATED",
      id: "history-o1",
      createdAt,
      actor: { name: "VIPER", isAgent: true },
      sourceLabel: "Nephrotek Product Security",
    });
  });

  it("turns a Link source into a linked row that keeps the agent's reason and falls back to the channel", () => {
    expect(notificationActivityRows(notification)).toContainEqual({
      kind: "SOURCE_LINKED",
      id: "source-s2",
      createdAt: new Date("2026-08-07T09:00:00Z"),
      sourceLabel: "TA4",
      reasonWhy: "Same advisory, firmware build now available.",
    });
  });

  it("turns a PATCH into a field change row that carries who made it", () => {
    const rows = notificationActivityRows(notification);
    expect(rows).toContainEqual({
      kind: "FIELD_CHANGED",
      id: "history-o2-priority",
      createdAt: changedAt,
      field: "priority",
      from: "Critical",
      to: "High",
      reason: "Machines are already segmented.",
      actor: { name: "Alice", image: null, isAgent: false },
    });
    expect(rows).toHaveLength(3);
  });
});

describe("sourceLabel", () => {
  it("names an integration source by its integration", () => {
    expect(
      sourceLabel({
        channel: "Integration",
        raw: {},
        mapping: { integration: { name: "MedISAO" } },
      }),
    ).toBe("MedISAO");
  });

  it("prefers the integration over anything in the payload", () => {
    expect(
      sourceLabel({
        channel: "Integration",
        raw: { data: { from: "noreply@cisa.org" } },
        mapping: { integration: { name: "CISA" } },
      }),
    ).toBe("CISA");
  });

  it("names an email source by its sender", () => {
    expect(
      sourceLabel({
        channel: "Email",
        raw: { data: { from: "email sender" } },
      }),
    ).toBe("email sender");
  });

  it("falls back to the channel when there is neither", () => {
    expect(sourceLabel({ channel: "TA4", raw: {}, mapping: null })).toBe("TA4");
  });
});
