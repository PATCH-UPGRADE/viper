/**
 * Seeds the trailing-24h data behind the Overview "Updates in the Last Day"
 * card: notifications (advisories / recalls), work-order status changes, and
 * newly added assets.
 *
 * It deliberately seeds one advisory whose matching resolves to NO assets, so
 * the "only notifications with assets in inventory" filter is observable — that
 * one must not appear on the card.
 *
 * Run:    npx tsx --require ./prisma/seeds/stub-server-only.cjs scripts/seed-recent-changes.ts
 * Clean:  npx tsx --require ./prisma/seeds/stub-server-only.cjs scripts/seed-recent-changes.ts --clean
 *
 * Everything it writes carries the TAG, so --clean removes exactly that. The
 * status changes are edits of real tickets, so --clean leaves them, as it would
 * any edit: their FieldChanges are the tickets' history.
 */
import {
  ConfidenceLevel,
  NotificationType,
  Priority,
  SourceChannel,
  TicketStatus,
} from "@/generated/prisma";
import { applyObservation } from "@/lib/provenance/write";
import { sourceContentHash } from "@/lib/source-hash";
import prisma from "../src/lib/db";
import { asRaw } from "../src/lib/db-raw";

const TAG = "[recent-changes-test]";
const SEED_USER_EMAIL = "user@example.com";

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);

function assertLocalDatabase() {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not set.");
  const { hostname } = new URL(raw);
  if (hostname !== "localhost" && hostname !== "127.0.0.1") {
    throw new Error(
      `Refusing to run: DATABASE_URL points at "${hostname}". This script writes and deletes data and only runs against a local database.`,
    );
  }
}

async function clean() {
  const notifications = await asRaw(prisma).notification.deleteMany({
    where: { title: { startsWith: TAG } },
  });
  const assets = await asRaw(prisma).asset.deleteMany({
    where: { hostname: { startsWith: TAG } },
  });
  // Matchings are left alone: they are plain manufacturer/product rules that
  // `findOrCreateMatching` reuses rather than duplicating.
  console.log(
    `🗑️  Removed ${notifications.count} notifications, ${assets.count} assets`,
  );
}

async function seed() {
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: SEED_USER_EMAIL },
    select: { id: true },
  });

  // A device that an asset genuinely has — notifications pointed at it must
  // survive the inventory filter.
  const owned = await prisma.asset.findFirstOrThrow({
    where: { manufacturerId: { not: null }, productId: { not: null } },
    select: {
      manufacturerId: true,
      productId: true,
      manufacturer: { select: { canonicalDisplayName: true } },
      product: { select: { canonicalDisplayName: true } },
    },
  });

  // A manufacturer with nothing on the floor — the control case.
  const unowned = await prisma.manufacturer.upsert({
    where: { canonicalName: "acme imaging (unstocked)" },
    update: {},
    create: {
      canonicalName: "acme imaging (unstocked)",
      canonicalDisplayName: "Acme Imaging",
    },
    select: { id: true },
  });

  /**
   * A manufacturer/product rule with no version constraint, so it applies to
   * every version of that product. Do NOT set `versionRange` here as a seed
   * marker: matching resolution evaluates it, and an unparseable range makes
   * the matching resolve to zero assets.
   */
  const findOrCreateMatching = async (
    manufacturerId: string,
    productId: string | null,
  ) => {
    const where = {
      manufacturerId,
      productId,
      versionId: null,
      versionRange: null,
    };
    const existing = await prisma.deviceGroupMatching.findFirst({
      where,
      select: { id: true },
    });
    return (
      existing ??
      (await prisma.deviceGroupMatching.create({
        data: where,
        select: { id: true },
      }))
    );
  };

  const ownedMatching = await findOrCreateMatching(
    owned.manufacturerId as string,
    owned.productId,
  );
  const unownedMatching = await findOrCreateMatching(unowned.id, null);

  const label = `${owned.manufacturer?.canonicalDisplayName} ${owned.product?.canonicalDisplayName}`;

  const notifications: {
    type: NotificationType;
    priority: Priority;
    title: string;
    matchingId: string;
    hours: number;
  }[] = [
    {
      type: NotificationType.Advisory,
      priority: Priority.Critical,
      title: `${label} — remote code execution in imaging service`,
      matchingId: ownedMatching.id,
      hours: 2,
    },
    {
      type: NotificationType.Advisory,
      priority: Priority.High,
      title: `${label} — weak TLS configuration`,
      matchingId: ownedMatching.id,
      hours: 5,
    },
    {
      type: NotificationType.Recall,
      priority: Priority.High,
      title: `${label} — power supply defect recall`,
      matchingId: ownedMatching.id,
      hours: 9,
    },
    {
      // Second control: the card has no chip for UpdateAvailable, so this must
      // not appear either — even though it does resolve to owned assets.
      type: NotificationType.UpdateAvailable,
      priority: Priority.Monitor,
      title: `${label} — firmware v4.2 available (TYPE NOT ON CARD)`,
      matchingId: ownedMatching.id,
      hours: 14,
    },
    {
      // Control: matches a manufacturer the hospital owns nothing from, so the
      // card must NOT show it.
      type: NotificationType.Advisory,
      priority: Priority.Critical,
      title: "Acme Imaging CT-9000 — hardcoded credentials (NOT IN INVENTORY)",
      matchingId: unownedMatching.id,
      hours: 3,
    },
  ];

  for (const row of notifications) {
    const at = hoursAgo(row.hours);
    await asRaw(prisma).notification.create({
      data: {
        title: `${TAG} ${row.title}`,
        summary: row.title,
        type: row.type,
        priority: row.priority,
        createdAt: at,
        updatedAt: at,
        sourceLinks: {
          create: {
            sourceRecord: {
              create: {
                channel: SourceChannel.Email,
                raw: { tag: TAG, title: row.title },
                markdown: row.title,
                contentHash: sourceContentHash(
                  { tag: TAG, title: row.title },
                  row.title,
                ),
                deviceGroupMatchings: {
                  create: {
                    deviceGroupMatchingId: row.matchingId,
                    confidence: ConfidenceLevel.Matched,
                  },
                },
              },
            },
          },
        },
      },
    });
    console.log(`  ✅ ${row.type.padEnd(16)} ${row.title.slice(0, 58)}`);
  }

  // Work orders that changed status inside the window.
  const tickets = await prisma.workOrderTicket.findMany({
    where: { isDraft: false },
    select: { id: true, summary: true, status: true },
    take: 3,
  });
  const transitions: [TicketStatus, TicketStatus][] = [
    [TicketStatus.IN_PROGRESS, TicketStatus.DONE],
    [TicketStatus.TO_DO, TicketStatus.IN_PROGRESS],
    [TicketStatus.IN_PROGRESS, TicketStatus.REQUIRES_APPROVAL],
  ];
  for (const [index, ticket] of tickets.entries()) {
    const [from, to] = transitions[index % transitions.length];
    const at = hoursAgo(index + 1);
    // `from` first, so the change the card shows is `from` → `to`.
    for (const status of [from, to]) {
      await prisma.$transaction((tx) =>
        applyObservation(tx, {
          entityType: "WORK_ORDER",
          entityId: ticket.id,
          kind: "PATCH",
          origin: { source: "MANUAL", actorUserId: user.id, observedAt: at },
          fields: { status },
          reason: TAG,
        }),
      );
    }
    // `changedAt` is a column default, and the card filters on it.
    await asRaw(prisma).fieldChange.updateMany({
      where: { entityType: "WORK_ORDER", entityId: ticket.id, reason: TAG },
      data: { changedAt: at },
    });
    console.log(
      `  ✅ status change    ${from} → ${to}  ${ticket.summary.slice(0, 40)}`,
    );
  }

  // New assets, two models, so the card can collapse them into "N× model".
  const groups = await prisma.product.findMany({
    select: {
      id: true,
      manufacturerId: true,
      manufacturer: { select: { canonicalDisplayName: true } },
      canonicalDisplayName: true,
    },
    take: 2,
  });
  const integration = await prisma.integration.findFirst({
    select: { id: true },
  });
  const perGroup = [3, 2];
  for (const [groupIndex, group] of groups.entries()) {
    for (let i = 0; i < perGroup[groupIndex]; i++) {
      await asRaw(prisma).asset.create({
        data: {
          ip: `10.90.${groupIndex}.${i + 10}`,
          hostname: `${TAG} seeded-${groupIndex}-${i}`,
          manufacturerId: group.manufacturerId,
          productId: group.id,
          createdAt: hoursAgo(groupIndex + 1),
          ...(integration
            ? {
                externalMappings: {
                  create: {
                    integrationId: integration.id,
                    externalId: `${TAG}-${groupIndex}-${i}`,
                    upstreamApi: "seed",
                  },
                },
              }
            : {}),
        },
      });
    }
    console.log(
      `  ✅ ${perGroup[groupIndex]}× asset      ${group.manufacturer.canonicalDisplayName} ${group.canonicalDisplayName}`,
    );
  }

  console.log(
    `\n✨ Seeded. Expect the card to show 2 advisories, 1 recall, ${tickets.length} work orders, 5 new assets.` +
      "\n   Two seeded notifications must NOT appear: the Acme advisory (no assets in inventory)" +
      "\n   and the firmware update (UpdateAvailable has no chip).",
  );
}

const args = process.argv.slice(2);
const unknown = args.filter((arg) => arg !== "--clean");
if (unknown.length > 0) {
  console.error(
    `Unknown argument(s): ${unknown.join(", ")}\n` +
      "Usage: npx tsx --require ./prisma/seeds/stub-server-only.cjs scripts/seed-recent-changes.ts [--clean]",
  );
  process.exit(1);
}

const run = args.includes("--clean") ? clean : seed;
Promise.resolve()
  .then(assertLocalDatabase)
  .then(run)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
