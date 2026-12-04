// Live check of the PR 9 draft and promotion rules against the local database.
// Creates its own rows, tagged with TAG, and deletes them all at the end.
import { makeWorkOrderTools } from "@/features/agents/tools/work-order-tools";
import { mitigationRouter } from "@/features/mitigation/server/routers";
import { trackingRouter } from "@/features/tracking/server/routers";
import { assetsForMatchings } from "@/features/work-orders/server/drafts";
import prisma from "@/lib/db";
import { asRaw } from "@/lib/db-raw";
import { createWithObservation } from "@/lib/provenance/write";
import { createCallerFactory } from "@/trpc/init";

const TAG = "[VW-605 live check]";
const failures: string[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) {
    failures.push(name);
    if (detail !== undefined) console.log("      ", JSON.stringify(detail));
  }
};

const observationsOf = (ids: string[]) =>
  prisma.observation.findMany({
    where: { entityId: { in: ids } },
    include: { fieldChanges: { orderBy: { seq: "asc" } } },
    orderBy: { seq: "asc" },
  });
const creates = async (id: string) =>
  (await observationsOf([id])).filter((o) => o.kind === "CREATE");
const ticketTree = async (id: string) => {
  const children = await prisma.workOrderTicket.findMany({
    where: { parentId: id },
    select: { id: true, isDraft: true, summary: true },
  });
  const parent = await prisma.workOrderTicket.findUniqueOrThrow({
    where: { id },
    select: { id: true, isDraft: true, summary: true },
  });
  return { parent, children };
};

const createdTickets = new Set<string>();
let notificationId: string | null = null;

async function main() {
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: "user@example.com" },
    select: { id: true, name: true },
  });
  const auth = { user };
  const tracking = createCallerFactory(trackingRouter)({ auth } as never);
  const mitigation = createCallerFactory(mitigationRouter)({ auth } as never);

  // ── Propose and approve ───────────────────────────────────────────────
  const unmanaged = await prisma.asset.findMany({
    where: { externalMappings: { none: {} } },
    select: { id: true },
    take: 4,
  });
  const [, propose] = makeWorkOrderTools(user.id);
  const proposeOne = async (assetIds: string[], summary: string) => {
    const out = (await (
      propose.invoke as (a: Record<string, unknown>) => Promise<string>
    )({
      summary: `${TAG} ${summary}`,
      category: "MAINTENANCE",
      assetIds,
    })) as string;
    if (out.startsWith("REJECTED")) throw new Error(out);
    const { ticketId } = JSON.parse(out) as { ticketId: string };
    createdTickets.add(ticketId);
    return ticketId;
  };

  const proposed = await proposeOne(
    unmanaged.slice(0, 2).map((a) => a.id),
    "proposal",
  );
  let tree = await ticketTree(proposed);
  for (const c of tree.children) createdTickets.add(c.id);
  check(
    "propose: a draft parent with a draft child per asset",
    tree.parent.isDraft &&
      tree.children.length === 2 &&
      tree.children.every((c) => c.isDraft),
    tree,
  );
  const ids = () => [tree.parent.id, ...tree.children.map((c) => c.id)];
  check(
    "propose: no observation for the draft or its children",
    (await observationsOf(ids())).length === 0,
  );

  await tracking.approveWorkOrder({ ticketId: proposed });
  tree = await ticketTree(proposed);
  check(
    "approve: parent and children leave draft",
    !tree.parent.isDraft && tree.children.every((c) => !c.isDraft),
    tree,
  );
  const [parentCreate] = await creates(proposed);
  const fields = parentCreate?.fields as Record<string, unknown> | undefined;
  check(
    "approve: the parent's CREATE is AUTOMATION by the approver",
    parentCreate?.source === "AUTOMATION" &&
      parentCreate.actorUserId === user.id,
    parentCreate,
  );
  check(
    "approve: the CREATE states the draft's defaults and its asset set",
    fields?.status === "TO_DO" &&
      Array.isArray(fields?.assets) &&
      (fields.assets as unknown[]).length === 2,
    fields,
  );
  check(
    "approve: one FieldChange per asset, with a label",
    parentCreate?.fieldChanges.filter((c) => c.field === "assets").length ===
      2 &&
      parentCreate.fieldChanges
        .filter((c) => c.field === "assets")
        .every(
          (c) =>
            typeof (c.newValue as { label?: string })?.label === "string" &&
            c.oldValue === null,
        ),
    parentCreate?.fieldChanges,
  );
  for (const child of tree.children) {
    const childCreates = await creates(child.id);
    check(
      `approve: child ${child.id} has one AUTOMATION CREATE`,
      childCreates.length === 1 && childCreates[0].source === "AUTOMATION",
      childCreates,
    );
  }
  const parentChildren = (fields?.children ?? []) as unknown[];
  check(
    "approve: asset sub-tickets aren't counted as children",
    parentChildren.length === 0,
    fields?.children,
  );

  // ── Two approvals at once ─────────────────────────────────────────────
  const racing = await proposeOne([unmanaged[2].id], "concurrent approvals");
  const raceTree = await ticketTree(racing);
  for (const c of raceTree.children) createdTickets.add(c.id);
  const results = await Promise.allSettled([
    tracking.approveWorkOrder({ ticketId: racing }),
    tracking.approveWorkOrder({ ticketId: racing }),
  ]);
  check(
    "concurrent approvals: both succeed",
    results.every((r) => r.status === "fulfilled"),
    results.map((r) => (r.status === "rejected" ? String(r.reason) : "ok")),
  );
  check(
    "concurrent approvals: one CREATE on the parent",
    (await creates(racing)).length === 1,
  );
  check(
    "concurrent approvals: one CREATE on the child",
    (await creates(raceTree.children[0].id)).length === 1,
  );

  // ── Notification create ───────────────────────────────────────────────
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
  const [notificationCreate] = await creates(notification.id);
  check(
    "notification: CREATE states type, title and an explicit null summary",
    JSON.stringify(notificationCreate?.fields) ===
      JSON.stringify({
        type: "Advisory",
        title: `${TAG} advisory`,
        summary: null,
      }),
    notificationCreate?.fields,
  );
  check(
    "notification: FieldChanges only for the values that were set",
    notificationCreate?.fieldChanges.map((c) => c.field).join() ===
      "type,title",
    notificationCreate?.fieldChanges.map((c) => c.field),
  );

  // ── Accept, accept another plan, accept the first again ───────────────
  let matching: { id: string; assets: number } | null = null;
  for (const m of await prisma.deviceGroupMatching.findMany({
    select: { id: true },
  })) {
    const assets = await assetsForMatchings(prisma, [m.id]);
    if (assets.length >= 1 && assets.length <= 4) {
      matching = { id: m.id, assets: assets.length };
      break;
    }
  }
  if (!matching) throw new Error("No device group matching with 1–4 assets");

  const plan = (order: number, summary: string) =>
    asRaw(prisma).mitigationPlan.create({
      data: {
        title: `${TAG} plan ${order}`,
        summary: "",
        order,
        notificationId: notification.id,
        workOrders: {
          create: {
            summary: `${TAG} ${summary}`,
            isDraft: true,
            notificationId: notification.id,
            deviceGroups: { create: { deviceGroupMatchingId: matching.id } },
          },
        },
      },
      select: { id: true, workOrders: { select: { id: true } } },
    });
  const planA = await plan(0, "plan A order");
  const planB = await plan(1, "plan B order");
  const ticketA = planA.workOrders[0].id;
  const ticketB = planB.workOrders[0].id;
  createdTickets.add(ticketA);
  createdTickets.add(ticketB);

  const edited = `${TAG} plan A order, edited`;
  await mitigation.accept({
    planId: planA.id,
    edits: [
      {
        id: ticketA,
        summary: edited,
        body: null,
        category: "PATCH",
        priority: "High",
        departmentIds: [],
        assigneeId: null,
      },
    ],
  });
  let aTree = await ticketTree(ticketA);
  for (const c of aTree.children) createdTickets.add(c.id);
  const aCreates = await creates(ticketA);
  check(
    "accept A: one CREATE, AUTOMATION by the accepter",
    aCreates.length === 1 &&
      aCreates[0].source === "AUTOMATION" &&
      aCreates[0].actorUserId === user.id,
    aCreates,
  );
  check(
    "accept A: the CREATE holds the unedited draft",
    (aCreates[0]?.fields as Record<string, unknown>)?.summary ===
      `${TAG} plan A order`,
    aCreates[0]?.fields,
  );
  check(
    "accept A: the edit is applied",
    aTree.parent.summary === edited,
    aTree.parent,
  );
  check(
    "accept A: a sub-ticket per matched asset, copying the edited summary",
    aTree.children.length === matching.assets &&
      aTree.children.every((c) => c.summary.startsWith(`${edited} — `)),
    aTree.children,
  );
  let subCreates = await Promise.all(aTree.children.map((c) => creates(c.id)));
  check(
    "accept A: each sub-ticket has one CREATE",
    subCreates.every(
      (list) => list.length === 1 && list[0].source === "AUTOMATION",
    ),
    subCreates.map((l) => l.length),
  );
  check(
    "accept B's draft is still untracked",
    (await observationsOf([ticketB])).length === 0,
  );

  await mitigation.accept({ planId: planB.id });
  const aAfterB = await prisma.workOrderTicket.findUniqueOrThrow({
    where: { id: ticketA },
    select: { isDraft: true },
  });
  check("accept B: A's order is back in draft", aAfterB.isDraft);
  check(
    "accept B: B's order gets one CREATE",
    (await creates(ticketB)).length === 1,
  );
  const bTree = await ticketTree(ticketB);
  for (const c of bTree.children) createdTickets.add(c.id);

  // A re-drafted ticket stays tracked: an edit to it writes a PATCH.
  const { applyObservation } = await import("@/lib/provenance/write");
  await prisma.$transaction((tx) =>
    applyObservation(tx, {
      entityType: "WORK_ORDER",
      entityId: ticketA,
      kind: "PATCH",
      origin: { source: "MANUAL", actorUserId: user.id },
      fields: { priority: "Monitor" },
    }),
  );
  const aKinds = (await observationsOf([ticketA])).map((o) => o.kind);
  check(
    "re-drafted A: an edit writes a PATCH",
    aKinds.join() === "CREATE,PATCH",
    aKinds,
  );

  await mitigation.accept({ planId: planA.id });
  aTree = await ticketTree(ticketA);
  for (const c of aTree.children) createdTickets.add(c.id);
  check("accept A again: A leaves draft", !aTree.parent.isDraft);
  check(
    "accept A again: still one CREATE",
    (await creates(ticketA)).length === 1,
  );
  subCreates = await Promise.all(aTree.children.map((c) => creates(c.id)));
  check(
    "accept A again: no new sub-tickets or CREATEs",
    aTree.children.length === matching.assets &&
      subCreates.every((l) => l.length === 1),
    subCreates.map((l) => l.length),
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
  await raw.workOrderTicket.deleteMany({
    where: { id: { in: [...createdTickets] } },
  });
  if (notificationId)
    await raw.notification.delete({ where: { id: notificationId } });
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
