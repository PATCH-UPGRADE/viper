import { describe, expect, it } from "vitest";
import { configSchema } from "../config";

const config = {
  instanceUrl: "https://hospital.ordr.example",
  tenantGuid: "TNT-TEST",
};

describe("configSchema", () => {
  it("accepts an https instance URL with a tenant", () => {
    expect(configSchema.safeParse(config).success).toBe(true);
  });

  it.each([
    ["a plain http instance URL", { instanceUrl: "http://hospital.example" }],
    ["a value that is not a URL", { instanceUrl: "not a url" }],
    ["a blank tenant", { tenantGuid: " " }],
  ])("rejects %s", (_name, override) => {
    expect(configSchema.safeParse({ ...config, ...override }).success).toBe(
      false,
    );
  });
});
