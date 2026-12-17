import { describe, expect, it } from "vitest";
import { AffectedStatus, IssueStatus } from "@/generated/prisma";
import type { MatchingLike } from "@/lib/device-matching";
import {
  effectiveStatus,
  pickAffectedPerVulnerability,
} from "../issue-resolution";

const WILDCARD: MatchingLike = {
  manufacturerId: "mf-baxter",
  productId: null,
  versionId: null,
  versionRange: null,
};
const PRODUCT: MatchingLike = { ...WILDCARD, productId: "prod-sigma" };
const RANGE: MatchingLike = {
  ...PRODUCT,
  versionRange: "vers:semver/>=1.0|<2.0",
};
const EXACT: MatchingLike = { ...PRODUCT, versionId: "ver-1.2" };

const row = (
  id: string,
  deviceGroupMatching: MatchingLike,
  status: AffectedStatus,
) => ({ id, vulnerabilityId: "vuln-1", status, deviceGroupMatching });

describe("pickAffectedPerVulnerability", () => {
  it("keeps the most specific row: exact version > range > product > manufacturer", () => {
    const exact = row("a1", EXACT, AffectedStatus.FIXED);
    const range = row("a2", RANGE, AffectedStatus.NOT_AFFECTED);
    const product = row("a3", PRODUCT, AffectedStatus.UNDER_INVESTIGATION);
    const wildcard = row("a4", WILDCARD, AffectedStatus.AFFECTED);

    expect(
      pickAffectedPerVulnerability([wildcard, product, range, exact]),
    ).toEqual([exact]);
    expect(pickAffectedPerVulnerability([wildcard, product, range])).toEqual([
      range,
    ]);
    expect(pickAffectedPerVulnerability([wildcard, product])).toEqual([
      product,
    ]);
  });

  it("breaks an equal-specificity tie by the most severe status", () => {
    const fixed = row("a1", PRODUCT, AffectedStatus.FIXED);
    const affected = row("a2", PRODUCT, AffectedStatus.AFFECTED);
    expect(pickAffectedPerVulnerability([fixed, affected])).toEqual([affected]);
  });
});
describe("effectiveStatus", () => {
  it("uses the asset's exception when it has a status", () => {
    expect(
      effectiveStatus(AffectedStatus.AFFECTED, null, {
        status: IssueStatus.FIXED,
      }),
    ).toBe(AffectedStatus.FIXED);
  });

  it("uses the Affected status when the exception's status is null, even if the Issue has one", () => {
    expect(
      effectiveStatus(AffectedStatus.AFFECTED, IssueStatus.NOT_AFFECTED, {
        status: null,
      }),
    ).toBe(AffectedStatus.AFFECTED);
  });

  it("uses the Issue status when the asset has no exception", () => {
    expect(
      effectiveStatus(
        AffectedStatus.AFFECTED,
        IssueStatus.NOT_AFFECTED,
        undefined,
      ),
    ).toBe(AffectedStatus.NOT_AFFECTED);
  });

  it("uses the Affected status when nothing else is set", () => {
    expect(
      effectiveStatus(AffectedStatus.UNDER_INVESTIGATION, null, undefined),
    ).toBe(AffectedStatus.UNDER_INVESTIGATION);
  });
});
