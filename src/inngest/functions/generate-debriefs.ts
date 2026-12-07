import "server-only";
import { runDebriefScout } from "@/features/agents/debrief/scout";
import { writeDepartmentDebrief } from "@/features/agents/debrief/writer";
import {
  claimDebriefRun,
  type DebriefClaim,
  newestReadyRun,
  parseBullets,
  pruneSupersededDebriefs,
} from "@/features/debrief/server/runs";
import {
  topLevelOpenWorkOrderWhere,
  WORK_ORDER_LLM_VULNERABILITY_LIMIT,
} from "@/features/tracking/types";
import prisma from "@/lib/db";
import { isEnabled } from "@/lib/features/server";
import { inngest } from "../client";
import {
  DEBRIEF_EVENT,
  type DebriefEventData,
  debriefEvent,
} from "../events/debrief";

const DAY_MS = 24 * 60 * 60 * 1000;

/** UTC calendar days. A regenerate at 18:00 after the 05:00 cron is day 0, not 1. */
const utcDaysBetween = (from: Date, to: Date): number =>
  Math.floor(to.getTime() / DAY_MS) - Math.floor(from.getTime() / DAY_MS);

/** Open work orders shown to the writer, newest first. */
const WORK_ORDER_LIMIT = 10;

function formatWorkOrderLine(workOrder: {
  id: string;
  summary: string;
  status: string;
  vulnerabilities: { displayId: string }[];
  _count: { vulnerabilities: number };
}): string {
  const ids = workOrder.vulnerabilities.map((v) => v.displayId);
  const more = workOrder._count.vulnerabilities - ids.length;
  const fixes =
    ids.length > 0
      ? ` — fixes ${ids.join(", ")}${more > 0 ? ` and ${more} more` : ""}`
      : "";
  return `workOrder ${workOrder.id} — ${workOrder.summary} — status ${workOrder.status}${fixes}`;
}

/**
 * Departments per batched send. Each event carries the full findings text (up
 * to MAX_FINDINGS_CHARS), so an unbounded batch grows with department count.
 */
const SEND_BATCH_SIZE = 20;

/**
 * Survey the fleet once, then fan out one write per department.
 *
 * 05:00 is after the 02:00 vulnerability enrichment, so the scout reads freshly
 * enriched EPSS and KEV data.
 *
 * The scout is the expensive half — one reasoning pass with tool calls — so it
 * runs once here and every department's writer reuses its findings.
 */
export const generateAllDebriefs = inngest.createFunction(
  { id: "generate-all-debriefs" },
  { cron: "0 5 * * *" },
  async ({ step, logger }) => {
    if (!isEnabled("debrief")) {
      logger.info("debrief feature is off");
      return { skipped: "feature-disabled" as const };
    }
    // Departments with no users have nobody to read a debrief.
    const departments = await step.run("load-departments", () =>
      prisma.department.findMany({
        where: { users: { some: {} } },
        select: { id: true },
      }),
    );

    if (departments.length === 0) {
      logger.info("No departments with users; skipping debrief run");
      return { departmentCount: 0 };
    }

    // Runs before the fan-out and throws on an empty survey, so a failed
    // scout costs nothing rather than fanning out N writers with no input.
    const findings = await step.run("scout", () => runDebriefScout());

    // Sequential, not Promise.all: every claim opens an interactive
    // transaction that holds a pooled connection for its whole body. Firing one
    // per department at once needs as many connections as there are
    // departments. As soon as a hospital has more of them than the Prisma pool
    // (default: 2 x cpus + 1), the surplus transactions fail on `maxWait` and
    // take the whole nightly fan-out down with them.
    const claims = await step.run("claim-runs", async () => {
      const opened: { department: { id: string }; claim: DebriefClaim }[] = [];
      for (const department of departments) {
        opened.push({
          department,
          claim: await claimDebriefRun(department.id),
        });
      }
      return opened;
    });

    // A department whose previous run is still active keeps it; re-requesting
    // would be deduplicated by the idempotency key anyway.
    const fresh = claims.filter(({ claim }) => claim.created);

    // Chunked: one batched request carrying N x MAX_FINDINGS_CHARS approaches
    // Inngest's event-API request limit, and a 413 fails the whole fan-out at
    // once rather than one department.
    for (let i = 0; i < fresh.length; i += SEND_BATCH_SIZE) {
      const batch = fresh.slice(i, i + SEND_BATCH_SIZE);
      await step.sendEvent(
        `request-department-debriefs-${i / SEND_BATCH_SIZE}`,
        batch.map(({ department, claim }) =>
          debriefEvent(claim.id, department.id, findings),
        ),
      );
    }

    return {
      departmentCount: fresh.length,
      skipped: claims.length - fresh.length,
    };
  },
);

/**
 * Write one department's debrief into its claimed row.
 *
 * Concurrency is keyed on the department so two runs for the same department
 * cannot interleave their writes. Idempotency is keyed on the row id, so a
 * duplicated event is a no-op rather than a second agent call.
 */
export const generateDepartmentDebrief = inngest.createFunction(
  {
    id: "generate-department-debrief",
    idempotency: "event.data.key",
    concurrency: { key: "event.data.departmentId", limit: 1 },
  },
  { event: DEBRIEF_EVENT },
  async ({ event, step, logger }) => {
    if (!isEnabled("debrief")) {
      logger.info("debrief feature is off");
      return { skipped: "feature-disabled" as const };
    }
    const { debriefId, departmentId, findings } =
      event.data as DebriefEventData;

    try {
      const context = await step.run("load-context", async () => {
        const [department, previous, workOrders] = await Promise.all([
          prisma.department.findUnique({
            where: { id: departmentId },
            select: { name: true, description: true },
          }),
          prisma.debrief.findFirst({
            ...newestReadyRun(departmentId),
            select: { bullets: true, createdAt: true },
          }),
          prisma.workOrderTicket.findMany({
            where: topLevelOpenWorkOrderWhere(departmentId),
            orderBy: { updatedAt: "desc" },
            take: WORK_ORDER_LIMIT,
            select: {
              id: true,
              summary: true,
              status: true,
              vulnerabilities: {
                select: { displayId: true },
                take: WORK_ORDER_LLM_VULNERABILITY_LIMIT,
              },
              _count: { select: { vulnerabilities: true } },
            },
          }),
        ]);

        if (!department)
          throw new Error(`Department ${departmentId} not found`);

        return {
          departmentName: department.name,
          departmentDescription: department.description,
          previousBullets: previous ? parseBullets(previous.bullets) : [],
          previousAgeDays: previous
            ? utcDaysBetween(previous.createdAt, new Date())
            : 0,
          workOrders: workOrders.map(formatWorkOrderLine),
        };
      });

      const beat = (label: string) =>
        step.run(`heartbeat-${label}`, () =>
          prisma.debrief.update({
            where: { id: debriefId },
            data: { status: "Generating" },
            select: { id: true },
          }),
        );

      await beat("context-loaded");

      let surveyed = findings;
      if (!surveyed) {
        surveyed = await step.run("scout", () => runDebriefScout());
        // The scout is the long step, so mark progress after it. On the fan-out
        // path the findings arrive with the event and nothing has elapsed.
        await beat("survey-ready");
      }

      const written = await step.run("write", () =>
        writeDepartmentDebrief({ ...context, findings: surveyed }),
      );

      return await step.run("persist", async () => {
        // An empty result means every bullet collapsed during repair. There is
        // nothing to show, and Ready with no bullets renders an empty card.
        //
        // One update either way, so a Failed row cannot keep the bullets of an
        // earlier Ready run.
        const ok = written.bullets.length > 0;

        const persisted = await prisma.debrief.update({
          where: { id: debriefId },
          data: ok
            ? {
                status: "Ready",
                bullets: written.bullets,
                model: written.model,
                error: null,
              }
            : {
                status: "Failed",
                bullets: [],
                error: "Writer produced no usable bullets",
              },
          select: { createdAt: true },
        });

        // Nothing reads a run once a newer Ready one exists. Pruning here
        // rather than on a schedule keeps a department to one stored brief.
        //
        // Housekeeping only, so a failure must not fail this step. The brief is
        // already written and Ready. If the step exhausted its retries, the
        // catch below would mark that good brief Failed, and the card shows
        // bullets only from a Ready row.
        let pruned = 0;
        if (ok) {
          try {
            pruned = await pruneSupersededDebriefs(
              departmentId,
              persisted.createdAt,
            );
          } catch (err) {
            logger.warn("Debrief prune failed", {
              debriefId,
              departmentId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        const outcome = {
          debriefId,
          departmentId,
          bulletCount: written.bullets.length,
          status: ok ? ("Ready" as const) : ("Failed" as const),
          findingsSource: findings ? ("event" as const) : ("scout" as const),
          pruned,
        };

        logger.info("Debrief run finished", outcome);

        return outcome;
      });
    } catch (err) {
      // Never leave a row stuck on Generating: the in-flight guard would then
      // block this department until the staleness bound expires.
      const message = err instanceof Error ? err.message : String(err);
      logger.error("Debrief run failed", {
        debriefId,
        departmentId,
        status: "Failed",
        error: message,
      });

      // Only a run still Generating may be marked Failed. An error raised
      // after the brief reached Ready must not undo it, and the row can be
      // gone entirely — a department deleted mid-run cascades to its debriefs.
      // updateMany matches nothing in both cases instead of throwing, so the
      // original failure is what surfaces.
      await step.run("mark-failed", () =>
        prisma.debrief.updateMany({
          where: { id: debriefId, status: "Generating" },
          data: { status: "Failed", error: message },
        }),
      );
      throw err;
    }
  },
);
