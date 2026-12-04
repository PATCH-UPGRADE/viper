// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  PLATFORM_QUERY_PROCEDURES,
  platformQueryProcedures,
} from "@/features/agents/tools/query-platform-tool";
import { buildAgentTools } from "@/features/agents/tools/registry";
import { USER_ROLES } from "@/features/chat/utils";
import { allFeatures } from "@/test/features";
import {
  buildRecommendationSystemPrompt,
  RECOMMENDATION_TOOL_NAMES,
  REPORTS_VIEW_TOOL_NAMES,
} from "./recommendation-prompt";

/**
 * How each allowlisted router prefix is named in prose. The prompt describes the
 * same domains in words that the allowlist names in dot-paths, so an entry here
 * is a reminder that both `<grounding_rules>` and `<tools>` need the new domain.
 */
const DOMAIN_PHRASES: Record<string, string> = {
  assets: "assets",
  vulnerabilities: "vulnerabilities",
  remediations: "remediations",
  deviceTypes: "device type counts",
  manufacturers: "manufacturers",
  products: "products",
  versions: "versions",
  workflows: "clinical workflows",
  notifications: "notifications",
  tracking: "work orders",
};

const prefixes = () => [
  ...new Set(PLATFORM_QUERY_PROCEDURES.map((p) => p.split(".")[0])),
];

/**
 * The prose blocks, excluding the pasted catalog, which lists everything.
 *
 * Whitespace is collapsed because the prompt is hand-wrapped: "device type
 * counts" can appear as "device\n  type counts", so a raw substring check reports drift
 * that is only a line break.
 */
function proseBlocks(prompt: string) {
  const flatten = (text: string) => text.replace(/\s+/g, " ");
  const grounding = prompt.match(
    /<grounding_rules>([\s\S]*?)<\/grounding_rules>/,
  );
  const tools = prompt.match(/<tools>([\s\S]*?)<\/tools>/);
  return {
    grounding: flatten(grounding?.[1] ?? ""),
    tools: flatten(tools?.[1] ?? ""),
  };
}

describe("recommendation prompt stays in step with the tool allowlist", () => {
  // An agent that trusts a stale summary declines work the tool would have
  // answered, and nothing else fails when the two drift apart.
  it("names every allowlisted domain in <grounding_rules>", () => {
    const { grounding } = proseBlocks(
      buildRecommendationSystemPrompt(allFeatures(), "CISO"),
    );

    const missing = prefixes().filter((prefix) => {
      const phrase = DOMAIN_PHRASES[prefix];
      // An unmapped prefix is a new domain — fail, so both are updated together.
      return phrase === undefined || !grounding.includes(phrase);
    });

    expect(missing).toEqual([]);
  });

  it("names every allowlisted domain in the <tools> block", () => {
    const { tools } = proseBlocks(
      buildRecommendationSystemPrompt(allFeatures(), "CISO"),
    );

    const missing = prefixes().filter((prefix) => {
      const phrase = DOMAIN_PHRASES[prefix];
      return phrase === undefined || !tools.includes(phrase);
    });

    expect(missing).toEqual([]);
  });

  it("embeds the catalog, so procedure inputs cannot drift from the prompt", () => {
    const prompt = buildRecommendationSystemPrompt(allFeatures(), "CISO");

    for (const procedure of PLATFORM_QUERY_PROCEDURES) {
      expect(prompt).toContain(procedure);
    }
  });
});

describe("recommendation prompt grounding rules", () => {
  // The whole point of the tool: answers come from retrieved records, not from
  // the model's prior. Losing these lines is how invented CVSS scores appear.
  it("forbids inventing the values a reader would act on", () => {
    const prompt = buildRecommendationSystemPrompt(allFeatures(), "CISO");

    expect(prompt).toMatch(/Never invent CVSS scores/);
    expect(prompt).toMatch(/EPSS values, KEV status, asset IDs, hostnames/);
    expect(prompt).toMatch(/scheduling\s+windows/);
  });

  it("tells the model to say so when a fact cannot be retrieved", () => {
    expect(buildRecommendationSystemPrompt(allFeatures(), "CISO")).toMatch(
      /say so explicitly/,
    );
  });

  it("builds a prompt for every role, with that role's instructions", () => {
    for (const role of USER_ROLES) {
      const prompt = buildRecommendationSystemPrompt(allFeatures(), role);
      expect(prompt).toContain(`The user has the role ${role}`);
      expect(prompt.length).toBeGreaterThan(1000);
    }
  });
});

describe("recommendation prompt names the tools the recommendation node binds", () => {
  it("describes every tool in RECOMMENDATION_TOOL_NAMES in the <tools> block", () => {
    const { tools } = proseBlocks(
      buildRecommendationSystemPrompt(allFeatures(), "CISO"),
    );

    for (const toolName of RECOMMENDATION_TOOL_NAMES) {
      expect(tools).toContain(`${toolName}:`);
    }
  });

  // buildChatGraph filters the registry by these names, and a name that matches
  // nothing is skipped in silence — the node then loses a tool its prompt still
  // tells it to use.
  it("names only tools the registry actually builds", () => {
    const registryToolNames = buildAgentTools(
      "user",
      "thread",
      allFeatures(),
    ).map((tool) => tool.name);

    for (const toolName of RECOMMENDATION_TOOL_NAMES) {
      expect(registryToolNames).toContain(toolName);
    }
  });

  it("names only report tools the registry actually builds", () => {
    const registryToolNames = buildAgentTools(
      "user",
      "thread",
      allFeatures(),
    ).map((tool) => tool.name);

    for (const toolName of REPORTS_VIEW_TOOL_NAMES) {
      expect(registryToolNames).toContain(toolName);
    }
  });
});

describe("recommendation prompt ranking hints", () => {
  it("starts a ranking from sorted vulnerability and asset queries", () => {
    const prompt = buildRecommendationSystemPrompt(
      allFeatures(),
      "hospital administration",
    );
    expect(prompt).toContain('{ sort: "-inKEV,severity,-epss" }');
    expect(prompt).toContain('{ sort: "-severity_Critical,-severity_High" }');
  });

  it("gives today's date", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-21T15:00:00Z"));
    try {
      expect(
        buildRecommendationSystemPrompt(
          allFeatures(),
          "hospital administration",
        ),
      ).toContain("Today is 2026-10-21 (UTC).");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("recommendation prompt — workflows flag", () => {
  const workflowsOff = allFeatures({ workflows: false });

  it("with workflows off, tells the advisor to use the notes or ask, instead of retrieving workflows", () => {
    const prompt = buildRecommendationSystemPrompt(workflowsOff, "CISO");
    expect(prompt).toContain("Clinical workflows are not recorded.");
    expect(prompt).toMatch(
      /dependencies\) are not recorded: use the persistent notes, or ask the/,
    );
    expect(prompt).not.toContain("Clinical workflows are retrievable here");
  });

  it("with workflows off, embeds only the procedures the advisor can call", () => {
    const prompt = buildRecommendationSystemPrompt(workflowsOff, "CISO");
    const allowed = platformQueryProcedures(workflowsOff);
    for (const procedure of PLATFORM_QUERY_PROCEDURES) {
      if (allowed.includes(procedure)) {
        expect(prompt).toContain(procedure);
      } else {
        expect(prompt).not.toContain(procedure);
      }
    }
  });

  it("with workflows off, names no workflow domain or link anywhere", () => {
    for (const fromReports of [false, true]) {
      const prompt = buildRecommendationSystemPrompt(
        workflowsOff,
        "CISO",
        fromReports,
      );
      expect(prompt).not.toMatch(/clinical workflows, inbox/);
      expect(prompt).not.toContain("_links.workflows");
      expect(prompt).not.toContain("[workflow]");
    }
  });
});
