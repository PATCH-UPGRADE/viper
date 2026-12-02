// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { allFeatures } from "@/test/features";
import { buildAgentTools } from "../registry";

const REPORT_TOOLS = [
  "search_report",
  "read_report",
  "edit_report",
  "write_report",
];

const toolNames = (reports: boolean) =>
  buildAgentTools("user", "thread", allFeatures({ reports })).map(
    (tool) => tool.name,
  );

describe("buildAgentTools — reports flag", () => {
  it("binds the four report tools when reports is on", () => {
    expect(toolNames(true)).toEqual(expect.arrayContaining(REPORT_TOOLS));
  });

  it("binds none of them when reports is off", () => {
    const names = toolNames(false);
    for (const name of REPORT_TOOLS) {
      expect(names).not.toContain(name);
    }
  });

  // Only the report tools depend on the flag; everything else is bound either way.
  it("binds the same other tools either way", () => {
    const withReports = toolNames(true).filter(
      (name) => !REPORT_TOOLS.includes(name),
    );
    expect(toolNames(false)).toEqual(withReports);
  });
});
