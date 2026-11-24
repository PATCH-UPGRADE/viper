import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { type Prisma, ResourceType } from "@/generated/prisma";
import prisma from "@/lib/db";
import {
  type DeviceIdentity,
  deviceIdentitySelect,
} from "@/lib/device-matching";
import { type PaginationInput, paginationInputSchema } from "@/lib/pagination";
import {
  assetWhereForMatchings,
  createArtifactWrappers,
  fetchPaginated,
  findMatchingIdsForDevice,
  findOrCreateMatching,
  findVersionIdentity,
  processIntegrationToken,
  resolveMatchingIdForDevice,
  transformArtifactWrapper,
} from "@/lib/router-utils";
import {
  buildDownloadUrl,
  generateUploadUrl,
  processArtifactHosting,
} from "@/lib/s3";
import { integrationResponseSchema } from "@/lib/schemas";
import {
  baseProcedure,
  createTRPCRouter,
  protectedProcedure,
} from "@/trpc/init";
import { requireExistence, requireOwnership } from "@/trpc/middleware";
import {
  assetDeviceArtifactsInputSchema,
  createForAssetInputSchema,
  deviceArtifactInclude,
  deviceArtifactInputSchema,
  deviceArtifactResponseSchema,
  deviceArtifactUpdateSchema,
  deviceArtifactUploadResponseSchema,
  integrationDeviceArtifactInputSchema,
  paginatedDeviceArtifactResponseSchema,
} from "../types";
import { scopeMatchingsForAsset } from "../upload-scope";
import { processDeviceArtifactIntegrationSync } from "./integration-sync";
import {
  requestArtifactNoteExtraction,
  requestArtifactNoteExtractions,
} from "./request-note-extraction";

// TODO: do something DRY with `createSearchFilter` in other routers
const createSearchFilter = (search: string) => {
  const insensitive = { contains: search, mode: "insensitive" as const };
  return search
    ? {
        OR: [
          { role: insensitive },
          { description: insensitive },
          {
            artifacts: {
              some: {
                latestArtifact: {
                  OR: [{ name: insensitive }, { downloadUrl: insensitive }],
                },
              },
            },
          },
        ],
      }
    : {};
};

/**
 * One page of the device artifacts whose matchings apply to a device, by the
 * loose rule: a device with no version still gets its product's documents.
 */
async function paginateDeviceArtifactsForDevice(
  device: DeviceIdentity,
  input: PaginationInput,
) {
  const matchingIds = await findMatchingIdsForDevice(device);
  const idFilter = {
    deviceGroupMatchings: { some: { id: { in: matchingIds } } },
  };
  const result = await fetchPaginated(prisma.deviceArtifact, input, {
    where: input.search
      ? { AND: [createSearchFilter(input.search), idFilter] }
      : idFilter,
    include: deviceArtifactInclude,
  });
  return {
    ...result,
    items: result.items.map(transformArtifactWrapper),
  };
}

export const deviceArtifactsRouter = createTRPCRouter({
  // GET /api/deviceArtifacts - List all deviceArtifacts (any authenticated user can see all)
  getMany: protectedProcedure
    .input(paginationInputSchema)
    .meta({
      openapi: {
        method: "GET",
        path: "/deviceArtifacts",
        tags: ["DeviceArtifacts"],
        summary: "List DeviceArtifacts",
        description:
          "Get all deviceArtifacts. Any authenticated user can view all deviceArtifacts.",
      },
    })
    .output(paginatedDeviceArtifactResponseSchema)
    .query(async ({ input }) => {
      const { search } = input;
      const searchFilter = createSearchFilter(search);

      const result = await fetchPaginated(prisma.deviceArtifact, input, {
        where: searchFilter,
        include: deviceArtifactInclude,
      });

      return {
        ...result,
        items: result.items.map(transformArtifactWrapper),
      };
    }),

  // GET /api/versions/{id}/deviceArtifacts - DeviceArtifacts whose matchings
  // apply to one product version
  getManyByVersion: protectedProcedure
    .input(paginationInputSchema.extend({ id: z.string() }))
    .meta({
      openapi: {
        method: "GET",
        path: "/versions/{id}/deviceArtifacts",
        tags: ["DeviceArtifacts", "Versions"],
        summary: "List DeviceArtifacts by Version",
        description:
          "Get the DeviceArtifacts whose matching rules apply to one product version.",
      },
    })
    .output(paginatedDeviceArtifactResponseSchema)
    .query(async ({ input }) => {
      const version = requireExistence(
        await findVersionIdentity(input.id),
        "Version",
      );
      return paginateDeviceArtifactsForDevice(version, input);
    }),

  // The device artifacts whose matchings apply to an asset, for the asset
  // drawer. Drawer-only, so it is not on the external API or the chat tool.
  getManyByAsset: protectedProcedure
    .input(assetDeviceArtifactsInputSchema)
    .output(paginatedDeviceArtifactResponseSchema)
    .query(async ({ input }) => {
      const asset = requireExistence(
        await prisma.asset.findUnique({
          where: { id: input.assetId },
          select: deviceIdentitySelect,
        }),
        "Asset",
      );
      return paginateDeviceArtifactsForDevice(asset, input);
    }),

  // The scopes an upload from the asset drawer can apply to, each with the
  // number of assets it covers, so the dialog can say what a choice means.
  uploadScopes: protectedProcedure
    .input(z.object({ assetId: z.string() }))
    .query(async ({ input }) => {
      const asset = requireExistence(
        await prisma.asset.findUnique({
          where: { id: input.assetId },
          select: { manufacturerId: true, productId: true, versionId: true },
        }),
        "Asset",
      );
      return Promise.all(
        scopeMatchingsForAsset(asset).map(async ({ scope, matching }) => ({
          scope,
          // Loose, as getManyByAsset lists, so the count names the assets
          // whose Documentation tab will show the files.
          assetCount: await prisma.asset.count({
            where: await assetWhereForMatchings([matching], { loose: true }),
          }),
        })),
      );
    }),

  // Documents dropped on the asset drawer. One record per file, on the one
  // matching the chosen scope stands for, each with a presigned PUT URL the
  // browser uploads to. The server never receives the bytes, which keeps the
  // route under a function body limit on any host.
  createForAsset: protectedProcedure
    .input(createForAssetInputSchema)
    .mutation(async ({ ctx, input }) => {
      const asset = requireExistence(
        await prisma.asset.findUnique({
          where: { id: input.assetId },
          select: { manufacturerId: true, productId: true, versionId: true },
        }),
        "Asset",
      );
      const matching = scopeMatchingsForAsset(asset).find(
        (pair) => pair.scope === input.scope,
      )?.matching;
      if (!matching) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `This asset has no ${input.scope} to apply the documents to`,
        });
      }
      const matchingId = await findOrCreateMatching(matching);
      const userId = ctx.auth.user.id;

      // Every URL first, then every record in one transaction: a failure
      // leaves no record the client never heard of and cannot discard.
      const targets = await Promise.all(
        input.files.map(async (file) => {
          const { uploadUrl, s3Key } = await generateUploadUrl(
            file.name,
            file.size,
          );
          return { file, uploadUrl, downloadUrl: buildDownloadUrl(s3Key) };
        }),
      );
      const ids = await prisma.$transaction(async (tx) => {
        const ids: string[] = [];
        for (const { file, downloadUrl } of targets) {
          const deviceArtifact = await tx.deviceArtifact.create({
            data: {
              role: "Documentation",
              description: file.name,
              deviceGroupMatchings: { connect: [{ id: matchingId }] },
              userId,
            },
          });
          await createArtifactWrappers(
            tx,
            [
              {
                name: file.name,
                artifactType: "Documentation",
                downloadUrl,
                size: file.size,
              },
            ],
            deviceArtifact.id,
            "deviceArtifactId",
            userId,
          );
          ids.push(deviceArtifact.id);
        }
        return ids;
      });

      // The extractor polls S3 for the PDF, so it tolerates an upload that
      // finishes after this returns.
      await requestArtifactNoteExtractions(ids);
      return {
        uploads: targets.map((target, i) => ({
          deviceArtifactId: ids[i],
          name: target.file.name,
          uploadUrl: target.uploadUrl,
        })),
      };
    }),

  // GET /api/deviceArtifacts/{deviceArtifact_id} - Get single deviceArtifact (any authenticated user can access)
  getOne: protectedProcedure
    .input(z.object({ id: z.string() }))
    .meta({
      openapi: {
        method: "GET",
        path: "/deviceArtifacts/{id}",
        tags: ["DeviceArtifacts"],
        summary: "Get DeviceArtifact",
        description:
          "Get a single DeviceArtifact by ID. Any authenticated user can view any DeviceArtifact.",
      },
    })
    .output(deviceArtifactResponseSchema)
    .query(async ({ input }) => {
      const dA = await prisma.deviceArtifact.findUnique({
        where: { id: input.id },
        include: deviceArtifactInclude,
      });
      return transformArtifactWrapper(requireExistence(dA, "DeviceArtifact"));
    }),

  // POST /api/deviceArtifacts - Create deviceArtifact
  create: protectedProcedure
    .input(deviceArtifactInputSchema)
    .meta({
      openapi: {
        method: "POST",
        path: "/deviceArtifacts",
        tags: ["DeviceArtifacts"],
        summary: "Create DeviceArtifact",
        description: `
          Create a new DeviceArtifact. The authenticated user will be recorded as the creator.
          
          **Artifact hosting**
          See docs/upload_artifact.md
          `.trim(),
      },
    })
    .output(deviceArtifactUploadResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const identityMatchingId = await resolveMatchingIdForDevice(input.device);
      const matchingConnect = [{ id: identityMatchingId }];
      const userId = ctx.auth.user.id;

      // Handle S3 upload URL -- if the user included a hash/size but no downloadUrl, they want us to host it
      const { processedArtifacts, uploadInstructions } =
        await processArtifactHosting(input.artifacts);

      // Create device artifact with wrappers and initial artifacts in a transaction
      const result = await prisma.$transaction(async (tx) => {
        // Create the device artifact
        const deviceArtifact = await tx.deviceArtifact.create({
          data: {
            role: input.role,
            description: input.description,
            deviceGroupMatchings: { connect: matchingConnect },
            userId,
          },
        });

        await createArtifactWrappers(
          tx,
          processedArtifacts,
          deviceArtifact.id,
          "deviceArtifactId",
          userId,
        );

        // Fetch the complete device artifact with includes
        return tx.deviceArtifact.findUniqueOrThrow({
          where: { id: deviceArtifact.id },
          include: deviceArtifactInclude,
        });
      });

      // Kick off note extraction from any uploaded PDF documentation. The job
      // polls S3, so it tolerates hosted uploads that finish after this returns.
      await requestArtifactNoteExtraction(result.id);

      return {
        deviceArtifact: transformArtifactWrapper(result),
        uploadInstructions: uploadInstructions,
      };
    }),

  // POST - Device artifact integrations
  processIntegrationCreate: baseProcedure
    .input(integrationDeviceArtifactInputSchema)
    .meta({
      openapi: {
        method: "POST",
        path: "/deviceArtifacts/integrationUpload/{token}",
        tags: ["DeviceArtifacts"],
        summary: "Synchronize Device Artifact with integration",
        description:
          "Synchronize Device Artifacts on VIPER from a partnered platform",
      },
    })
    .output(integrationResponseSchema)
    .mutation(async ({ input }) => {
      const observedAt = new Date();
      // Validate provided token or throw error
      const { userId, integrationId } = await processIntegrationToken(
        input.token,
        ResourceType.DeviceArtifact,
      );

      return processDeviceArtifactIntegrationSync(input, {
        userId,
        integrationId,
        observedAt,
      });
    }),

  // DELETE /api/deviceArtifacts/{deviceArtifact_id} - Delete deviceArtifact (only creator can delete)
  remove: protectedProcedure
    .input(z.object({ id: z.string() }))
    .meta({
      openapi: {
        method: "DELETE",
        path: "/deviceArtifacts/{id}",
        tags: ["DeviceArtifacts"],
        summary: "Delete DeviceArtifact",
        description:
          "Delete a DeviceArtifact. Only the user who created the DeviceArtifact can delete it.",
      },
    })
    .output(deviceArtifactResponseSchema)
    .mutation(async ({ ctx, input }) => {
      // Verify ownership
      await requireOwnership(input.id, ctx.auth.user.id, "deviceArtifact");

      const deviceArtifact = await prisma.deviceArtifact.delete({
        where: { id: input.id },
        include: deviceArtifactInclude,
      });

      return transformArtifactWrapper(deviceArtifact);
    }),

  // PUT /api/deviceArtifacts/{deviceArtifact_id} - Update deviceArtifact (only creator can update)
  update: protectedProcedure
    .input(deviceArtifactUpdateSchema)
    .meta({
      openapi: {
        method: "PUT",
        path: "/deviceArtifacts/{id}",
        tags: ["DeviceArtifacts"],
        summary: "Update DeviceArtifact",
        description:
          "Update a DeviceArtifact. Only the user who created the DeviceArtifact can update it.",
      },
    })
    .output(deviceArtifactResponseSchema)
    .mutation(async ({ ctx, input }) => {
      // Verify ownership
      await requireOwnership(input.id, ctx.auth.user.id, "deviceArtifact");

      const { id, device, ...updateData } = input;

      // Prepare update data
      const data: Prisma.DeviceArtifactUpdateInput = {
        ...(updateData.role !== undefined && { role: updateData.role }),
        ...(updateData.description !== undefined && {
          description: updateData.description,
        }),
      };

      if (device) {
        data.deviceGroupMatchings = {
          set: [{ id: await resolveMatchingIdForDevice(device) }],
        };
      }

      const deviceArtifact = await prisma.deviceArtifact.update({
        where: { id },
        data,
        include: deviceArtifactInclude,
      });

      return transformArtifactWrapper(deviceArtifact);
    }),
});
