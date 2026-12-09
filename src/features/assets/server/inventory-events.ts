import "server-only";
import { inngest } from "@/inngest/client";

export const INVENTORY_CHANGED = "inbox/inventory.changed" as const;

export async function emitInventoryChanged(): Promise<void> {
  try {
    await inngest.send({ name: INVENTORY_CHANGED, data: {} });
  } catch (err) {
    console.error("Failed to emit inventory change", err);
  }
}
