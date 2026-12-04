// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockPrisma, mockApply } = vi.hoisted(() => {
  const prisma = {
    $transaction: vi.fn(
      // biome-ignore lint/suspicious/noExplicitAny: callback shape varies
      async (cb: (tx: any) => Promise<unknown>) => cb(prisma),
    ),
  };
  return { mockPrisma: prisma, mockApply: vi.fn() };
});

vi.mock("@/lib/db", () => ({ default: mockPrisma }));
// The provenance rows are tested in write.test.ts.
vi.mock("@/lib/provenance/write", () => ({ applyObservation: mockApply }));
vi.mock("@/lib/automation-user", () => ({
  getAutomationUser: vi.fn().mockResolvedValue({ id: "viper-automation" }),
}));

import { persistTriageResult } from "./persist";

const result = {
  priority: "Critical" as const,
  priorityReasonWhy: "Attackers are already using this flaw.",
  hospitalImpact: {
    byline: "b",
    impactStatement: "i",
    careAreas: "",
    likelihood: "l",
  },
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("persistTriageResult", () => {
  it("writes the triage columns as an AUTOMATION PATCH, with the reasoning as its reason", async () => {
    await persistTriageResult("n1", result);

    expect(mockApply).toHaveBeenCalledWith(mockPrisma, {
      entityType: "NOTIFICATION",
      entityId: "n1",
      kind: "PATCH",
      origin: { source: "AUTOMATION", actorUserId: "viper-automation" },
      reason: result.priorityReasonWhy,
      fields: {
        priority: "Critical",
        priorityReasonWhy: result.priorityReasonWhy,
        hospitalImpact: result.hospitalImpact,
      },
    });
  });
});
