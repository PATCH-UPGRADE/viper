import "server-only";
import { NonRetriableError } from "inngest";
import { INTEGRATION_SYNC_EVERY_MIN } from "@/config/constants";
import { createCallback } from "@/features/integrations/core/callback";
import {
  decryptCredentials,
  parseAuthCredential,
  usesGenericAuth,
} from "@/features/integrations/core/credentials";
import {
  defaultSyncEveryFor,
  isPlatformEnabled,
  platformsCronSkips,
  requirePlatform,
} from "@/features/integrations/core/registry";
import { openSession } from "@/features/integrations/core/session";
import {
  computeNextSyncAt,
  effectiveSyncEvery,
} from "@/features/integrations/core/sync/cadence";
import { moduleForResource } from "@/features/integrations/core/sync/resources";
import type {
  BaseSyncCtx,
  SyncOutcome,
} from "@/features/integrations/core/types";
import { Prisma, SyncStatusEnum } from "@/generated/prisma";
import prisma from "@/lib/db";
import { inngest } from "../client";

/**
 * The two Inngest functions that drive integration syncs.
 *
 * Platform-agnostic on purpose: everything specific reaches this file through
 * the registry. Adding a platform should not make changes here.
 */

export const syncAllIntegrations = inngest.createFunction(
  { id: "sync-all-integrations" },
  { cron: `*/${INTEGRATION_SYNC_EVERY_MIN} * * * *` }, // Run every 5 minutes
  async ({ step }) => {
    //  integration.enabled  — the whole connection is switched off
    //  resourceSync.enabled — this one resource is switched off
    //  nextSyncAt           — when this resource is next due (null = due now)
    const due = await step.run("fetch-due-resource-syncs", async () =>
      prisma.integrationResourceSync.findMany({
        where: {
          enabled: true,
          integration: {
            enabled: true,
            platform: {
              notIn: platformsCronSkips(),
            },
          },
          OR: [{ nextSyncAt: null }, { nextSyncAt: { lte: new Date() } }],
        },
        select: { integrationId: true, resource: true },
      }),
    );

    if (due.length > 0) {
      await step.sendEvent(
        "trigger-syncs",
        due.map((sync) => ({
          name: "integration/sync.requested" as const,
          data: { integrationId: sync.integrationId, resource: sync.resource },
        })),
      );
    }

    return { syncedCount: due.length };
  },
);

export const syncIntegration = inngest.createFunction(
  {
    id: "sync-integration",
    concurrency: {
      key: "event.data.integrationId + event.data.resource",
      limit: 1,
    },
  },
  { event: "integration/sync.requested" },
  async ({ event, step }) => {
    const { integrationId, resource } = event.data;

    // ---- 1. Load ---------------------------------------------------------
    // Only JSON-safe, non-secret facts leave this step.
    const loaded = await step.run("load-integration", async () => {
      const integration = await prisma.integration.findUnique({
        where: { id: integrationId },
        omit: { credentials: true },
        include: { resourceSyncs: { where: { resource } } },
      });
      if (!integration) return null;

      const resourceSync = integration.resourceSyncs[0] ?? null;
      return {
        platform: integration.platform,
        syncEvery: integration.syncEvery,
        cursor: (resourceSync?.cursor ?? null) as unknown,
        // Dates cross the step boundary as strings; step 3 rehydrates.
        lastSuccessfulSync:
          resourceSync?.lastSuccessfulSync?.toISOString() ?? null,
        consecutiveFailures: resourceSync?.consecutiveFailures ?? 0,
        resourceSyncEvery: resourceSync?.syncEvery ?? null,
      };
    });

    if (!loaded) {
      throw new NonRetriableError(`Integration ${integrationId} not found`);
    }
    if (!isPlatformEnabled(loaded.platform)) {
      return { skipped: "platform feature is off" };
    }

    // ---- 2. Claim the attempt, before doing any work ---------------------
    // Compute when to sync next so that if we get an error, we know when to
    // retry
    const { seconds } = await step.run("claim-attempt", async () => {
      const seconds = effectiveSyncEvery(
        loaded.resourceSyncEvery,
        loaded.syncEvery,
        // A registry read, but only a number crosses the boundary.
        defaultSyncEveryFor(loaded.platform, resource),
      );
      // `consecutiveFailures` is only incremented in step 4, so it doesn't yet
      // count the attempt being scheduled here. Add it, or every failure's
      // penalty would land one attempt late and the first would not back off.
      const nextSyncAt = computeNextSyncAt(
        seconds,
        loaded.consecutiveFailures + 1,
      );

      await prisma.integrationResourceSync.upsert({
        where: { integrationId_resource: { integrationId, resource } },
        create: {
          integrationId,
          resource,
          status: SyncStatusEnum.Pending,
          lastAttemptAt: new Date(),
          nextSyncAt,
        },
        update: {
          status: SyncStatusEnum.Pending,
          errorMessage: null,
          warningMessage: null,
          lastAttemptAt: new Date(),
          nextSyncAt,
        },
      });

      return { seconds };
    });

    // ---- 3. Run the strategy ---------------------------------------------
    const outcome = await step.run("run-sync-strategy", async () => {
      try {
        const module = requirePlatform(loaded.platform);

        // One read, so an edit during the sync cannot pair the credentials of
        // one version with the URL of another.
        const row = await prisma.integration.findUniqueOrThrow({
          where: { id: integrationId },
          select: { config: true, credentials: true },
        });
        const config = module.definition.configSchema.parse(row.config);
        const decrypted = row.credentials
          ? decryptCredentials(row.credentials)
          : null;
        const creds = module.definition.credentialSchema.parse(
          usesGenericAuth(module.definition.credentialSchema)
            ? parseAuthCredential(decrypted, integrationId)
            : (decrypted ?? {}),
        );

        const base: BaseSyncCtx = {
          integrationId,
          config,
          creds,
          observedAt: new Date(),
          cursor: loaded.cursor,
          lastSuccessfulSync: loaded.lastSuccessfulSync
            ? new Date(loaded.lastSuccessfulSync)
            : null,
          callback: () => createCallback(integrationId, resource),
        };

        // A resource module knows how to sync itself; a platform without one syncs
        // at the platform level. Neither means the module is misconfigured, not
        // that this tick should be quietly absorbed.
        const resourceModule = moduleForResource(module, resource);
        let result: SyncOutcome;
        if (resourceModule) {
          result = await resourceModule.sync({
            ...base,
            session: openSession(module, base),
          });
        } else if (module.sync) {
          result = await module.sync({ ...base, resource });
        } else {
          throw new Error(`${loaded.platform} has no sync for ${resource}`);
        }
        return {
          ok: true as const,
          cursor: (result.cursor ?? null) as unknown,
          pending: result.pending ?? false,
          warning: result.warning ?? null,
        };
      } catch (error) {
        return {
          ok: false as const,
          errorMessage:
            error instanceof Error ? error.message : "Unknown error",
        };
      }
    });

    // ---- 4. Persist the outcome ------------------------------------------
    await step.run("finalize-sync", async () => {
      if (!outcome.ok) {
        await prisma.integrationResourceSync.update({
          where: { integrationId_resource: { integrationId, resource } },
          data: {
            status: SyncStatusEnum.Error,
            errorMessage: outcome.errorMessage,
            consecutiveFailures: { increment: 1 },
          },
        });
        return;
      }

      // A push platform hands off rather than fetching: the work finishes when
      // the callback lands, so a successful hand-off stays Pending for
      // `upsertResourceSync` to close out. Only a failed hand-off is terminal
      // here, because no callback will ever fire for one.
      //
      // The status is left alone, but the schedule still needs clearing: step 2
      // claimed this attempt assuming it would fail, and `upsertResourceSync`
      // never writes `nextSyncAt`. Without this a healthy push platform would
      // tick at twice its configured interval, forever.
      if (outcome.pending) {
        await prisma.integrationResourceSync.update({
          where: { integrationId_resource: { integrationId, resource } },
          data: { nextSyncAt: computeNextSyncAt(seconds, 0) },
        });
        return;
      }

      await prisma.integrationResourceSync.update({
        where: { integrationId_resource: { integrationId, resource } },
        data: {
          status: SyncStatusEnum.Success,
          errorMessage: null,
          warningMessage: outcome.warning,
          lastSuccessfulSync: new Date(),
          consecutiveFailures: 0,
          // Step 2 claimed this attempt with a backed-off `nextSyncAt`, and
          // nothing else rewrites it. Clearing the backoff here is what puts a
          // recovered resource back on its normal interval instead of making
          // it serve out the penalty for failures it just recovered from.
          nextSyncAt: computeNextSyncAt(seconds, 0),
          // A Json? column needs DbNull to be cleared; plain null is a type error.
          cursor:
            outcome.cursor === null
              ? Prisma.DbNull
              : (outcome.cursor as Prisma.InputJsonValue),
        },
      });
    });

    return { success: outcome.ok, pending: outcome.ok && outcome.pending };
  },
);
