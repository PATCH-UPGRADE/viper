import { PlatformEnum, ResourceType } from "@/generated/prisma";
import { getAutomationUser } from "@/lib/automation-user";
import prisma from "@/lib/db";
import type { AssetInput } from "@/lib/provenance/asset";
import type { ApplyObservationParams } from "@/lib/provenance/write";
import { applyObservation } from "@/lib/provenance/write";

/**
 * A demo history for one asset, so the asset drawer's Sources tab and Activity
 * have something to show: several sources that disagree, and a timeline of who
 * changed what. Every row goes through `applyObservation`, as a real write would.
 *
 * The asset is the SOMATOM go.Top CT, which `seedFleetIntegration` maps to
 * teamplay Fleet. It is created 45 days ago (`seedAssets` reads
 * `historyCreatedAt`), and its sources speak after that:
 *
 * | Days ago | Source | What happens |
 * |---|---|---|
 * | 45 | Seed user | Creates the asset |
 * | 40 | teamplay Fleet | Reports the asset as VIPER has it, so nothing changes |
 * | 30 | CSV import | Reports an old room and a mistyped serial. A matched asset takes nothing from a CSV row |
 * | 21 | teamplay Fleet | Reports a new IP address, which is applied |
 * | 12 | Seed user | Moves it to CT Suite 3 |
 * | 9 | VIPER Automation | Corrects the MAC address, with a reason |
 * | 3 | Seed user, with an API key | Renames the hostname. Fleet still reports the old one |
 * | 1 | teamplay Fleet | Repeats itself, so no row is written |
 */
const ASSET_ID = "rad-ct-002";
const CREATED_DAYS_AGO = 45;
const CSV_FILE_NAME = "biomed-inventory-2026-10.csv";

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

/** When `seedAssets` should date an asset's creation, if it has a history here. */
export const historyCreatedAt = (assetId: string): Date | undefined =>
  assetId === ASSET_ID ? daysAgo(CREATED_DAYS_AGO) : undefined;

/**
 * A CSV import is its own integration, named after its file, with the asset
 * sync that `createIntegration` gives it. It is never scheduled.
 */
async function csvIntegration(userId: string) {
  const existing = await prisma.integration.findFirst({
    where: { platform: PlatformEnum.CSV_UPLOAD, name: CSV_FILE_NAME },
    select: { id: true },
  });
  return (
    existing ??
    prisma.integration.create({
      data: {
        name: CSV_FILE_NAME,
        platform: PlatformEnum.CSV_UPLOAD,
        config: {},
        userId,
        resourceSyncs: { create: [{ resource: ResourceType.Asset }] },
      },
      select: { id: true },
    })
  );
}

export async function seedAssetHistory(userId: string) {
  console.log("\n🌱 Seeding asset history...");

  const asset = await prisma.asset.findUnique({
    where: { id: ASSET_ID },
    select: {
      manufacturerId: true,
      productId: true,
      versionId: true,
      versionStatus: true,
      serialNumber: true,
      hostname: true,
      ip: true,
      macAddress: true,
      location: true,
    },
  });
  if (!asset) {
    console.warn(`⚠️  No asset ${ASSET_ID} — skipping its history`);
    return;
  }
  // Loading the demo data again (SEED_SCOPE=all) would add a second history.
  const written = await prisma.observation.count({
    where: { entityType: "ASSET", entityId: ASSET_ID, kind: { not: "CREATE" } },
  });
  if (written > 0) {
    console.log(`⏭️  ${ASSET_ID} already has a history`);
    return;
  }

  const fleet = await prisma.integration.findFirst({
    where: { platform: PlatformEnum.FLEET },
    select: { id: true, name: true },
  });
  if (!fleet) {
    console.warn("⚠️  No Fleet integration — skipping asset history");
    return;
  }
  const csv = await csvIntegration(userId);
  const automation = await getAutomationUser();

  const device = {
    manufacturerId: asset.manufacturerId,
    productId: asset.productId,
    versionId: asset.versionId,
    versionStatus: asset.versionStatus,
  } as AssetInput;
  const location = asset.location as { building?: string; room?: string };

  // What Fleet states about the device on every sync.
  const fleetSays = (ip: string | null): AssetInput => ({
    ...device,
    serialNumber: asset.serialNumber,
    hostname: asset.hostname,
    ip,
  });
  const fromFleet = (days: number) =>
    ({
      source: "INTEGRATION",
      integrationId: fleet.id,
      integrationName: fleet.name,
      observedAt: daysAgo(days),
    }) as const;

  const steps: ApplyObservationParams<"ASSET">[] = [
    {
      entityType: "ASSET",
      entityId: ASSET_ID,
      kind: "SNAPSHOT",
      origin: fromFleet(40),
      fields: fleetSays(asset.ip),
    },
    {
      entityType: "ASSET",
      entityId: ASSET_ID,
      kind: "SNAPSHOT",
      origin: {
        source: "INTEGRATION",
        integrationId: csv.id,
        // Every CSV import's observations share this name.
        integrationName: "Spreadsheet Upload",
        observedAt: daysAgo(30),
        actorUserId: userId,
      },
      fields: {
        serialNumber: "SH-SOM-2022-01",
        location: { building: location.building, room: "CT 2" },
      },
      // A CSV row that matches an asset only fills fields it is missing.
      apply: [],
    },
    {
      entityType: "ASSET",
      entityId: ASSET_ID,
      kind: "SNAPSHOT",
      origin: fromFleet(21),
      fields: fleetSays("10.40.1.62"),
    },
    {
      entityType: "ASSET",
      entityId: ASSET_ID,
      kind: "PATCH",
      origin: {
        source: "MANUAL",
        actorUserId: userId,
        observedAt: daysAgo(12),
      },
      fields: { location: { ...location, room: "CT Suite 3" } },
    },
    {
      entityType: "ASSET",
      entityId: ASSET_ID,
      kind: "PATCH",
      origin: {
        source: "AUTOMATION",
        actorUserId: automation.id,
        observedAt: daysAgo(9),
      },
      fields: { macAddress: "00:1A:2B:3C:50:6A" },
      reason:
        "Read from the vendor's service report SR-2291, which lists this scanner's network card.",
    },
    {
      entityType: "ASSET",
      entityId: ASSET_ID,
      kind: "PATCH",
      origin: {
        source: "API_CLIENT",
        actorUserId: userId,
        observedAt: daysAgo(3),
      },
      fields: { hostname: "CT-SOMATOM-01" },
    },
    {
      entityType: "ASSET",
      entityId: ASSET_ID,
      kind: "SNAPSHOT",
      origin: fromFleet(1),
      fields: fleetSays("10.40.1.62"),
    },
  ];

  // In order, and all in one transaction: a failure part way would leave a
  // history that the check above then takes as done. Each write still reads
  // what the ones before it wrote, as separate writes would.
  await prisma.$transaction(
    async (tx) => {
      for (const step of steps) await applyObservation(tx, step);
    },
    { timeout: 30_000 },
  );

  console.log(`✅ Seeded the history of ${ASSET_ID}`);
}
