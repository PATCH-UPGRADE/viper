import "server-only";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { z } from "zod";
import type { artifactInputSchema } from "@/features/artifacts/types";

type ArtifactInput = z.infer<typeof artifactInputSchema>;

/**
 * Central S3 client used across Viper
 */
export const s3Client = new S3Client({
  region: process.env.AWS_REGION,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
  },
  ...(process.env.S3_ENDPOINT && {
    endpoint: process.env.S3_ENDPOINT,
    forcePathStyle: true,
  }),
});

/**
 * Handler for hex MD5
 * S3 requires Base64 MD5 in Content-MD5 header
 */
export function normalizeMd5(hash: string): string {
  const isHex = /^[0-9a-fA-F]{32}$/.test(hash);
  if (isHex) {
    return Buffer.from(hash, "hex").toString("base64");
  }
  return hash;
}

/**
 * Process artifacts for uploading to S3
 */
export const processArtifactHosting = async (artifacts: ArtifactInput[]) => {
  const uploadInstructions: {
    artifactName: string;
    uploadUrl: string;
    requiredHeader: string;
  }[] = [];

  const processedArtifacts = await Promise.all(
    artifacts.map(async (art) => {
      if (art.hash && art.size && !art.downloadUrl) {
        const requiredHeader = normalizeMd5(art.hash);
        const { uploadUrl, s3Key } = await generateUploadUrl(
          art.name ?? "artifact",
          art.size,
          requiredHeader,
        );

        uploadInstructions.push({
          artifactName: art.name ?? "artifact",
          uploadUrl,
          requiredHeader,
        });
        return {
          ...art,
          downloadUrl: buildDownloadUrl(s3Key),
        };
      }
      return art;
    }),
  );
  return { processedArtifacts, uploadInstructions };
};

/**
 * Generates a presigned S3 PUT URL for uploading an artifact. With a Base64
 * MD5, S3 rejects a body that does not match it, and the uploader must send
 * it as `Content-MD5`. Without one, a browser upload, the PUT is accepted as
 * sent. The URL expires after one hour.
 */
export async function generateUploadUrl(
  fileName: string,
  size: number,
  contentMd5?: string,
) {
  const fileId = crypto.randomUUID();
  // The key is stored as a plain URL, so it must hold only URL-safe characters.
  const s3Key = `artifacts/${fileId}-${fileName.replace(/[^A-Za-z0-9._-]/g, "_")}`;

  const command = new PutObjectCommand({
    Bucket: process.env.S3_BUCKET_NAME,
    Key: s3Key,
    ContentLength: size,
    ...(contentMd5 && { ContentMD5: contentMd5 }),
    ContentType: "application/octet-stream",
  });

  const uploadUrl = await getSignedUrl(s3Client, command, { expiresIn: 3600 });
  return { uploadUrl, s3Key };
}

/**
 *
 * Builds an S3 download URL for a given artifact
 */
export function buildDownloadUrl(key: string): string {
  if (process.env.S3_ENDPOINT) {
    return `${process.env.S3_ENDPOINT}/${process.env.S3_BUCKET_NAME}/${key}`;
  }
  if (!process.env.AWS_REGION) {
    throw new Error("Missing AWS Region");
  }
  return `https://${process.env.S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;
}

/** Reverse of buildDownloadUrl — extracts the S3 object key from a stored download URL. */
export function keyFromDownloadUrl(url: string): string {
  const endpoint = process.env.S3_ENDPOINT;
  const bucket = process.env.S3_BUCKET_NAME!;
  if (endpoint) {
    const prefix = `${endpoint}/${bucket}/`;
    return url.startsWith(prefix) ? url.slice(prefix.length) : url;
  }
  if (!process.env.AWS_REGION) {
    throw new Error("Missing AWS Region");
  }
  const prefix = `https://${bucket}.s3.${process.env.AWS_REGION}.amazonaws.com/`;
  return url.startsWith(prefix) ? url.slice(prefix.length) : url;
}

/** Authenticated S3 download — works with private buckets (MinIO and AWS). */
export async function downloadBufferFromS3(key: string): Promise<Buffer> {
  const { Body } = await s3Client.send(
    new GetObjectCommand({ Bucket: process.env.S3_BUCKET_NAME!, Key: key }),
  );
  if (!Body) throw new Error(`Empty S3 response for key: ${key}`);
  return Buffer.from(await Body.transformToByteArray());
}

/** Removes one object from S3. Succeeds when the key is already gone. */
export async function deleteFromS3(key: string): Promise<void> {
  await s3Client.send(
    new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET_NAME!, Key: key }),
  );
}

/**
 * Server-side buffer upload to S3. Returns the public download URL.
 * Use this for server-originated uploads (e.g. Inngest functions).
 * For client-side uploads use generateUploadUrl() instead.
 */
export async function uploadBufferToS3(
  buffer: Buffer,
  key: string,
  contentType: string,
  contentMd5?: string,
): Promise<string> {
  await s3Client.send(
    new PutObjectCommand({
      Bucket: process.env.S3_BUCKET_NAME,
      Key: key,
      Body: buffer,
      ContentType: contentType,
      ...(contentMd5 && { ContentMD5: contentMd5 }),
    }),
  );
  return buildDownloadUrl(key);
}
