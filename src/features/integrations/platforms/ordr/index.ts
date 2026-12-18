import { PlatformEnum } from "@/generated/prisma";
import type { ConnectorModule } from "../../core/types";
import { assets } from "./assets";
import {
  configSchema,
  credentialSchema,
  type OrdrConfig,
  type OrdrCreds,
} from "./config";
import { createOrdrSession } from "./session";
import { utilization } from "./utilization";

export const ordr: ConnectorModule<OrdrConfig, OrdrCreds> = {
  definition: {
    platform: PlatformEnum.ORDR,
    displayName: "ORDR",
    description: "Sync the devices that ORDR discovers as assets.",
    categories: ["Hospital Inventory"],
    feature: "integrations.ordr",
    configSchema,
    credentialSchema,
  },
  createSession: createOrdrSession,
  assets,
  utilization,
};
