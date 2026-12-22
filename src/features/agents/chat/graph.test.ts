// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { constructedModelFields } = vi.hoisted(() => ({
  constructedModelFields: [] as Record<string, unknown>[],
}));

vi.mock("server-only", () => ({}));
vi.mock("../shared/build-graph", () => ({ buildAgentGraph: vi.fn() }));
vi.mock("@langchain/openai", () => ({
  ChatOpenAI: class {
    constructor(fields: Record<string, unknown>) {
      constructedModelFields.push(fields);
    }

    bindTools(tools: { name: string }[]) {
      return { boundToolNames: tools.map((tool) => tool.name) };
    }
  },
}));
vi.mock("@/lib/markdown", () => ({
  assetToMarkdown: () => "ASSET MARKDOWN",
  vulnerabilityToMarkdown: () => "VULNERABILITY MARKDOWN",
}));

import type {
  AssetForMarkdown,
  VulnerabilityForMarkdown,
} from "@/lib/markdown";
import { allFeatures } from "@/test/features";
import { buildAgentGraph } from "../shared/build-graph";
import { buildChatGraph, buildSystemPrompt } from "./graph";

beforeEach(() => {
  vi.clearAllMocks();
  constructedModelFields.length = 0;
  vi.stubEnv("BEDROCK_REGION", undefined); // OPENAI only
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const graphConfig = () => vi.mocked(buildAgentGraph).mock.calls[0][0];

describe("chat system prompt — write_report", () => {
  it("describes write_report in the tool list", () => {
    expect(buildSystemPrompt(allFeatures(), "hospital administration")).toMatch(
      /write_report: create or replace/,
    );
  });

  it("tells the model how to cite records and what happens to a bad citation", () => {
    const prompt = buildSystemPrompt(allFeatures(), "hospital administration");
    expect(prompt).toContain("[MRI-01](/assets/<id>)");
    expect(prompt).toMatch(/not retrieved[\s\S]*is refused/);
  });

  it("tells the model to say so instead of leaving the report looking complete", () => {
    expect(buildSystemPrompt(allFeatures(), "hospital administration")).toMatch(
      /"Not available"/,
    );
  });

  it("adds the reports bias only when fromReports is set", () => {
    const marker = /<surface>The user is on the reports view/;
    expect(
      buildSystemPrompt(allFeatures(), "hospital administration", true),
    ).toMatch(marker);
    expect(
      buildSystemPrompt(allFeatures(), "hospital administration"),
    ).not.toMatch(marker);
  });

  it("preloads the time and the notes, and registers the report tools", async () => {
    buildChatGraph({
      userId: "user",
      threadId: "thread",
      features: allFeatures(),
      loadNotes: async () => "Hospital notes",
    });
    const config = graphConfig();
    expect(await config.preload()).toMatch(
      /^<current_time>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z<\/current_time>\n\nHospital notes$/,
    );
    for (const name of [
      "search_report",
      "read_report",
      "edit_report",
      "write_report",
    ]) {
      expect(config.tools.some((tool) => tool.name === name)).toBe(true);
    }
  });
});

describe("chat system prompt — request_recommendation", () => {
  it("describes request_recommendation and tells the model to call it before fetching", () => {
    const prompt = buildSystemPrompt(allFeatures(), "hospital administration");
    expect(prompt).toMatch(
      /request_recommendation: hand the turn to the remediation advisor/,
    );
    expect(prompt).toMatch(/before\s+fetching data or answering/);
    expect(prompt).toMatch(/follow-up to an\s+answer the advisor gave/);
  });

  // The advisor node has no edge back to the chat model and binds neither
  // record_note nor write_report, so a combined request loses that half unless
  // the chat model is told to handle it before handing the turn over.
  it("says what to do when the same message also asks for a note or a report", () => {
    const prompt = buildSystemPrompt(allFeatures(), "hospital administration");
    expect(prompt).toMatch(/can neither\s+record notes nor write reports/);
    expect(prompt).toMatch(/call\s+record_note before you hand off/);
    expect(prompt).toMatch(
      /say in your reply that you will write it when\s+they ask again/,
    );
  });

  it("gives request_recommendation's own description the fact-versus-decision examples, since the chat model picks tools mostly from their descriptions", () => {
    buildChatGraph({
      userId: "user",
      threadId: "thread",
      features: allFeatures(),
      loadNotes: async () => "Hospital notes",
    });
    const requestRecommendation = graphConfig().tools.find(
      (tool) => tool.name === "request_recommendation",
    );
    expect(requestRecommendation?.description).toMatch(
      /Call it first and on its own/,
    );
    expect(requestRecommendation?.description).toMatch(
      /'Should we apply it\?' is a decision/,
    );
    expect(requestRecommendation?.description).toMatch(
      /'Is MRI-01 safe to keep using\?' is a decision/,
    );
  });

  it("binds request_recommendation for the chat model and hands a recommendation node to the graph", () => {
    buildChatGraph({
      userId: "user",
      threadId: "thread",
      features: allFeatures(),
      loadNotes: async () => "Hospital notes",
    });
    const config = graphConfig();
    expect(
      config.tools.some((tool) => tool.name === "request_recommendation"),
    ).toBe(true);
    expect(config.recommendation).toBeDefined();
    expect(config.recommendation?.systemMessage.content).toMatch(
      /remediation advisor for a hospital environment/,
    );
    expect(config.recommendation?.systemMessage.content).not.toContain(
      "request_recommendation",
    );
  });
});

describe("focus record", () => {
  const asset = { id: "asset-1" } as unknown as AssetForMarkdown;
  const vulnerability = {
    id: "vuln-1",
  } as unknown as VulnerabilityForMarkdown;

  it("appends the asset the user has open to both prompts", () => {
    buildChatGraph({
      userId: "user",
      threadId: "thread",
      userRole: "IT staff",
      assetData: asset,
      features: allFeatures(),
      loadNotes: async () => "Hospital notes",
    });
    const config = graphConfig();
    for (const prompt of [
      config.systemMessage.content,
      config.recommendation?.systemMessage.content,
    ]) {
      expect(prompt).toContain("<asset_focus>");
      expect(prompt).toContain("ASSET MARKDOWN");
      expect(prompt).toContain(
        "<role_focus_asset>The user is IT staff. Focus on technical details:",
      );
      expect(prompt).not.toContain("<vuln_focus>");
    }
  });

  it("appends the vulnerability the user has open to both prompts", () => {
    buildChatGraph({
      userId: "user",
      threadId: "thread",
      vulnerabilityData: vulnerability,
      features: allFeatures(),
      loadNotes: async () => "Hospital notes",
    });
    const config = graphConfig();
    for (const prompt of [
      config.systemMessage.content,
      config.recommendation?.systemMessage.content,
    ]) {
      expect(prompt).toContain("<vuln_focus>");
      expect(prompt).toContain("VULNERABILITY MARKDOWN");
      expect(prompt).not.toContain("<asset_focus>");
    }
  });

  it("adds no focus block when the chat is not embedded in a drawer", () => {
    buildChatGraph({
      userId: "user",
      threadId: "thread",
      features: allFeatures(),
      loadNotes: async () => "Hospital notes",
    });
    const config = graphConfig();
    expect(config.systemMessage.content).not.toMatch(
      /_focus>|<role_focus_(asset|vuln)/,
    );
    expect(config.recommendation?.systemMessage.content).not.toMatch(
      /_focus>|<role_focus_(asset|vuln)/,
    );
  });
});

describe("reports view", () => {
  type BoundModel = { boundToolNames: string[] };
  const recommendationToolNames = () =>
    (graphConfig().recommendation?.model as unknown as BoundModel)
      .boundToolNames;

  const reportTools = [
    "search_report",
    "read_report",
    "edit_report",
    "write_report",
  ];

  it("gives the recommendation node every report tool on the reports view, since the saved report is not in its context", () => {
    buildChatGraph({
      userId: "user",
      threadId: "thread",
      fromReports: true,
      features: allFeatures(),
      loadNotes: async () => "Hospital notes",
    });
    expect(recommendationToolNames()).toEqual(
      expect.arrayContaining(reportTools),
    );
    const prompt = graphConfig().recommendation?.systemMessage.content;
    expect(prompt).toMatch(/search_report \/ read_report \/ edit_report:/);
    expect(prompt).toMatch(/write_report: create the report/);
  });

  it("keeps every report tool away from the recommendation node outside the reports view", () => {
    buildChatGraph({
      userId: "user",
      threadId: "thread",
      features: allFeatures(),
      loadNotes: async () => "Hospital notes",
    });
    for (const toolName of reportTools) {
      expect(recommendationToolNames()).not.toContain(toolName);
    }
    expect(graphConfig().recommendation?.systemMessage.content).toMatch(
      /You cannot read or change this conversation's saved report/,
    );
  });

  it("tells the chat model the advisor writes the report on the reports view", () => {
    const marker = /on this view the advisor writes the report itself/;
    expect(
      buildSystemPrompt(allFeatures(), "hospital administration", true),
    ).toMatch(marker);
    expect(
      buildSystemPrompt(allFeatures(), "hospital administration"),
    ).not.toMatch(marker);
  });
});

describe("recommendation model configuration", () => {
  const recommendationModelFields = () => {
    buildChatGraph({
      userId: "user",
      threadId: "thread",
      features: allFeatures(),
      loadNotes: async () => "Hospital notes",
    });
    return constructedModelFields.find(
      (fields) =>
        (fields.reasoning as { effort?: string } | undefined)?.effort ===
        "high",
    );
  };

  it("uses high reasoning effort with a summary, since OpenAI streams no reasoning text without one", () => {
    const fields = recommendationModelFields();
    expect(fields?.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(fields).not.toHaveProperty("temperature");
  });

  it("runs the chat model without reasoning, as the fast router", () => {
    buildChatGraph({
      userId: "user",
      threadId: "thread",
      features: allFeatures(),
      loadNotes: async () => "Hospital notes",
    });
    expect(constructedModelFields[0]?.reasoning).toEqual({ effort: "none" });
  });
  it("on Bedrock, sends the recommendation reasoning through modelKawrgs", () => {
    vi.stubEnv("BEDROCK_REGION", "us-east-2");
    buildChatGraph({
      userId: "user",
      threadId: "thread",
      features: allFeatures(),
      loadNotes: async () => "Hospital notes",
    });
    const fields = constructedModelFields.find(
      (f) =>
        (f.modelKwargs as { reasoning?: { effort?: string } } | undefined)
          ?.reasoning?.effort === "high",
    );
    expect(fields?.modelKwargs).toEqual({
      reasoning: { effort: "high", summary: "auto" },
    });
    expect(fields).not.toHaveProperty("reasoning");
    expect(fields?.model).toBe("us.openai.gpt-6.1-sol");
  });
});

describe("buildSystemPrompt — current date", () => {
  it("gives today's date, without the time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-21T15:00:00Z"));
    try {
      const prompt = buildSystemPrompt(
        allFeatures(),
        "hospital administration",
      );
      expect(prompt).toContain("Today is 2026-10-21 (UTC).");
      expect(prompt).not.toContain("15:00");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("workflows flag", () => {
  const workflowsOff = allFeatures({ workflows: false });

  const WORKFLOW_RECORDS =
    /workflows\.getMany|\/workflows\/|clinical workflows, inbox/;

  it("with workflows off, the chat prompt never mentions workflow records", () => {
    expect(
      buildSystemPrompt(workflowsOff, "hospital administration"),
    ).not.toMatch(WORKFLOW_RECORDS);
  });

  it("with workflows off, the report citation line has no workflow link", () => {
    const prompt = buildSystemPrompt(workflowsOff, "hospital administration");
    expect(prompt).toContain(
      "[name](/remediations/<id>),\n[notification](/inbox/<id>).",
    );
    expect(prompt).not.toContain("[workflow]");
  });

  it("with workflows off, the chat agent's lookup tool can't reach workflows", () => {
    buildChatGraph({
      userId: "user",
      threadId: "thread",
      features: workflowsOff,
      loadNotes: async () => "Hospital notes",
    });
    const lookup = graphConfig().tools.find(
      (tool) => tool.name === "query_platform_data",
    );
    expect(lookup?.description).not.toContain("workflows.getMany");
    expect(lookup?.description).not.toContain("assets.getManyByWorkflow");
  });
});
