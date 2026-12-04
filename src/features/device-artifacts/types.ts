import { z } from "zod";
import { externalMappingSelect } from "@/features/integrations/core/urls";
import { PlatformEnum } from "@/generated/prisma";
import {
  createPaginatedResponseSchema,
  paginationInputSchema,
} from "@/lib/pagination";
import {
  createIntegrationInputSchema,
  deviceGroupMatchingResponseSchema,
  deviceInputSchema,
  userIncludeSelect,
  userSchema,
} from "@/lib/schemas";
import {
  artifactInputSchema,
  artifactWrapperSelect,
  artifactWrapperWithUrlsSchema,
} from "../artifacts/types";
import { UPLOAD_SCOPES } from "./upload-scope";

const canonicalRefInclude = {
  select: { canonicalName: true, canonicalDisplayName: true },
} as const;

const matchingInclude = {
  include: {
    manufacturer: canonicalRefInclude,
    product: canonicalRefInclude,
    version: canonicalRefInclude,
  },
} as const;

export const deviceArtifactInputSchema = z.object({
  device: deviceInputSchema.describe("The device that this artifact is for."),
  role: z.string().min(1, "Role is required"),
  description: z.string().min(1, "Description is required"),
  artifacts: z
    .array(artifactInputSchema)
    .min(1, "at least one artifact is required"),
});

export const assetDeviceArtifactsInputSchema = paginationInputSchema.extend({
  assetId: z.string(),
});

/**
 * One file per record. The size is signed into the upload URL. `Artifact.size`
 * is a Prisma `Int`, so a file over 2 GiB cannot be stored.
 */
export const createForAssetInputSchema = z.object({
  assetId: z.string(),
  scope: z.enum(UPLOAD_SCOPES),
  files: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(255),
        size: z
          .int()
          .positive()
          .max(2 ** 31 - 1),
      }),
    )
    .min(1)
    .max(25),
});

export const integrationDeviceArtifactInputSchema =
  createIntegrationInputSchema(deviceArtifactInputSchema);

export const deviceArtifactUpdateSchema = z.object({
  id: z.string(),
  role: z.string().min(1, "Role is required").optional(),
  description: z.string().optional(),
  device: deviceInputSchema.optional(),
});

export const deviceArtifactResponseSchema = z.object({
  id: z.string(),
  role: z.string(),
  externalMappings: z.array(
    z.object({
      externalId: z.string(),
      upstreamApi: z.string().nullable(),
      webUrl: z.string().nullable(),
      integration: z.object({
        id: z.string(),
        name: z.string(),
        platform: z.enum(PlatformEnum),
      }),
    }),
  ),
  description: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  user: userSchema.nullable(),
  deviceGroupMatchings: z.array(deviceGroupMatchingResponseSchema),
  artifacts: z.array(artifactWrapperWithUrlsSchema),
});
export type DeviceArtifactResponse = z.infer<
  typeof deviceArtifactResponseSchema
>;

const uploadInstructionsSchema = z.object({
  artifactName: z.string(),
  uploadUrl: z.string().url(),
  requiredHeader: z.string(),
});

export const deviceArtifactUploadResponseSchema = z.object({
  deviceArtifact: deviceArtifactResponseSchema,
  uploadInstructions: z.array(uploadInstructionsSchema),
});

export const paginatedDeviceArtifactResponseSchema =
  createPaginatedResponseSchema(deviceArtifactResponseSchema);

export const deviceArtifactInclude = {
  user: userIncludeSelect,
  deviceGroupMatchings: matchingInclude,
  artifacts: artifactWrapperSelect,
  externalMappings: externalMappingSelect,
};
