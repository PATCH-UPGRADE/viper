// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const {
  mockPrisma,
  mockCreatePlans,
  mockAutomationUser,
  mockAssetIdsForMatchings,
  mockResolveDraftTarget,
  mockResolveDepartments,
  mockDeleteDrafts,
} = vi.hoisted(() => ({
  mockPrisma: {
    mitigationPlan: {
      count: vi.fn(),
      create: vi.fn(),
      deleteMany: vi.fn(),
    },
    sourceRecordVulnerabilityMapping: { findMany: vi.fn() },
    vulnerability: { findMany: vi.fn() },
    remediation: { findMany: vi.fn() },
    deviceGroupMatching: { findMany: vi.fn() },
    $transaction: vi.fn(),
  },
  mockCreatePlans: vi.fn(),
  mockAutomationUser: vi.fn(),
  mockAssetIdsForMatchings: vi.fn(),
  mockResolveDraftTarget: vi.fn(),
  mockResolveDepartments: vi.fn(),
  mockDeleteDrafts: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ default: mockPrisma }));
vi.mock("@/lib/provenance/write", () => ({ deleteDrafts: mockDeleteDrafts }));
vi.mock("@/lib/automation-user", () => ({
  getAutomationUser: mockAutomationUser,
}));
vi.mock("..", () => ({ createMitigationPlans: mockCreatePlans }));
vi.mock("@/features/work-orders/server/drafts", () => ({
  assetIdsForMatchings: mockAssetIdsForMatchings,
  resolveDraftTarget: mockResolveDraftTarget,
}));
vi.mock("@/features/work-orders/server/departments", () => ({
  resolveResponsibleDepartments: mockResolveDepartments,
}));

import { persistMitigationPlans } from "../persist";

const VIPER_ONLY = {
  targetIntegrationId: null,
  submissionState: "NONE",
};

const FLEET = {
  targetIntegrationId: "int-fleet",
  platformPayload: { supportType: "technical" },
  submissionState: "PENDING",
};

const planWith = (
  matchingIds: string[],
  performedBy: "vendor" | "hospital" = "vendor",
) => ({
  title: "Segment the imaging VLAN",
  summary: "Cut the exposed path while the patch is scheduled.",
  compareLine: "Fastest to apply.",
  tags: [],
  cards: {},
  workOrders: [
    {
      shortDescription: "Patch the MAGNETOM firmware",
      detailedDescription: "Apply the vendor update.",
      performedBy,
      vulnerabilityIds: [],
      remediationIds: [],
      deviceGroups: matchingIds.map((id) => ({
        id,
        confidence: "Matched" as const,
        reasonWhy: null,
      })),
    },
  ],
});

/** The work order data that reached the nested create. */
const createdWorkOrder = () => {
  const [args] = mockPrisma.mitigationPlan.create.mock.calls[0];
  return args.data.workOrders.create[0];
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.$transaction.mockImplementation(async (arg: unknown) =>
    typeof arg === "function" ? arg(mockPrisma) : arg,
  );
  mockPrisma.mitigationPlan.count.mockResolvedValue(0);
  mockPrisma.sourceRecordVulnerabilityMapping.findMany.mockResolvedValue([
    { vulnerabilityId: "vuln-1", confidence: "Matched" },
  ]);
  mockPrisma.mitigationPlan.deleteMany.mockResolvedValue({ count: 0 });
  mockPrisma.vulnerability.findMany.mockResolvedValue([]);
  mockPrisma.remediation.findMany.mockResolvedValue([]);
  mockPrisma.deviceGroupMatching.findMany.mockResolvedValue([{ id: "m1" }]);
  mockAutomationUser.mockResolvedValue({ id: "automation" });
  mockAssetIdsForMatchings.mockResolvedValue(["a1"]);
  mockResolveDraftTarget.mockResolvedValue(VIPER_ONLY);
  mockResolveDepartments.mockResolvedValue([]);
});

describe("persistMitigationPlans cleanup", () => {
  it("deletes the drafts of unaccepted plans before the plans", async () => {
    mockCreatePlans.mockResolvedValue({ plans: [] });

    await persistMitigationPlans("src-1", "notif-1");

    const unaccepted = { notificationId: "notif-1", isAccepted: false };
    expect(mockDeleteDrafts).toHaveBeenCalledWith(mockPrisma, {
      mitigationPlan: unaccepted,
    });
    expect(mockPrisma.mitigationPlan.deleteMany).toHaveBeenCalledWith({
      where: unaccepted,
    });
    expect(mockDeleteDrafts.mock.invocationCallOrder[0]).toBeLessThan(
      mockPrisma.mitigationPlan.deleteMany.mock.invocationCallOrder[0],
    );
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
  });
});

describe("persistMitigationPlans targeting", () => {
  it("stores the platform a draft will be filed on", async () => {
    mockCreatePlans.mockResolvedValue({ plans: [planWith(["m1"])] });
    mockResolveDraftTarget.mockResolvedValue(FLEET);

    await persistMitigationPlans("src-1", "notif-1");

    const workOrder = createdWorkOrder();
    expect(workOrder.targetIntegrationId).toBe("int-fleet");
    expect(workOrder.submissionState).toBe("PENDING");
    expect(workOrder.platformPayload).toEqual({ supportType: "technical" });
    expect(workOrder.isDraft).toBe(true);
  });

  // Who manages a device answers "who services this", not "who does this job".
  // An account audit the hospital runs on a vendor-serviced scanner is still
  // the hospital's work, and filing it would send the vendor a request for
  // something their engineer never does.
  it("never offers a platform to work the hospital performs", async () => {
    mockCreatePlans.mockResolvedValue({
      plans: [planWith(["m1"], "hospital")],
    });
    mockResolveDraftTarget.mockResolvedValue(FLEET);

    await persistMitigationPlans("src-1", "notif-1");

    // Not merely untargeted — the target lookup never runs for hospital work.
    expect(mockResolveDraftTarget).not.toHaveBeenCalled();
    const workOrder = createdWorkOrder();
    expect(workOrder.targetIntegrationId).toBeUndefined();
    expect(workOrder.submissionState).toBeUndefined();
  });

  it("leaves a draft VIPER-only when no platform manages its assets", async () => {
    mockCreatePlans.mockResolvedValue({ plans: [planWith(["m1"])] });

    await persistMitigationPlans("src-1", "notif-1");

    const workOrder = createdWorkOrder();
    expect(workOrder.targetIntegrationId).toBeNull();
    expect(workOrder.submissionState).toBe("NONE");
    expect(workOrder.platformPayload).toBeUndefined();
  });

  // The target must be resolved from the matchings that actually survive, not
  // the ones the model named. A matching deleted since the notification arrived
  // would otherwise widen the asset set the target is chosen from.
  it("targets only the matchings that still exist", async () => {
    mockCreatePlans.mockResolvedValue({ plans: [planWith(["m1", "gone"])] });

    await persistMitigationPlans("src-1", "notif-1");

    expect(mockAssetIdsForMatchings).toHaveBeenCalledWith(mockPrisma, ["m1"]);
  });

  // Resolving inside the transaction would hold a pooled connection open across
  // several queries per work order.
  it("resolves every target before opening the transaction", async () => {
    mockCreatePlans.mockResolvedValue({ plans: [planWith(["m1"])] });
    mockResolveDraftTarget.mockImplementation(async () => {
      // Only the cleanup transaction ran, and it is closed.
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      return VIPER_ONLY;
    });

    await persistMitigationPlans("src-1", "notif-1");

    expect(mockResolveDraftTarget).toHaveBeenCalled();
  });

  it.each(["vendor", "hospital"] as const)(
    "puts a %s work order on the team of each department that manages its assets",
    async (performedBy) => {
      mockCreatePlans.mockResolvedValue({
        plans: [planWith(["m1"], performedBy)],
      });
      mockResolveDepartments.mockResolvedValue(["dept-it", "dept-biomed"]);

      await persistMitigationPlans("src-1", "notif-1");

      expect(mockResolveDepartments).toHaveBeenCalledWith(["a1"]);
      expect(createdWorkOrder().departments).toEqual({
        connect: [{ id: "dept-it" }, { id: "dept-biomed" }],
      });
    },
  );

  it("deletes unaccepted plans when no vulnerability link is left", async () => {
    mockPrisma.sourceRecordVulnerabilityMapping.findMany.mockResolvedValue([]);

    const result = await persistMitigationPlans("src-1", "notif-1");

    expect(result).toEqual({ skipped: "no-vulnerabilities" });
    expect(mockPrisma.mitigationPlan.deleteMany).toHaveBeenCalledWith({
      where: { notificationId: "notif-1", isAccepted: false },
    });
    expect(mockCreatePlans).not.toHaveBeenCalled();
  });

  it("does not run the agent once a plan has been accepted", async () => {
    mockPrisma.mitigationPlan.count.mockResolvedValue(1);

    await expect(persistMitigationPlans("src-1", "notif-1")).resolves.toEqual({
      skipped: "accepted-exists",
    });
    expect(mockCreatePlans).not.toHaveBeenCalled();
  });
});
