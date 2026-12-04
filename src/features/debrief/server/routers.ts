import "server-only";
import { TRPCError } from "@trpc/server";
import { requestDebrief } from "@/inngest/events/debrief";
import prisma from "@/lib/db";
import { createTRPCRouter, featureProcedure } from "@/trpc/init";
import {
  claimDebriefRun,
  isDebriefAbandoned,
  newestReadyRun,
  parseBullets,
} from "./runs";

async function callerDepartmentId(userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { departmentId: true },
  });
  return user?.departmentId ?? null;
}

export const debriefRouter = createTRPCRouter({
  getForMyDepartment: featureProcedure("debrief").query(async ({ ctx }) => {
    const departmentId = await callerDepartmentId(ctx.auth.user.id);
    if (!departmentId) return null;

    // Two rows, because they answer different questions. The newest Ready run
    // is what the reader should see; the newest run of any status is what the
    // card reports about. Reading only the newest row would hide the last good
    // brief the moment someone presses Regenerate.
    const [ready, latest] = await Promise.all([
      // `error` stays server-side; the UI shows a fixed message.
      prisma.debrief.findFirst({
        ...newestReadyRun(departmentId),
        select: { bullets: true, createdAt: true },
      }),
      prisma.debrief.findFirst({
        where: { departmentId },
        orderBy: { createdAt: "desc" },
        select: {
          status: true,
          updatedAt: true,
          department: { select: { id: true, name: true } },
        },
      }),
    ]);

    if (!latest) return null;

    // A worker that dies between heartbeats leaves its row on `Generating`
    // forever. Read it as the failure it is, so the card stops polling and its
    // Regenerate button re-enables.
    const status = isDebriefAbandoned(latest) ? "Failed" : latest.status;

    return {
      department: latest.department,
      bullets: ready ? parseBullets(ready.bullets) : [],
      generatedAt: ready?.createdAt ?? null,
      pending: status === "Generating",
      lastRunFailed: status === "Failed",
    };
  }),

  regenerate: featureProcedure("debrief").mutation(async ({ ctx }) => {
    const departmentId = await callerDepartmentId(ctx.auth.user.id);
    if (!departmentId) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "You must belong to a department to generate a debrief.",
      });
    }

    const { id, created } = await claimDebriefRun(departmentId);

    if (!created) return { id, queued: false };

    const dispatched = await requestDebrief(id, departmentId);
    if (!dispatched) {
      await prisma.debrief.update({
        where: { id },
        data: { status: "Failed", error: "Could not queue the debrief run." },
      });
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Could not queue the debrief run. Please try again.",
      });
    }

    return { id, queued: true };
  }),
});
