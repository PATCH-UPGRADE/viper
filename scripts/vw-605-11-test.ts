// Live check of PR 11 against the local database: plan edits, re-drafting,
// deleteDrafts, the submission columns, and the push-edit SNAPSHOT. Creates its
// own rows, tagged with TAG, and deletes them all at the end.
import { ingestPulledWorkOrders } from "@/features/integrations/core/sync/work-order-sources";
import {
  type ChangeRequest,
  toCanonical,
} from "@/features/integrations/platforms/servicenow/work-orders/change-requests";
import { mitigationRouter } from "@/features/mitigation/server/routers";
import { recordPushedEdit } from "@/features/work-orders/server/push-edit";
import {
  claimForSubmission,
  finishSubmission,
  releaseClaim,
} from "@/features/work-orders/server/submit";
import prisma from "@/lib/db";
import { asRaw } from "@/lib/db-raw";
import {
  applyObservation,
  createWithObservation,
  deleteDrafts,
  updateIgnoredFields,
} from "@/lib/provenance/write";
import { createCallerFactory } from "@/trpc/init";

const TAG = "[VW-605-11 live check]";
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
    where: { entityId: id },
    include: { fieldChanges: { orderBy: { seq: "asc" } } },
    orderBy: { seq: "asc" },
  });
const kindsOf = async (id: string) =>
  (await observationsOf(id)).map((o) => o.kind).join();
const ticket = (id: string) =>
  prisma.workOrderTicket.findUnique({
    where: { id },
    select: {
      summary: true,
      body: true,
      isDraft: true,
      submissionState: true,
      assigneeId: true,
    },
  });

const createdTickets = new Set<string>();
let notificationId: string | null = null;
let integrationId: string | null = null;

async function main() {
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: "user@example.com" },
    select: { id: true, name: true },
  });
  const mitigation = createCallerFactory(mitigationRouter)({
    auth: { user },
  } as never);
  const [department] = await prisma.department.findMany({
    select: { id: true },
    take: 1,
  });

  const notification = await prisma.$transaction((tx) =>
    createWithObservation(
      tx,
      {
        entityType: "NOTIFICATION",
        fields: { type: "Advisory", title: `${TAG} advisory`, summary: null },
        origin: { source: "MANUAL", actorUserId: user.id },
      },
      (raw) =>
        raw.notification.create({
          data: { type: "Advisory", title: `${TAG} advisory`, summary: null },
          select: { id: true },
        }),
    ),
  );
  notificationId = notification.id;

  const plan = async (order: number) => {
    const created = await asRaw(prisma).mitigationPlan.create({
      data: {
        title: `${TAG} plan ${order}`,
        summary: "",
        order,
        notificationId: notification.id,
        workOrders: {
          create: {
            summary: `${TAG} order ${order}`,
            isDraft: true,
            notificationId: notification.id,
          },
        },
      },
      select: { id: true, workOrders: { select: { id: true } } },
    });
    createdTickets.add(created.workOrders[0].id);
    return { id: created.id, ticketId: created.workOrders[0].id };
  };
  const [planA, planB, planC] = [await plan(0), await plan(1), await plan(2)];

  // ── Accept with edits ─────────────────────────────────────────────────
  const edit = {
    id: planA.ticketId,
    summary: `${TAG} order 0, edited`,
    body: null,
    category: "PATCH" as const,
    priority: "High" as const,
    departmentIds: [department.id],
    assigneeId: user.id,
  };
  await mitigation.accept({ planId: planA.id, edits: [edit] });
  const aObservations = await observationsOf(planA.ticketId);
  const [create, patch] = aObservations;
  check(
    "accept: the AUTOMATION CREATE, then the person's MANUAL PATCH",
    aObservations.map((o) => o.kind).join() === "CREATE,PATCH" &&
      create.source === "AUTOMATION" &&
      patch.source === "MANUAL" &&
      patch.actorUserId === user.id,
    aObservations.map((o) => [o.kind, o.source]),
  );
  check(
    "accept: the PATCH holds the edited fields and the departments",
    ["summary", "priority", "assigneeId", "departments"].every(
      (f) => f in (patch?.fields as object),
    ),
    patch?.fields,
  );
  check(
    "accept: one FieldChange for the added department",
    patch?.fieldChanges.filter(
      (c) =>
        c.field === "departments" &&
        (c.newValue as { id: string })?.id === department.id,
    ).length === 1,
    patch?.fieldChanges.map((c) => c.field),
  );
  check(
    "accept: the edit is applied",
    (await ticket(planA.ticketId))?.summary === edit.summary,
  );

  const missing = await mitigation
    .accept({
      planId: planA.id,
      edits: [{ ...edit, summary: "never saved", assigneeId: "no-such-user" }],
    })
    .then(
      () => "resolved",
      (e: { code?: string }) => e.code,
    );
  check(
    "accept: a missing assignee is BAD_REQUEST",
    missing === "BAD_REQUEST",
    {
      missing,
    },
  );
  check(
    "accept: a refused edit saves nothing",
    (await ticket(planA.ticketId))?.summary === edit.summary &&
      (await kindsOf(planA.ticketId)) === "CREATE,PATCH",
  );

  // ── Another plan returns A to draft without rows ──────────────────────
  await mitigation.accept({ planId: planB.id });
  check(
    "accept B: A is a draft again",
    (await ticket(planA.ticketId))?.isDraft === true,
  );
  check(
    "accept B: no rows for the re-draft",
    (await kindsOf(planA.ticketId)) === "CREATE,PATCH",
    await kindsOf(planA.ticketId),
  );

  // ── deleteDrafts ──────────────────────────────────────────────────────
  const refused = async (where: object) =>
    prisma
      .$transaction((tx) => deleteDrafts(tx, where))
      .then(
        () => false,
        () => true,
      );
  check(
    "deleteDrafts: refuses a draft with a CREATE",
    (await refused({ id: planA.ticketId })) &&
      (await ticket(planA.ticketId)) !== null,
  );
  check(
    "deleteDrafts: refuses a ticket that isn't a draft",
    (await refused({ id: planB.ticketId })) &&
      (await ticket(planB.ticketId)) !== null,
  );
  const deleted = await prisma.$transaction((tx) =>
    deleteDrafts(tx, { mitigationPlanId: planC.id }),
  );
  check(
    "deleteDrafts: deletes an untracked draft, without rows",
    deleted === 1 &&
      (await ticket(planC.ticketId)) === null &&
      (await kindsOf(planC.ticketId)) === "",
    { deleted },
  );

  // ── Submission columns ────────────────────────────────────────────────
  const bKinds = await kindsOf(planB.ticketId);
  await updateIgnoredFields(
    prisma,
    "WORK_ORDER",
    { id: planB.ticketId },
    { submissionState: "PENDING" },
  );
  const first = await claimForSubmission(planB.ticketId);
  const second = await claimForSubmission(planB.ticketId);
  check("submit: one claim wins", first && !second, { first, second });
  await releaseClaim(planB.ticketId, new Error("queue down"));
  check(
    "submit: a released claim is FAILED",
    (await ticket(planB.ticketId))?.submissionState === "FAILED",
  );
  await finishSubmission(planB.ticketId, 1, []);
  check(
    "submit: a filed order is SUBMITTED",
    (await ticket(planB.ticketId))?.submissionState === "SUBMITTED",
  );
  check(
    "submit: no rows for the submission columns",
    (await kindsOf(planB.ticketId)) === bKinds,
  );

  // ── The push-edit response ────────────────────────────────────────────
  const integration = await asRaw(prisma).integration.create({
    data: { name: `${TAG} ServiceNow`, platform: "SERVICENOW" },
    select: { id: true, name: true },
  });
  integrationId = integration.id;
  const pulled: ChangeRequest = {
    sys_id: `vw605-11-${Date.now()}`,
    number: "CHG0099999",
    short_description: `${TAG} change`,
    description: "Before",
    state: "-5",
    type: "normal",
    start_date: "2026-12-01 10:00:00",
    end_date: "2026-12-01 12:00:00",
    sys_updated_on: "2026-11-30 09:00:00",
    category: "",
    priority: "",
    assignment_group: "",
    cmdb_ci: "",
  };
  const pull = (raw: ChangeRequest) =>
    ingestPulledWorkOrders([toCanonical(raw)], {
      integrationId: integration.id,
      observedAt: new Date(),
      sourceLabel: "ServiceNow",
    });
  await pull(pulled);
  const { itemId: synced } =
    await prisma.externalWorkOrderMapping.findFirstOrThrow({
      where: { integrationId: integration.id },
      select: { itemId: true },
    });
  createdTickets.add(synced);

  // What ServiceNow answers: the edited summary, and a description that a
  // business rule changed.
  const response: ChangeRequest = {
    ...pulled,
    short_description: `${TAG} change, edited`,
    description: "Changed by a ServiceNow rule",
    sys_updated_on: "2026-11-30 09:05:00",
  };
  await prisma.$transaction(async (tx) => {
    await applyObservation(tx, {
      entityType: "WORK_ORDER",
      entityId: synced,
      kind: "PATCH",
      origin: { source: "MANUAL", actorUserId: user.id },
      fields: { summary: response.short_description },
    });
    await recordPushedEdit(tx, synced, {
      origin: {
        source: "INTEGRATION",
        integrationId: integration.id,
        integrationName: integration.name,
        observedAt: new Date(),
      },
      item: toCanonical(response),
      fields: ["summary"],
    });
  });
  const pushed = await observationsOf(synced);
  const snapshot = pushed.at(-1);
  check(
    "push: CREATE, the person's PATCH, then the platform's SNAPSHOT",
    pushed.map((o) => o.kind).join() === "CREATE,PATCH,SNAPSHOT",
    pushed.map((o) => o.kind),
  );
  check(
    "push: the SNAPSHOT changes only what else the platform changed",
    snapshot?.fieldChanges.map((c) => c.field).join() === "body" &&
      snapshot.raw !== null,
    snapshot?.fieldChanges.map((c) => c.field),
  );
  check(
    "push: the summary change is the person's",
    pushed[1]?.fieldChanges.map((c) => c.field).join() === "summary",
  );

  await pull(response);
  check(
    "pull after push: no new observation",
    (await kindsOf(synced)) === "CREATE,PATCH,SNAPSHOT",
    await kindsOf(synced),
  );

  // ServiceNow answers with the summary it had, as for a field it didn't take.
  await prisma.$transaction(async (tx) => {
    await applyObservation(tx, {
      entityType: "WORK_ORDER",
      entityId: synced,
      kind: "PATCH",
      origin: { source: "MANUAL", actorUserId: user.id },
      fields: { summary: `${TAG} change, not taken` },
    });
    await recordPushedEdit(tx, synced, {
      origin: {
        source: "INTEGRATION",
        integrationId: integration.id,
        integrationName: integration.name,
        observedAt: new Date(),
      },
      item: toCanonical(response),
      fields: ["summary"],
    });
  });
  const notTaken = await observationsOf(synced);
  const fix = notTaken.at(-1);
  check(
    "edit not taken: the ticket gets the platform's summary back",
    (await ticket(synced))?.summary === response.short_description,
    await ticket(synced),
  );
  check(
    "edit not taken: one PATCH from the integration, for the summary",
    notTaken.map((o) => o.kind).join() ===
      "CREATE,PATCH,SNAPSHOT,PATCH,PATCH" &&
      fix?.source === "INTEGRATION" &&
      fix.fieldChanges.map((c) => c.field).join() === "summary",
    notTaken.map((o) => [o.kind, o.source]),
  );
  await pull(response);
  check(
    "edit not taken: the next pull writes nothing",
    notTaken.length === (await observationsOf(synced)).length,
  );
}

async function cleanup() {
  const ids = [...createdTickets];
  if (notificationId) ids.push(notificationId);
  const raw = asRaw(prisma);
  const observations = await raw.observation.findMany({
    where: { entityId: { in: ids } },
    select: { id: true },
  });
  await raw.fieldChange.deleteMany({
    where: { observationId: { in: observations.map((o) => o.id) } },
  });
  await raw.observation.deleteMany({
    where: { id: { in: observations.map((o) => o.id) } },
  });
  await raw.workOrderTicket.deleteMany({ where: { id: { in: ids } } });
  if (integrationId) {
    await raw.integration.delete({ where: { id: integrationId } });
  }
  if (notificationId) {
    await raw.notification.delete({ where: { id: notificationId } });
  }
  const left = await prisma.workOrderTicket.count({
    where: { summary: { startsWith: TAG } },
  });
  console.log(
    `cleanup: removed ${createdTickets.size} tickets, ${observations.length} observations; ${left} tagged tickets left`,
  );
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
