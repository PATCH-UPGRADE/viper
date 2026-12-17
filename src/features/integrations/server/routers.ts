import "server-only";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { type Prisma, ResourceType, SubmissionState } from "@/generated/prisma";
import { inngest } from "@/inngest/client";
import prisma from "@/lib/db";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";
import { requireExistence } from "@/trpc/middleware";
import { decryptCredentials } from "../core/credentials";
import {
  categoriesFor,
  defaultSyncEveryFor,
  displayNameFor,
  isPlatformEnabled,
  requirePlatform,
} from "../core/registry";
import { suggestedPlatforms } from "../core/suggestions";
import { effectiveSyncEvery } from "../core/sync/cadence";
import { resourcesFor } from "../core/sync/resources";
import type { AnyConnectorModule } from "../core/types";
import { type IntegrationFormValues, integrationInputSchema } from "../types";
import {
  asBadRequest,
  createIntegration,
  integrationsInclude,
  omitCredentials,
  toCredentialBlob,
  toRowShape,
} from "./create-integration";

const integrationListSelect = {
  id: true,
  name: true,
  platform: true,
  syncEvery: true,
  config: true,
  enabled: true,
  resourceSyncs: integrationsInclude.resourceSyncs,
  _count: {
    select: {
      assetMappings: true,
      vulnerabilityRecordMappings: true,
      deviceArtifactMappings: true,
      remediationMappings: true,
      workOrderMappings: true,
      sourceRecordMappings: true,
    },
  },
} as const satisfies Prisma.IntegrationSelect;

type IntegrationListRow = Prisma.IntegrationGetPayload<{
  select: typeof integrationListSelect;
}>;

/** How many records of each resource type an integration has brought in, read from its External*Mapping rows. */
const recordCountsOf = (
  counts: IntegrationListRow["_count"],
): Record<ResourceType, number> => ({
  [ResourceType.Asset]: counts.assetMappings,
  [ResourceType.Vulnerability]: counts.vulnerabilityRecordMappings,
  [ResourceType.DeviceArtifact]: counts.deviceArtifactMappings,
  [ResourceType.Remediation]: counts.remediationMappings,
  [ResourceType.WorkOrder]: counts.workOrderMappings,
  [ResourceType.SourceRecord]: counts.sourceRecordMappings,
});

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Drops the old `authentication` when `authType` changes — the auth union has no cross-check against it, so stale fields could otherwise validate as the wrong variant. */
const mergeCredentialPatch = (
  existing: unknown,
  partial: Record<string, unknown>,
): Record<string, unknown> => {
  const base = isPlainObject(existing) ? existing : {};
  const discriminatorChanged =
    "authType" in partial && partial.authType !== base.authType;
  const mergeBase = discriminatorChanged
    ? { ...base, authentication: undefined }
    : base;

  const merged: Record<string, unknown> = { ...mergeBase };
  for (const [key, value] of Object.entries(partial)) {
    const baseValue = mergeBase[key];
    merged[key] =
      isPlainObject(value) && isPlainObject(baseValue)
        ? { ...baseValue, ...value }
        : value;
  }
  return merged;
};

/** Takes the already-fetched blob rather than fetching it itself, so a transient DB read failure surfaces as a server error, not a 400 from `asBadRequest`. */
const credentialsPatch = (
  module: AnyConnectorModule,
  data: IntegrationFormValues,
  existingBlob: Uint8Array | null,
) => {
  if (!data.credentials) return {};
  const existing = existingBlob ? decryptCredentials(existingBlob) : null;
  const merged = mergeCredentialPatch(existing, data.credentials);
  return { credentials: toCredentialBlob(module, merged) };
};

/** The hosts that a config points to, by field. Not `origin`, which is "null" for a git URL. */
const configHosts = (config: unknown): Map<string, string> =>
  new Map(
    Object.entries(isPlainObject(config) ? config : {}).flatMap(
      ([key, value]) => {
        const url = typeof value === "string" ? URL.parse(value) : null;
        return url?.host ? [[key, `${url.protocol}//${url.host}`]] : [];
      },
    ),
  );

const pointsToNewHost = (previous: unknown, next: unknown): boolean => {
  const previousHosts = configHosts(previous);
  return [...configHosts(next)].some(
    ([key, host]) => previousHosts.get(key) !== host,
  );
};

const requireIntegration = async (id: string) => {
  const existing = await prisma.integration.findUnique({
    where: { id },
    select: { id: true, platform: true, config: true },
  });
  return requireExistence(existing, "Integration");
};

export const integrationsRouter = createTRPCRouter({
  // Every integration, unpaginated: the connectors page counts and filters the whole set, and a
  // hospital's connector list is small.
  getMany: protectedProcedure.query(async () => {
    const rows: IntegrationListRow[] = await prisma.integration.findMany({
      select: integrationListSelect,
      orderBy: { createdAt: "desc" },
    });

    const now = new Date();
    return rows.map(({ _count, ...integration }) => ({
      ...integration,
      recordCounts: recordCountsOf(_count),
      platformLabel: displayNameFor(integration.platform),
      categories: categoriesFor(integration.platform),
      resourceSyncs: integration.resourceSyncs.map((sync) => ({
        ...sync,
        // A resource row doesn't see its parent's syncEvery, so isOverridden has to check both.
        isOverridden: sync.syncEvery !== null || integration.syncEvery !== null,
        effectiveSyncEvery: effectiveSyncEvery(
          sync.syncEvery,
          integration.syncEvery,
          defaultSyncEveryFor(integration.platform, sync.resource),
        ),
        // Same "due" check the cron uses, against the server's clock.
        isDue: sync.nextSyncAt === null || sync.nextSyncAt <= now,
      })),
    }));
  }),

  getSuggestions: protectedProcedure.query(() => suggestedPlatforms()),

  create: protectedProcedure
    .input(integrationInputSchema)
    .mutation(({ ctx, input }) => createIntegration(input, ctx.auth.user.id)),

  update: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        data: integrationInputSchema,
      }),
    )
    .mutation(async ({ input }) => {
      const { id, data } = input;
      const integration = requireExistence(
        await prisma.integration.findUnique({
          where: { id },
          select: { platform: true, config: true, credentials: true },
        }),
        "Integration",
      );
      // Platform is fixed at creation — ignore whatever the client sent and
      // keep using what's actually stored.
      const { row, module, config } = asBadRequest(() =>
        toRowShape({ ...data, platform: integration.platform }),
      );
      // The stored credentials were given for the stored host, so a new host
      // never receives them.
      const isNewHost = pointsToNewHost(integration.config, config);
      if (
        isNewHost &&
        integration.credentials &&
        !module.definition.credentialSchema.safeParse(data.credentials ?? {})
          .success
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The URL has a new host. Enter all the credentials again.",
        });
      }
      const credentials = asBadRequest(() =>
        credentialsPatch(
          module,
          data,
          isNewHost ? null : integration.credentials,
        ),
      );
      const resources = asBadRequest(() => resourcesFor(module, config));

      return prisma.integration.update({
        where: { id },
        data: {
          ...row,
          // credentialsPatch returns {} when omitted, so this spread is a no-op — keeps the stored value.
          ...credentials,
          resourceSyncs: {
            updateMany: {
              where: { resource: { notIn: resources } },
              data: { enabled: false },
            },
            upsert: resources.map((resource) => ({
              where: {
                integrationId_resource: { integrationId: id, resource },
              },
              // A newly-implied resource starts enabled; an existing row's toggle (setResourceSyncEnabled) must not be reset here.
              create: { resource },
              update: {},
            })),
          },
        },
        include: integrationsInclude,
        omit: omitCredentials,
      });
    }),

  remove: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input }) => {
      await requireIntegration(input.id);

      // A work order pointing here is cleared by ON DELETE SET NULL, which is
      // right for one already filed or still waiting. It is not right mid-flight:
      // the submission job would lose the row it is authenticating against and
      // fail halfway through a batch, having already filed some of it.
      const inFlight = await prisma.workOrderTicket.count({
        where: {
          targetIntegrationId: input.id,
          submissionState: SubmissionState.SUBMITTING,
        },
      });
      if (inFlight > 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `${inFlight} work order(s) are being filed on this integration right now. Wait for them to finish, then remove it.`,
        });
      }

      return prisma.integration.delete({
        where: { id: input.id },
        omit: omitCredentials,
      });
    }),

  // Kill switch for the whole integration — `update` requires a full, platform-validated payload instead.
  setEnabled: protectedProcedure
    .input(z.object({ id: z.string(), enabled: z.boolean() }))
    .mutation(async ({ input }) => {
      const integration = await requireIntegration(input.id);
      const update = {
        where: { id: input.id },
        data: { enabled: input.enabled },
        omit: omitCredentials,
      };
      if (!input.enabled) return prisma.integration.update(update);

      // An integration with every stream paused would stay paused after "Resume", so resuming
      // it resumes all of its streams. If any stream is still on, the others keep their state.
      // Only the streams its config still implies count: `update` disables a stream whose
      // resource the config dropped, and resuming must not bring that stream back.
      const current = {
        integrationId: input.id,
        resource: {
          in: asBadRequest(() =>
            resourcesFor(
              requirePlatform(integration.platform),
              integration.config,
            ),
          ),
        },
      };
      return prisma.$transaction(async (tx) => {
        const running = await tx.integrationResourceSync.count({
          where: { ...current, enabled: true },
        });
        if (running === 0) {
          await tx.integrationResourceSync.updateMany({
            where: current,
            data: { enabled: true },
          });
        }
        return tx.integration.update(update);
      });
    }),

  setResourceSyncEnabled: protectedProcedure
    .input(
      z.object({
        integrationId: z.string(),
        resource: z.enum(ResourceType),
        enabled: z.boolean(),
      }),
    )
    .mutation(async ({ input }) => {
      const where = {
        integrationId_resource: {
          integrationId: input.integrationId,
          resource: input.resource,
        },
      };
      const existing = await prisma.integrationResourceSync.findUnique({
        where,
        select: { integrationId: true },
      });
      requireExistence(existing, "Resource sync");
      return prisma.integrationResourceSync.update({
        where,
        data: { enabled: input.enabled },
      });
    }),

  triggerSync: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input }) => {
      const integration = await prisma.integration.findFirst({
        where: { id: input.id, enabled: true },
        select: {
          id: true,
          platform: true,
          resourceSyncs: {
            where: { enabled: true },
            select: { resource: true },
          },
        },
      });
      if (!integration || !isPlatformEnabled(integration.platform)) {
        throw new TRPCError({ code: "NOT_FOUND" });
      }
      const { definition } = requirePlatform(integration.platform);
      if (definition.unscheduled) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${definition.displayName} has no scheduled sync`,
        });
      }
      if (integration.resourceSyncs.length === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "No enabled resources to sync",
        });
      }

      await inngest.send(
        integration.resourceSyncs.map((sync) => ({
          name: "integration/sync.requested" as const,
          data: { integrationId: input.id, resource: sync.resource },
        })),
      );

      return { success: true };
    }),
});
