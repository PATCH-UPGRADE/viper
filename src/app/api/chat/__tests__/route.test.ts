// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FeatureKey, Features } from "@/config/features";

vi.mock("server-only", () => ({}));

const { mockGetSession, mockIsEnabled, mockGetFeatures, mockBuildChatGraph } =
  vi.hoisted(() => ({
    mockGetSession: vi.fn(),
    mockIsEnabled: vi.fn<(key: FeatureKey) => boolean>(),
    mockGetFeatures: vi.fn<() => Features>(),
    mockBuildChatGraph: vi.fn(),
  }));

vi.mock("@/lib/auth-utils", () => ({ getSession: mockGetSession }));
vi.mock("@/lib/features/server", () => ({
  isEnabled: mockIsEnabled,
  getFeatures: mockGetFeatures,
}));
vi.mock("@/features/agents/chat/graph", () => ({
  buildChatGraph: mockBuildChatGraph,
}));
vi.mock("@/features/agents/shared/history", () => ({
  ensureThread: vi.fn(async () => {}),
  lastAssistantTurnAwaitsRecommendation: vi.fn(async () => false),
  loadHistoryMessages: vi.fn(async () => []),
  saveAssistantMessage: vi.fn(async () => {}),
  saveUserMessage: vi.fn(async () => {}),
  userMessageCount: vi.fn(async () => 2),
}));
vi.mock("@/features/agents/shared/stream-bridge", () => ({
  streamGraphToUI: vi.fn(async () => {}),
  writeRecommendationMarker: vi.fn(),
}));
vi.mock("@/features/agents/shared/generate-thread-title", () => ({
  generateThreadTitle: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ default: {} }));

import { allFeatures } from "@/test/features";
import { POST } from "../route";

/** Point both mocked flag functions at the same flags. */
function useFlags(overrides: Partial<Features> = {}): Features {
  const features = allFeatures(overrides);
  mockGetFeatures.mockReturnValue(features);
  mockIsEnabled.mockImplementation((key) => features[key]);
  return features;
}

function chatRequest(extra: Record<string, unknown> = {}): Request {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: [
        { id: "m1", role: "user", parts: [{ type: "text", text: "Hello" }] },
      ],
      threadId: "thread-1",
      ...extra,
    }),
  });
}

/** Sends the request and reads the whole streamed body, so the graph is built. */
async function send(extra: Record<string, unknown> = {}): Promise<Response> {
  const res = await POST(chatRequest(extra));
  await res.text();
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSession.mockResolvedValue({ user: { id: "user-1" } });
  mockBuildChatGraph.mockReturnValue({});
  useFlags();
});

describe("POST /api/chat — feature flags", () => {
  it("returns 401 to a signed-out caller before looking at the flags", async () => {
    mockGetSession.mockResolvedValue(null);
    useFlags({ chat: false, reports: false });

    const res = await send();

    expect(res.status).toBe(401);
    expect(mockIsEnabled).not.toHaveBeenCalled();
  });

  it("returns 404 with chat off, and never builds the graph", async () => {
    useFlags({ chat: false, reports: false }); // reports requires chat

    const res = await send();

    expect(res.status).toBe(404);
    expect(mockBuildChatGraph).not.toHaveBeenCalled();
  });

  it("passes this deployment's flags to the graph", async () => {
    const features = useFlags();

    const res = await send();

    expect(res.status).toBe(200);
    expect(mockBuildChatGraph).toHaveBeenCalledWith(
      expect.objectContaining({ features, fromReports: false }),
    );
  });

  it("honours fromReports when reports is on", async () => {
    useFlags();

    await send({ fromReports: true });

    expect(mockBuildChatGraph).toHaveBeenCalledWith(
      expect.objectContaining({ fromReports: true }),
    );
  });

  // A /reports tab left open from before the flag changed still sends fromReports: true.
  // The chat must keep working, just without the report.
  it("ignores fromReports when reports is off, and still answers", async () => {
    useFlags({ reports: false });

    const res = await send({ fromReports: true });

    expect(res.status).toBe(200);
    expect(mockBuildChatGraph).toHaveBeenCalledWith(
      expect.objectContaining({ fromReports: false }),
    );
  });

  it("treats anything but the boolean true as not from reports", async () => {
    useFlags();

    await send({ fromReports: "yes" });

    expect(mockBuildChatGraph).toHaveBeenCalledWith(
      expect.objectContaining({ fromReports: false }),
    );
  });
});
