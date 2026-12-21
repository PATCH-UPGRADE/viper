// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOrdrSession } from "../session";

const fetchMock = vi.fn();

const session = () =>
  createOrdrSession({
    integrationId: "int-ordr",
    config: {
      instanceUrl: "https://hospital.ordr.example",
      tenantGuid: "TNT-TEST",
    },
    creds: { username: "viper", password: "secret" },
  });

beforeEach(() => {
  fetchMock.mockReset().mockImplementation(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createOrdrSession", () => {
  it("resolves a path against the instance, with the tenant and basic auth", async () => {
    await session().request("/Rest/Devices?limit=1");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url.toString()).toBe(
      "https://hospital.ordr.example/Rest/Devices?limit=1&tenantGuid=TNT-TEST",
    );
    expect(init.headers.Authorization).toBe(
      `Basic ${Buffer.from("viper:secret").toString("base64")}`,
    );
  });

  it("does not repeat a tenant that the paging link already has", async () => {
    await session().request("/Rest/Devices?tenantGuid=TNT-TEST");

    const [url] = fetchMock.mock.calls[0];
    expect(url.searchParams.getAll("tenantGuid")).toEqual(["TNT-TEST"]);
  });

  it("refuses to send the credentials to another origin", async () => {
    await expect(
      session().request("https://attacker.example/Rest/Devices"),
    ).rejects.toThrow(/Refusing/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not follow a redirect, even if the caller asks for it", async () => {
    await session().request("/Rest/Devices", { redirect: "follow" });

    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "error" });
  });

  it("refuses a request that is not a GET", async () => {
    await expect(
      session().request("/Rest/UpdateAssetInfo", { method: "PUT" }),
    ).rejects.toThrow(/Refusing/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
