import "server-only";
import type { SourceRecordAdapter } from "@/features/inbox/source-adapter";
import type { PlatformEnum, ResourceType } from "@/generated/prisma";
import { isEnabled } from "@/lib/features/server";
import { ai } from "../platforms/ai";
import { csaf } from "../platforms/csaf";
import { csvUpload } from "../platforms/csv-upload";
import { medisao } from "../platforms/medisao";
import { ordr } from "../platforms/ordr";
import { partner } from "../platforms/partner";
import { serviceNow } from "../platforms/servicenow";
import { teamplayFleet } from "../platforms/teamplay-fleet";
import type { Category } from "../types";
import { hasResourceModules, moduleForResource } from "./sync/resources";
import type { AnyConnectorModule } from "./types";

/**
 * Every platform VIPER knows how to run, keyed by the enum on the row.
 */
export const registry: Partial<Record<PlatformEnum, AnyConnectorModule>> = {
  AI: ai,
  PARTNER: partner,
  FLEET: teamplayFleet,
  MEDISAO: medisao,
  CSAF: csaf,
  CSV_UPLOAD: csvUpload,
  SERVICENOW: serviceNow,
  ORDR: ordr,
};

export const requirePlatform = (platform: PlatformEnum): AnyConnectorModule => {
  const module = registry[platform];
  if (!module) {
    throw new Error(
      `No platform module is registered for ${platform}. Registered: ${Object.keys(
        registry,
      )}`,
    );
  }
  return module;
};

export const displayNameFor = (platform: PlatformEnum): string =>
  registry[platform]?.definition.displayName ?? platform;

export const categoriesFor = (platform: PlatformEnum): Category[] =>
  registry[platform]?.definition.categories ?? [];

const registeredModules = (): AnyConnectorModule[] =>
  Object.values(registry) as AnyConnectorModule[];

/** False only for a platform whose `definition.feature` flag is off. */
export const isPlatformEnabled = (platform: PlatformEnum): boolean => {
  const feature = registry[platform]?.definition.feature;
  return feature === undefined || isEnabled(feature);
};

/** The platforms a user can see and add. */
export const enabledModules = (): AnyConnectorModule[] =>
  registeredModules().filter(({ definition }) =>
    isPlatformEnabled(definition.platform),
  );

/** The platforms whose integrations the cron never syncs. */
export const platformsCronSkips = (): PlatformEnum[] =>
  registeredModules()
    .map(({ definition }) => definition)
    .filter((d) => d.unscheduled || !isPlatformEnabled(d.platform))
    .map(({ platform }) => platform);

/**
 * How this platform's recorded snapshots become Notifications, if it records
 * any. Undefined for a platform that has no notifications resource.
 */
export const sourceAdapterFor = (
  platform: PlatformEnum,
): SourceRecordAdapter | undefined =>
  registry[platform]?.notifications?.sourceRecords;

/** The platform author's own sense of how fast this resource moves. */
export const defaultSyncEveryFor = (
  platform: PlatformEnum,
  resource: ResourceType,
): number | null => {
  const module = registry[platform];
  if (!module) return null;
  return (
    moduleForResource(module, resource)?.defaultSyncEvery ??
    module.defaultSyncEvery ??
    null
  );
};

// load-time assertion
for (const [key, module] of Object.entries(registry)) {
  if (module && module.definition.platform !== key) {
    throw new Error(
      `Registry key "${key}" does not match definition.platform "${module.definition.platform}".`,
    );
  }
  if (
    module &&
    hasResourceModules(module) &&
    !module.definition.unscheduled &&
    !module.createSession
  ) {
    throw new Error(`${key} has resource modules but no createSession.`);
  }
}
