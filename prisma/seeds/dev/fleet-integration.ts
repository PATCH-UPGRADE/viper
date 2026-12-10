import {
  ConfidenceLevel,
  NotificationType,
  PlatformEnum,
  Priority,
  type Prisma,
  ResourceType,
  SourceChannel,
  Tlp,
} from "@/generated/prisma";
import prisma from "@/lib/db";
import { SIEMENS_HEALTHINEERS } from "@/lib/manufacturer-catalog";
import {
  createWithObservation,
  deleteWithObservation,
} from "@/lib/provenance/write";
import { sourceContentHash } from "@/lib/source-hash";
import { seedEmailRaw } from "./email-raw";

// teamplay Fleet equipment ↔ VIPER asset, keyed by serial number — exactly what
// the Fleet /equipment sync (syncFleetEquipmentMappings) produces at runtime.
// equipmentKey format mirrors real Fleet records (e.g. "US_1064669350").
const SEED_FLEET_EQUIPMENT = [
  { serialNumber: "SH-MAG-2021-001", equipmentKey: "US_1064669350" },
  { serialNumber: "SH-SOM-2022-001", equipmentKey: "US_1012141299" },
];

/**
 * The Siemens Healthineers teamplay Fleet integration, plus the equipment
 * mappings that mark assets as Siemens-serviced.
 *
 * An ExternalAssetMapping to this integration is the ONLY thing that makes an
 * asset eligible for a Fleet work order (see fleet-client.ts). In production the
 * mappings come from the Fleet /equipment sync; here we seed the same rows so
 * the flow is demoable without Fleet credentials.
 */
export async function seedFleetIntegration(userId: string) {
  console.log("\n🌱 Seeding Siemens Healthineers Fleet integration...");

  const existing = await prisma.integration.findFirst({
    where: { platform: PlatformEnum.FLEET },
  });

  const integration =
    existing ??
    (await prisma.integration.create({
      data: {
        name: "Siemens Healthineers teamplay Fleet",
        platform: PlatformEnum.FLEET,
        config: {},
        syncEvery: 3600,
        userId,
        resourceSyncs: {
          create: [
            { resource: ResourceType.WorkOrder },
            { resource: ResourceType.Asset },
            { resource: ResourceType.SourceRecord },
          ],
        },
      },
    }));

  const allResourceTypes = [
    ResourceType.WorkOrder,
    ResourceType.Asset,
    ResourceType.SourceRecord,
  ];
  // A re-seed against an existing integration must still gain any sync rows
  // added since it was first created (e.g. Asset, VW-434).
  for (const resource of allResourceTypes) {
    await prisma.integrationResourceSync.upsert({
      where: {
        integrationId_resource: { integrationId: integration.id, resource },
      },
      create: { integrationId: integration.id, resource },
      update: {},
    });
  }

  let linked = 0;
  for (const equipment of SEED_FLEET_EQUIPMENT) {
    const asset = await prisma.asset.findFirst({
      where: { serialNumber: equipment.serialNumber },
    });
    if (!asset) {
      console.warn(
        `⚠️  No asset with serial ${equipment.serialNumber} — skipping Fleet mapping`,
      );
      continue;
    }

    await prisma.externalAssetMapping.upsert({
      where: {
        external_asset_mappings_item_integration_key: {
          itemId: asset.id,
          integrationId: integration.id,
        },
      },
      create: {
        itemId: asset.id,
        integrationId: integration.id,
        externalId: equipment.equipmentKey,
        lastSynced: new Date(),
      },
      update: { externalId: equipment.equipmentKey, lastSynced: new Date() },
    });
    linked++;
  }

  // In production connectUncontractedAssets() points the Siemens relationship at
  // the Fleet integration. That module is server-only and will not load here, so
  // the seed sets the same field directly. Without it every relationship has a
  // null workOrderIntegrationId, so resolveWorkOrderTargets() treats every asset
  // as unmanaged and no work order can be filed against seed data.
  const { count: managingRelationships } =
    await prisma.managesRelationship.updateMany({
      where: { vendor: { canonicalName: SIEMENS_HEALTHINEERS.canonicalName } },
      data: { workOrderIntegrationId: integration.id },
    });

  console.log(
    `✅ Seeded Fleet integration with ${linked} managed asset(s), ${managingRelationships} managing relationship(s)`,
  );
  return integration;
}

/**
 * The advisory the mitigate agent plans against.
 *
 * It names the two Siemens imaging systems the Fleet integration manages, so a
 * plan drafted from it resolves to a teamplay Fleet work order target. Without
 * a notification there is nothing for the agent to run on, and the whole
 * propose-then-file path is undemoable locally.
 *
 * The plans themselves are NOT seeded. They come from an Opus call that the
 * Inngest job makes, and a canned plan would hide a broken agent.
 */
const FLEET_ADVISORY_MARKDOWN = `# Siemens Healthineers Security Advisory SHSA-0000-000 (hypothetical)

**Affected products:** MAGNETOM Sola (MRI), SOMATOM go.Top (CT)
**CVE:** CVE-2023-00001
**Serial numbers on record for your site:** SH-MAG-2021-001, SH-PLZ-2023-001
**Severity:** High (CVSS 7.8)

## Summary

The service interface on the affected imaging consoles does not correctly
restrict privileges. An unprivileged local account can escalate to
administrative rights on the scanner console.

## Remediation

Siemens Healthineers field service must apply firmware update VX00A-SP0. The
hospital holds no service credentials for these consoles, so the update cannot
be applied locally. Raise a service request through your teamplay Fleet
contract.

## Workaround

Until the update is applied, restrict console logins to named technologist
accounts and review the local account list on each system.
`;

// The marker a re-seed finds its own advisory by. A real email record holds
// the Resend id here.
const FLEET_ADVISORY_SEED_EXTERNALID = "seed-fleet-advisory-shsa-0000-000";

// The assets the advisory names by serial number. A device group of the
// advisory lists the first one. No device group lists the second one, so only
// its own link puts it on the notification.
const FLEET_ADVISORY_SERIAL_NUMBERS = ["SH-MAG-2021-001", "SH-PLZ-2023-001"];

const FLEET_ADVISORY_RAW = seedEmailRaw({
  id: FLEET_ADVISORY_SEED_EXTERNALID,
  from: "Siemens Healthineers ProductCERT <productcert@siemens-healthineers.example>",
  subject: "Security Advisory SHSA-0000-000 (hypothetical)",
  text: FLEET_ADVISORY_MARKDOWN,
});

const fleetAdvisorySourceRecord = {
  channel: SourceChannel.Email,
  externalId: FLEET_ADVISORY_SEED_EXTERNALID,
};

// A database can hold an advisory record that has no `externalId` and carries
// this marker in `raw`. The seed must find that record too, or it loads the
// demo data a second time.
const seededFleetAdvisoryRecords = {
  OR: [
    fleetAdvisorySourceRecord,
    {
      externalId: null,
      raw: { equals: { advisoryId: "SHSA-0000-000 (hypothetical)" } },
    },
  ],
} satisfies Prisma.SourceRecordWhereInput;

const fleetAdvisoryNotifications = {
  sourceLinks: { some: { sourceRecord: seededFleetAdvisoryRecords } },
};

export async function isFleetAdvisoryNotificationSeeded() {
  const seededAdvisoryCount = await prisma.notification.count({
    where: fleetAdvisoryNotifications,
  });
  return seededAdvisoryCount > 0;
}

export async function seedFleetAdvisoryNotification(userId: string) {
  console.log("\n🌱 Seeding the Siemens advisory notification...");

  const vulnerability = await prisma.vulnerability.findFirst({
    where: { identifiers: { some: { value: "CVE-2023-00001" } } },
    select: { id: true, deviceGroupMatchings: { select: { id: true } } },
  });
  if (!vulnerability) {
    console.warn("⚠️  CVE-2023-00001 not seeded — skipping the advisory");
    return;
  }

  const namedAssets = await prisma.asset.findMany({
    where: { serialNumber: { in: FLEET_ADVISORY_SERIAL_NUMBERS } },
    select: { id: true },
  });

  const origin = { source: "MANUAL", actorUserId: userId } as const;

  // Rebuilt rather than upserted, as seedVendors does: a Notification has no
  // natural unique key, so a re-seed would stack a fresh advisory every run.
  // Deleting the notification removes only its links, so the source record,
  // which carries the mappings, is deleted by its own marker.
  const stale = await prisma.notification.findMany({
    where: fleetAdvisoryNotifications,
    select: { id: true },
  });
  for (const { id } of stale) {
    await prisma.$transaction((tx) =>
      deleteWithObservation(
        tx,
        { entityType: "NOTIFICATION", entityId: id, origin },
        (raw) => raw.notification.delete({ where: { id } }),
      ),
    );
  }
  await prisma.sourceRecord.deleteMany({ where: seededFleetAdvisoryRecords });

  // Created first, so the notification's CREATE can point at it.
  const sourceRecord = await prisma.sourceRecord.create({
    data: {
      ...fleetAdvisorySourceRecord,
      tlp: Tlp.AMBER,
      raw: FLEET_ADVISORY_RAW,
      markdown: FLEET_ADVISORY_MARKDOWN,
      contentHash: sourceContentHash(
        FLEET_ADVISORY_RAW,
        FLEET_ADVISORY_MARKDOWN,
      ),
      vulnerabilities: {
        create: {
          vulnerabilityId: vulnerability.id,
          confidence: ConfidenceLevel.Matched,
          reasonWhy: "The advisory names this CVE directly.",
        },
      },
      deviceGroupMatchings: {
        create: vulnerability.deviceGroupMatchings.map((matching) => ({
          deviceGroupMatchingId: matching.id,
          confidence: ConfidenceLevel.Matched,
          reasonWhy: "The advisory names this make and model.",
        })),
      },
      assets: {
        create: namedAssets.map((asset) => ({
          assetId: asset.id,
          confidence: ConfidenceLevel.Matched,
          reasonWhy: "The advisory lists this serial number.",
        })),
      },
    },
    select: { id: true },
  });

  const fields = {
    type: NotificationType.Advisory,
    title:
      "Siemens Healthineers advisory: privilege escalation on MAGNETOM and SOMATOM consoles",
    summary:
      "Siemens reports a privilege escalation on the MAGNETOM Sola and SOMATOM go.Top service interface. Their field service must apply the firmware update under the teamplay Fleet contract.",
    priority: Priority.High,
    priorityReasonWhy:
      "Two single-unit imaging systems, and the fix needs a vendor visit rather than a local patch.",
    hospitalImpact: {
      byline: "Both radiology scanners need a Siemens service visit",
      impactStatement:
        "The MAGNETOM Sola and SOMATOM go.Top each need a firmware update only Siemens can apply. Each visit takes the scanner out of service for its duration.",
      careAreas: "Radiology, Emergency",
      likelihood:
        "Exploitation needs a local console account, so the risk is insider or physical access rather than remote attack.",
    },
  };
  await prisma.$transaction((tx) =>
    createWithObservation(
      tx,
      {
        entityType: "NOTIFICATION",
        fields,
        origin,
        sourceRecordId: sourceRecord.id,
      },
      (raw) =>
        raw.notification.create({
          data: {
            ...fields,
            sourceLinks: { create: { sourceRecordId: sourceRecord.id } },
          },
          select: { id: true },
        }),
    ),
  );

  console.log(
    `✅ Seeded advisory notification covering ${vulnerability.deviceGroupMatchings.length} device group matching(s)`,
  );
}
