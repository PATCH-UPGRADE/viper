// Live check of PR 13 against the local database: the classifier's update, the
// triage persist, inbox.update, and inbox.getOne's history and timeline rows.
// Creates its own rows, tagged with TAG, and deletes them all at the end.
import { isDeepStrictEqual } from "node:util";
import React from "react";
import { persistTriageResult } from "@/features/inbox/agent/triage/persist";
import { notificationActivityRows } from "@/features/inbox/components/shared";
import { notificationsRouter } from "@/features/inbox/server/routers";
import prisma from "@/lib/db";
import { asRaw } from "@/lib/db-raw";
import { sourceRecordOrigin } from "@/lib/provenance/origin";
import {
  applyObservation,
  createWithObservation,
} from "@/lib/provenance/write";
import { createCallerFactory } from "@/trpc/init";

// tsx compiles JSX with the classic runtime, and shared.ts imports the
// timeline's components.
Object.assign(globalThis, { React });

const TAG = "[VW-605-13 live check]";
const failures: string[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) {
    failures.push(name);
    if (detail !== undefined) console.log("      ", JSON.stringify(detail));
  }
};

const observationsOf = (id: string) =>
  prisma.observation.findMany({
    where: { entityType: "NOTIFICATION", entityId: id },
    include: { fieldChanges: { orderBy: { seq: "asc" } } },
    orderBy: { seq: "asc" },
  });

const sourceRecordIds: string[] = [];
let notificationId: string | null = null;

const emailRecord = async (from: string) => {
  const record = await prisma.sourceRecord.create({
    data: {
      channel: "Email",
      externalId: `${TAG} ${crypto.randomUUID()}`,
      contentHash: crypto.randomUUID(),
      raw: { data: { from, subject: `${TAG} advisory` } },
    },
    select: { id: true },
  });
  sourceRecordIds.push(record.id);
  return record.id;
};

async function main() {
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: "user@example.com" },
    select: { id: true, name: true },
  });
  const inbox = createCallerFactory(notificationsRouter)({
    auth: { user },
  } as never);

  // The pipeline's create branch.
  const firstRecord = await emailRecord(
    "Nephrotek Product Security <ps@nephrotek.example>",
  );
  const createOrigin = await sourceRecordOrigin(firstRecord);
  const fields = {
    type: "Advisory",
    title: `${TAG} advisory`,
    summary: "first",
  } as const;
  const created = await prisma.$transaction((tx) =>
    createWithObservation(
      tx,
      {
        entityType: "NOTIFICATION",
        fields,
        origin: createOrigin,
        sourceRecordId: firstRecord,
      },
      (raw) =>
        raw.notification.create({
          data: {
            ...fields,
            sourceLinks: {
              create: { sourceRecordId: firstRecord, sourceType: "Source" },
            },
          },
          select: { id: true },
        }),
    ),
  );
  const id = created.id;
  notificationId = id;

  // The pipeline's update branch, as it writes it.
  const secondRecord = await emailRecord("Nephrotek <ps@nephrotek.example>");
  const updateOrigin = await sourceRecordOrigin(secondRecord);
  await prisma.$transaction(async (tx) => {
    await applyObservation(tx, {
      entityType: "NOTIFICATION",
      entityId: id,
      kind: "PATCH",
      origin: updateOrigin,
      sourceRecordId: secondRecord,
      fields: { type: "Advisory", title: `${TAG} advisory`, summary: "second" },
    });
    await tx.sourceLink.create({
      data: {
        notificationId: id,
        sourceRecordId: secondRecord,
        sourceType: "Link",
        reasonWhy: "Same advisory, with a fix",
      },
    });
  });
  {
    const [, patch] = await observationsOf(id);
    check(
      "classifier update: an EMAIL PATCH from the new record",
      patch?.kind === "PATCH" &&
        patch.source === "EMAIL" &&
        patch.sourceRecordId === secondRecord,
      patch,
    );
    check(
      "classifier update: only the changed summary gets a FieldChange",
      patch?.fieldChanges.map((c) => c.field).join() === "summary",
      patch?.fieldChanges,
    );
  }

  // Triage.
  const impact = {
    byline: "b",
    impactStatement: "i",
    careAreas: "",
    likelihood: "l",
  };
  await persistTriageResult(id, {
    priority: "Critical",
    priorityReasonWhy: "Exploited in the wild",
    hospitalImpact: impact,
  });
  {
    const triage = (await observationsOf(id)).at(-1);
    check(
      "triage: an AUTOMATION PATCH of priority alone, with its reason",
      triage?.source === "AUTOMATION" &&
        triage.fieldChanges.map((c) => c.field).join() === "priority" &&
        triage.fieldChanges[0].reason === "Exploited in the wild",
      triage,
    );
    const row = await prisma.notification.findUniqueOrThrow({
      where: { id },
      select: { priority: true, priorityReasonWhy: true, hospitalImpact: true },
    });
    check(
      "triage: the ignored fields are saved",
      row.priority === "Critical" &&
        row.priorityReasonWhy === "Exploited in the wild" &&
        isDeepStrictEqual(row.hospitalImpact, impact),
      row,
    );
  }
  const before = (await observationsOf(id)).length;
  await persistTriageResult(id, {
    priority: "Critical",
    priorityReasonWhy: "Still exploited",
    hospitalImpact: { ...impact, byline: "b2" },
  });
  {
    const row = await prisma.notification.findUniqueOrThrow({
      where: { id },
      select: { priorityReasonWhy: true },
    });
    check(
      "triage: the same priority writes no observation, but saves the reasoning",
      (await observationsOf(id)).length === before &&
        row.priorityReasonWhy === "Still exploited",
      row,
    );
  }

  // inbox.update with a reason.
  const updated = await inbox.update({
    id,
    priority: "High",
    reason: "Segmented",
  });
  check(
    "inbox.update: returns the new values",
    updated.id === id &&
      updated.priority === "High" &&
      updated.type === "Advisory",
    updated,
  );
  {
    const manual = (await observationsOf(id)).at(-1);
    check(
      "inbox.update: a MANUAL PATCH by the user, with the reason",
      manual?.source === "MANUAL" &&
        manual.actorUserId === user.id &&
        manual.fieldChanges.length === 1 &&
        manual.fieldChanges[0].field === "priority" &&
        manual.fieldChanges[0].reason === "Segmented",
      manual,
    );
  }

  // inbox.getOne and the timeline rows.
  const detail = await inbox.getOne({ id });
  check(
    "getOne: history has the CREATE and three PATCHes",
    detail.history.map((item) => item.kind).join() ===
      "CREATE,PATCH,PATCH,PATCH",
    detail.history.map((item) => [item.kind, item.source]),
  );
  const rows = notificationActivityRows(detail);
  const summary = rows.map((row) =>
    row.kind === "SOURCE_LINKED"
      ? [row.kind, row.sourceLabel]
      : row.kind === "NOTIFICATION_CREATED"
        ? [row.kind, row.actor.name, row.sourceLabel]
        : [row.kind, row.field, row.to, row.actor.name, row.reason],
  );
  const expected = [
    ["NOTIFICATION_CREATED", "VIPER", "Nephrotek Product Security"],
    ["FIELD_CHANGED", "summary", "second", "VIPER", null],
    ["FIELD_CHANGED", "priority", "Critical", "VIPER", "Exploited in the wild"],
    ["FIELD_CHANGED", "priority", "High", user.name, "Segmented"],
    ["SOURCE_LINKED", "Nephrotek"],
  ];
  check(
    "timeline: one created row, then each change with its actor",
    JSON.stringify(summary) === JSON.stringify(expected),
    summary,
  );
}

async function cleanup() {
  const raw = asRaw(prisma);
  if (notificationId) {
    const observations = await raw.observation.findMany({
      where: { entityId: notificationId },
      select: { id: true },
    });
    const ids = observations.map((o) => o.id);
    await raw.fieldChange.deleteMany({ where: { observationId: { in: ids } } });
    await raw.observation.deleteMany({ where: { id: { in: ids } } });
    await raw.notification.delete({ where: { id: notificationId } });
  }
  await raw.sourceRecord.deleteMany({ where: { id: { in: sourceRecordIds } } });
  const left = await prisma.notification.count({
    where: { title: { startsWith: TAG } },
  });
  console.log(`cleanup: ${left} tagged notifications left`);
}

main()
  .catch((error) => {
    failures.push(`threw: ${error}`);
    console.error(error);
  })
  .finally(async () => {
    await cleanup().catch((e) => console.error("cleanup failed", e));
    console.log(
      failures.length ? `\n${failures.length} FAILED` : "\nALL PASSED",
    );
    await prisma.$disconnect();
    process.exit(failures.length ? 1 : 0);
  });
