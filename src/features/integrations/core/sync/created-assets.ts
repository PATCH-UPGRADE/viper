import "server-only";
import prisma from "@/lib/db";

// PostgreSQL accepts 32,767 bind variables in one query.
const IDS_PER_QUERY = 10_000;

/** The external ids of the assets that this integration created. */
export async function createdAssetExternalIds(
  integrationId: string,
): Promise<Set<string>> {
  const mappings = await prisma.externalAssetMapping.findMany({
    where: { integrationId },
    select: { externalId: true, itemId: true },
  });
  const createdIds = new Set<string>();
  for (let start = 0; start < mappings.length; start += IDS_PER_QUERY) {
    const chunk = mappings.slice(start, start + IDS_PER_QUERY);
    const created = await prisma.observation.findMany({
      where: {
        entityType: "ASSET",
        entityId: { in: chunk.map(({ itemId }) => itemId) },
        kind: "CREATE",
        integrationId,
      },
      select: { entityId: true },
    });
    for (const { entityId } of created) createdIds.add(entityId);
  }
  return new Set(
    mappings
      .filter(({ itemId }) => createdIds.has(itemId))
      .map(({ externalId }) => externalId),
  );
}
