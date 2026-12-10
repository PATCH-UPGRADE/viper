import "server-only";
import { assetAgentNameSelect } from "@/features/assets/utils";
import { decryptCredentials } from "@/features/integrations/core/credentials";
import { requirePlatform } from "@/features/integrations/core/registry";
import { openSession } from "@/features/integrations/core/session";
import type { WorkOrderDraftInput } from "@/features/integrations/core/types";
import { attachExternalMapping } from "@/features/tracking/server/asset-tickets";
import { DEFAULT_TICKET_CATEGORY } from "@/features/tracking/types";
import { SubmissionState } from "@/generated/prisma";
import { inngest } from "@/inngest/client";
import prisma from "@/lib/db";
import { updateIgnoredFields } from "@/lib/provenance/write";
import { labelFor } from "./targets";

/**
 * Filing a draft work order on whichever platform manages its assets.
 *
 * Nothing here knows a platform. The integration row names one, the registry
 * hands back its module, and the module owns the payload shape, the draft, and
 * the call. Adding a platform must not require an edit to this file.
 */

/**
 * Read the platform's module and settings, and open its session.
 *
 * Signing in can be expensive — Fleet drives a headless browser — so a
 * submission that covers several assets files every asset through one session.
 * The session signs in on its first request, so a submission with nothing left
 * to file never signs in. How that session is made is the platform's business,
 * not this file's.
 */
async function prepareFiling(integrationId: string) {
  const integration = await prisma.integration.findUniqueOrThrow({
    where: { id: integrationId },
    select: { platform: true, config: true, credentials: true, name: true },
  });

  const connector = requirePlatform(integration.platform);
  const module = connector.workOrders;

  if (!module) {
    throw new Error(
      `${integration.name} cannot have work orders filed on it — its platform does not support filing.`,
    );
  }

  const config = connector.definition.configSchema.parse(integration.config);
  const creds = integration.credentials
    ? connector.definition.credentialSchema.parse(
        decryptCredentials(integration.credentials),
      )
    : null;

  if (!creds) {
    throw new Error(
      `${integration.name} has no stored credentials — cannot sign in to file a work order.`,
    );
  }

  return {
    module,
    config,
    session: openSession(connector, { integrationId, config, creds }),
  };
}

/**
 * Claim a ticket for submission.
 *
 * The compare-and-swap is the whole point: two approvals racing each other both
 * read PENDING, but only one write moves it to SUBMITTING, and the loser files
 * nothing. A boolean flag could not express this.
 */
export async function claimForSubmission(ticketId: string): Promise<boolean> {
  const count = await updateIgnoredFields(
    prisma,
    "WORK_ORDER",
    {
      id: ticketId,
      submissionState: {
        in: [SubmissionState.PENDING, SubmissionState.FAILED],
      },
    },
    {
      submissionState: SubmissionState.SUBMITTING,
      submissionError: null,
    },
  );
  return count === 1;
}

export async function releaseClaim(
  ticketId: string,
  error: unknown,
): Promise<void> {
  await updateIgnoredFields(
    prisma,
    "WORK_ORDER",
    { id: ticketId },
    {
      submissionState: SubmissionState.FAILED,
      submissionError:
        error instanceof Error
          ? error.message
          : String(error ?? "Unknown error"),
    },
  );
}

/**
 * Claim a promoted ticket and queue the job that files it.
 *
 * Both approval paths — a chat proposal and an accepted mitigation plan — end
 * here, so the claim and the queueing stay in step. The filing itself runs as a
 * job because one work order can cover dozens of assets and signing in to a
 * vendor is slow.
 *
 * Never throws. A caller that must surface the failure reads `error`; a caller
 * approving many tickets at once carries on with the rest.
 */
export async function dispatchSubmission(
  ticketId: string,
  actorId: string,
): Promise<{ submissionState: SubmissionState; error?: string }> {
  // Two approvals racing each other both read PENDING; only one claim wins, and
  // the loser must not send a second order.
  if (!(await claimForSubmission(ticketId))) {
    const current = await prisma.workOrderTicket.findUniqueOrThrow({
      where: { id: ticketId },
      select: { submissionState: true },
    });
    return { submissionState: current.submissionState };
  }

  // The claim is held from here on. If the job is never queued, nothing else
  // releases it, and the ticket stays SUBMITTING forever with no filing and no
  // retry, so hand it back before reporting the failure.
  try {
    await inngest.send({
      name: "workOrder/submit.requested",
      data: { ticketId, actorId },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Unknown error";
    try {
      await releaseClaim(ticketId, error);
    } catch (releaseError) {
      console.error(
        `dispatchSubmission: ${ticketId} is stuck in SUBMITTING — releasing the claim failed`,
        releaseError,
      );
      return {
        submissionState: SubmissionState.SUBMITTING,
        error: `${reason} (the claim could not be released, so this work order needs manual attention)`,
      };
    }
    return { submissionState: SubmissionState.FAILED, error: reason };
  }

  return { submissionState: SubmissionState.SUBMITTING };
}

interface SubmissionFailure {
  asset: string;
  message: string;
}

/**
 * File one already-claimed ticket. Returns what was filed and what failed.
 *
 * Failures are collected per asset rather than aborting: an order the platform
 * did accept must still be recorded here, or the next attempt files it twice.
 */
export async function fileClaimedTicket(
  ticketId: string,
  actorId: string,
): Promise<{ externalIds: string[]; failures: SubmissionFailure[] }> {
  const ticket = await prisma.workOrderTicket.findUniqueOrThrow({
    where: { id: ticketId },
    select: {
      id: true,
      summary: true,
      body: true,
      category: true,
      scheduledAt: true,
      scheduledEndTime: true,
      platformPayload: true,
      targetIntegrationId: true,
      assets: {
        select: {
          asset: { select: assetAgentNameSelect },
          ticketId: true,
        },
      },
    },
  });

  if (!ticket.targetIntegrationId) {
    throw new Error("This work order names no platform to file it on.");
  }
  // Narrowed once, so the per-asset writes below need no cast.
  const integrationId = ticket.targetIntegrationId;

  const actor = await prisma.user.findUniqueOrThrow({
    where: { id: actorId },
    select: { name: true, email: true },
  });

  const { session, config, module } = await prepareFiling(integrationId);
  const payload = module.payloadSchema.parse(ticket.platformPayload ?? {});
  // Re-checked at the point of sending. The proposal was validated when it was
  // drafted, but a stored payload can outlive the rules that accepted it.
  module.assertSubmittable?.(payload);

  const assetExternalIds = new Map(
    (
      await prisma.externalAssetMapping.findMany({
        where: {
          integrationId,
          itemId: { in: ticket.assets.map((a) => a.asset.id) },
        },
        select: { itemId: true, externalId: true },
      })
    ).map((m) => [m.itemId, m.externalId]),
  );

  // A FAILED ticket can be claimed again, and a child that already carries a
  // mapping for this integration was filed on a previous attempt. Sending it
  // again would open a second order on the vendor for the same asset.
  const alreadyFiled = new Map(
    (
      await prisma.externalWorkOrderMapping.findMany({
        where: {
          integrationId,
          itemId: { in: ticket.assets.map((a) => a.ticketId) },
        },
        select: { itemId: true, externalId: true },
      })
    ).map((m) => [m.itemId, m.externalId]),
  );

  const externalIds: string[] = [];
  const failures: SubmissionFailure[] = [];

  for (const { asset, ticketId: childTicketId } of ticket.assets) {
    const alreadyOpen = alreadyFiled.get(childTicketId);
    if (alreadyOpen) {
      externalIds.push(alreadyOpen);
      continue;
    }

    const label = labelFor(asset);
    try {
      const input: WorkOrderDraftInput = {
        summary: ticket.summary,
        description: ticket.body ?? "",
        category: ticket.category ?? DEFAULT_TICKET_CATEGORY,
        scheduledAt: ticket.scheduledAt?.toISOString() ?? null,
        scheduledEndTime: ticket.scheduledEndTime?.toISOString() ?? null,
        asset: {
          id: asset.id,
          hostname: asset.hostname,
          ip: asset.ip,
          externalId: assetExternalIds.get(asset.id) ?? null,
        },
        actor: { name: actor.name, email: actor.email ?? "" },
        payload,
        reference: ticket.id,
      };

      const result = await module.create(
        session,
        module.toDraft(input, config),
        config,
      );
      externalIds.push(result.externalId);

      // One write per asset, deliberately: an order the vendor accepted is
      // recorded before the next call, so a crash mid-loop cannot re-file it.
      // The upsert is atomic on its own, so it needs no transaction.
      //
      // Its own catch, because the order is already open at the vendor by this
      // point. Counting a failed write as a failed filing would hide the id
      // the vendor gave us, and the next attempt would file the order twice.
      try {
        await attachExternalMapping(prisma, childTicketId, {
          integrationId,
          externalId: result.externalId,
          lastSynced: new Date(),
        });
      } catch (error) {
        failures.push({
          asset: label,
          message: `filed as ${result.externalId}, but recording it failed: ${
            error instanceof Error ? error.message : "Unknown error"
          }`,
        });
      }
    } catch (error) {
      failures.push({
        asset: label,
        message: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }

  return { externalIds, failures };
}

/** Roll the parent up from what its per-asset children managed. */
export async function finishSubmission(
  ticketId: string,
  filed: number,
  failures: SubmissionFailure[],
): Promise<void> {
  const detail = failures.map((f) => `${f.asset} — ${f.message}`).join("; ");

  await updateIgnoredFields(
    prisma,
    "WORK_ORDER",
    { id: ticketId },
    filed > 0
      ? {
          submissionState: SubmissionState.SUBMITTED,
          submittedAt: new Date(),
          submissionError: failures.length
            ? `Filed ${filed}, failed ${failures.length}: ${detail}`
            : null,
        }
      : {
          submissionState: SubmissionState.FAILED,
          // No failures and nothing filed means the order reached no asset at
          // all. Without a message the user sees a failure with no reason.
          submissionError:
            detail || "Nothing was filed: this work order covers no assets.",
        },
  );
}
