import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  type UIMessage,
} from "ai";
import { buildChatGraph } from "@/features/agents/chat/graph";
import { generateThreadTitle } from "@/features/agents/shared/generate-thread-title";
import {
  ensureThread,
  lastAssistantTurnAwaitsRecommendation,
  loadHistoryMessages,
  saveAssistantMessage,
  saveUserMessage,
  userMessageCount,
} from "@/features/agents/shared/history";
import { REQUEST_RECOMMENDATION_TOOL } from "@/features/agents/shared/recommendation-window";
import {
  streamGraphToUI,
  writeRecommendationMarker,
} from "@/features/agents/shared/stream-bridge";
import { assetDeviceInclude } from "@/features/assets/types";
import { USER_ROLES, type UserRole } from "@/features/chat/utils";
import { deviceGroupMatchingInclude } from "@/features/vulnerabilities/types";
import { summarizeRecordMetrics } from "@/features/vulnerabilities/utils";
import { AffectedStatus } from "@/generated/prisma";
import { getSession } from "@/lib/auth-utils";
import prisma from "@/lib/db";
import { getFeatures, isEnabled } from "@/lib/features/server";

export const runtime = "nodejs";
export const maxDuration = 120;

interface ChatBody {
  messages: UIMessage[];
  threadId?: string;
  userRole?: UserRole;
  assetId?: string;
  vulnerabilityId?: string;
  fromReports?: boolean;
}

function textOf(message: UIMessage | undefined): string {
  return (message?.parts ?? [])
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("");
}

/** Pull the displayable text + tool parts out of the streamed response message. */
function splitAssistant(message: UIMessage): {
  content: string;
  // biome-ignore lint/suspicious/noExplicitAny: serialized UI tool parts
  toolCalls: any[];
} {
  const content = textOf(message);
  const toolCalls = (message.parts ?? []).filter(
    (p) => p.type === "dynamic-tool" || p.type.startsWith("tool-"),
  );
  return { content, toolCalls };
}

export async function POST(req: Request) {
  const session = await getSession();
  if (!session?.user?.id) {
    return new Response("Unauthorized", { status: 401 });
  }
  if (!isEnabled("chat")) return new Response("Not found", { status: 404 });

  const userId = session.user.id;

  const body = (await req.json()) as ChatBody;
  const userRole: UserRole = USER_ROLES.includes(body.userRole as UserRole)
    ? (body.userRole as UserRole)
    : "hospital administration";

  const newUserMessage = body.messages?.at(-1);
  if (!newUserMessage || newUserMessage.role !== "user") {
    return new Response("Last message must be from the user", { status: 400 });
  }
  const userText = textOf(newUserMessage);
  const threadId = body.threadId ?? crypto.randomUUID();
  const { assetId, vulnerabilityId } = body;
  const fromReports = body.fromReports === true && isEnabled("reports");
  let userMessageSaved = false;

  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      // Open the stream and flush the first chunk BEFORE the network-bound work.
      // On Vercel, any awaits before returning the Response delay the entire
      // body (perceived as "no streaming, just a spinner"), so all the DB
      // round-trips + graph run happen here, after the connection is live.
      writer.write({ type: "start" });

      // Persist the user's turn, then hydrate the full conversation from the DB
      // (authoritative — we don't trust client-side message state).
      await ensureThread(threadId, userId, userText);
      const resumeRecommendation =
        await lastAssistantTurnAwaitsRecommendation(threadId);
      await saveUserMessage(threadId, newUserMessage.id, userText);
      userMessageSaved = true;
      const history = await loadHistoryMessages(threadId);

      const openAsset = assetId
        ? await prisma.asset.findUnique({
            where: { id: assetId },
            include: assetDeviceInclude,
          })
        : null;
      const vulnerabilityRow = vulnerabilityId
        ? await prisma.vulnerability.findUnique({
            where: { id: vulnerabilityId },
            include: {
              affected: {
                where: { status: { not: AffectedStatus.NOT_AFFECTED } },
                include: { deviceGroupMatching: deviceGroupMatchingInclude },
              },
              records: { select: { metrics: true } },
            },
          })
        : null;
      const openVulnerability = vulnerabilityRow && {
        ...vulnerabilityRow,
        deviceGroupMatchings: vulnerabilityRow.affected.map(
          (a) => a.deviceGroupMatching,
        ),
        metrics: summarizeRecordMetrics(vulnerabilityRow.records),
      };

      const graph = buildChatGraph({
        userId,
        userRole,
        threadId,
        assetData: openAsset ?? undefined,
        vulnerabilityData: openVulnerability ?? undefined,
        fromReports,
        features: getFeatures(),
      });

      if (resumeRecommendation) writeRecommendationMarker(writer);
      await streamGraphToUI({
        graph,
        input: { messages: history, recommending: resumeRecommendation },
        writer,
      });
      writer.write({ type: "finish" });
    },
    onError: (error) =>
      error instanceof Error ? error.message : String(error),
    onFinish: async ({ responseMessage }) => {
      if (!userMessageSaved) return;
      const { content, toolCalls } = splitAssistant(responseMessage);
      const producedNothingButTheResumeMarker =
        !content.trim() &&
        toolCalls.length === 1 &&
        toolCalls[0]?.type === `tool-${REQUEST_RECOMMENDATION_TOOL}`;
      if (
        (content.trim() || toolCalls.length) &&
        !producedNothingButTheResumeMarker
      ) {
        await saveAssistantMessage(threadId, content, toolCalls);
      }
      // Title on the first exchange only.
      if ((await userMessageCount(threadId)) === 1) {
        const title = await generateThreadTitle({
          userMessage: userText,
          assistantText: content,
        });
        if (title) {
          await prisma.chatThread.update({
            where: { id: threadId, userId },
            data: { title },
          });
        }
      }
    },
  });

  return createUIMessageStreamResponse({
    stream,
    headers: {
      "x-thread-id": threadId,
      // `no-transform` stops edge proxies/CDNs from buffering or transforming
      // the SSE stream (belt-and-suspenders alongside the SDK's x-accel-buffering).
      "cache-control": "no-cache, no-transform",
    },
  });
}
