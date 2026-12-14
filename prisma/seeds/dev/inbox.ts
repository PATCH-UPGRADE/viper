import { ConfidenceLevel, SourceChannel } from "@/generated/prisma";
import prisma from "@/lib/db";
import { sourceContentHash } from "@/lib/source-hash";

const SKIPPED_RAW = {
  from: "demo-advisories@example.com",
  subject: "Demo advisory for a device the hospital does not own yet",
};
const SKIPPED_MARKDOWN =
  "# Demo advisory\n\nA hypothetical advisory, seeded for local testing";

/**
 * A source record the pipeline skipped: it names a device group with no seeded
 * asset, so it has no notification. Adding an asset of that group's product
 * (CSV import, or via /api/v1/assets) resumes it: resume-skipped-source-records
 * finds it, and resume-source-record creates its notification.
 */
export async function seedSkippedSourceRecord() {
  console.log("\n🌱 Seeding a skipped source record...");
  const group = await prisma.deviceGroupMatching.findFirst({
    where: { productId: { not: null }, product: { assets: { none: {} } } },
    orderBy: [
      { manufacturer: { canonicalDisplayName: "asc" } },
      { product: { canonicalDisplayName: "asc" } },
    ],
    select: {
      id: true,
      manufacturer: { select: { canonicalDisplayName: true } },
      product: { select: { canonicalDisplayName: true } },
    },
  });
  if (!group) {
    console.warn(
      "⚠️  Every device group has an asset — skipping the skipped-record demo",
    );
    return;
  }
  const existing = await prisma.sourceRecord.findFirst({
    where: { raw: { equals: SKIPPED_RAW } },
    select: { id: true },
  });
  if (existing) {
    console.log(" Already seeded - skipping");
    return;
  }
  await prisma.sourceRecord.create({
    data: {
      channel: SourceChannel.Email,
      raw: SKIPPED_RAW,
      markdown: SKIPPED_MARKDOWN,
      contentHash: sourceContentHash(SKIPPED_RAW, SKIPPED_MARKDOWN),
      notificationSkippedAt: new Date(),
      deviceGroupMatchings: {
        create: {
          deviceGroupMatchingId: group.id,
          confidence: ConfidenceLevel.Matched,
        },
      },
    },
  });
  console.log(
    `   Add an asset of ${group.manufacturer.canonicalDisplayName} / ${group.product?.canonicalDisplayName} to resume it.`,
  );
}
