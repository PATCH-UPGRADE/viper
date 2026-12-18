// @vitest-environment node
import { describe, expect, it } from "vitest";
import { AffectedStatus, Severity } from "@/generated/prisma";
import {
  affectedIssueSortValue,
  countAffectedIssues,
} from "../effective-issue-sort";

const issue = (effectiveStatus: AffectedStatus, severity: Severity) => ({
  effectiveStatus,
  affected: { vulnerability: { severity } },
});

describe("countAffectedIssues", () => {
  it("counts only AFFECTED issues, in total and per severity", () => {
    expect(
      countAffectedIssues([
        issue(AffectedStatus.AFFECTED, Severity.Critical),
        issue(AffectedStatus.AFFECTED, Severity.Low),
        issue(AffectedStatus.FIXED, Severity.Critical),
        issue(AffectedStatus.NOT_AFFECTED, Severity.High),
        issue(AffectedStatus.UNDER_INVESTIGATION, Severity.Medium),
      ]),
    ).toEqual({ total: 2, Critical: 1, High: 0, Medium: 0, Low: 1 });
  });

  it("counts an unrated vulnerability in the total only", () => {
    expect(
      countAffectedIssues([
        {
          effectiveStatus: AffectedStatus.AFFECTED,
          affected: { vulnerability: { severity: null } },
        },
      ]),
    ).toEqual({ total: 1, Critical: 0, High: 0, Medium: 0, Low: 0 });
  });
});

describe("affectedIssueSortValue", () => {
  const counts = { total: 4, Critical: 1, High: 3, Medium: 0, Low: 0 };

  it("reads the total and each severity", () => {
    expect(affectedIssueSortValue(counts, "affectedIssues")).toBe(4);
    expect(affectedIssueSortValue(counts, "severity_High")).toBe(3);
  });

  it("returns undefined for a key that is not an issue count", () => {
    expect(affectedIssueSortValue(counts, "hostname")).toBeUndefined();
  });
});
