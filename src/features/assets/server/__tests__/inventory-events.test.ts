// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));
vi.mock("@/inngest/client", () => ({ inngest: { send: mockSend } }));

const { emitInventoryChanged, INVENTORY_CHANGED } = await import(
  "../inventory-events"
);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("emitInventoryChanged", () => {
  it("sends the inventory-changed event, with no payload", async () => {
    mockSend.mockResolvedValue({ ids: ["evt-1"] });

    await emitInventoryChanged();

    expect(INVENTORY_CHANGED).toBe("inbox/inventory.changed");
    expect(mockSend).toHaveBeenCalledWith({
      name: "inbox/inventory.changed",
      data: {},
    });
  });

  it("does not throw when the send fails, and logs it", async () => {
    const error = new Error("queue down");
    mockSend.mockRejectedValue(error);

    await expect(emitInventoryChanged()).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(
      "Failed to emit inventory change",
      error,
    );
  });
});
