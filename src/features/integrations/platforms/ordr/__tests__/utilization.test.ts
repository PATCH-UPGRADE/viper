// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { utilization } from "../utilization";

const request = vi.fn();
const session = { request };
const range = {
  start: new Date("2026-12-01T00:00:00Z"),
  end: new Date("2026-12-08T00:00:00Z"),
};
const MAC = "02:00:00:00:00:AA";

const record = (MacAddress: string, UtilPercent: number) => ({
  MacAddress,
  MfgName: "Example",
  DeviceType: "Ultrasound",
  ModelNameNo: "X1",
  UtilPercent,
});
const answer = (records: unknown[], next?: string) =>
  Response.json({
    MetaData: { Count: records.length, next },
    DeviceUtilRecords: records,
  });
const requestedParams = (call = 0) =>
  new URL(request.mock.calls[call][0], "https://ordr.example").searchParams;

beforeEach(() => {
  request.mockReset();
});

describe("ORDR utilization of one asset", () => {
  it("sends the MAC address in uppercase and the range in milliseconds", async () => {
    request.mockResolvedValue(answer([record(MAC, 12)]));

    const percent = await utilization.forAsset(
      session,
      { externalId: null, macAddress: "02-00-00-00-00-aa" },
      range,
    );

    expect(percent).toBe(12);
    expect(Object.fromEntries(requestedParams())).toEqual({
      mac: MAC,
      startTime: "1796083200000",
      endTime: "1796688000000",
    });
  });

  it("prefers the MAC address that ORDR synced", async () => {
    request.mockResolvedValue(answer([record(MAC, 12)]));

    await utilization.forAsset(
      session,
      { externalId: MAC, macAddress: "02:00:00:00:00:BB" },
      range,
    );

    expect(requestedParams().get("mac")).toBe(MAC);
  });

  it("refuses an asset with no MAC address, without a request", async () => {
    await expect(
      utilization.forAsset(
        session,
        { externalId: null, macAddress: null },
        range,
      ),
    ).rejects.toThrow(/no MAC address/);
    expect(request).not.toHaveBeenCalled();
  });

  it("does not forward the text that ORDR sends with an error", async () => {
    request.mockResolvedValue(
      Response.json({ error: `unknown MAC ${MAC}` }, { status: 400 }),
    );

    await expect(
      utilization.forAsset(
        session,
        { externalId: MAC, macAddress: null },
        range,
      ),
    ).rejects.toThrow(
      "ORDR does not know a device with the MAC address of this asset",
    );
  });

  it("gives the status of an error that is not JSON", async () => {
    request.mockResolvedValue(new Response("<html>", { status: 502 }));

    await expect(
      utilization.forAsset(
        session,
        { externalId: MAC, macAddress: null },
        range,
      ),
    ).rejects.toThrow("ORDR refused the utilization request with status 502");
  });
});

describe("ORDR utilization of a device type", () => {
  it("asks for each name and follows the paging link", async () => {
    request.mockImplementation(async (path: string) => {
      if (path === "/Rest/next") return answer([record(MAC, 4)]);
      return path.includes("CT+Scanner")
        ? answer([record("02:00:00:00:00:bb", 8)], "/Rest/next")
        : answer([]);
    });

    const readings = await utilization.forDeviceType(
      session,
      ["Computed Tomography (CT)", "CT Scanner"],
      range,
    );

    expect(readings).toEqual([
      { externalId: "02:00:00:00:00:BB", utilizationPercent: 8 },
      { externalId: MAC, utilizationPercent: 4 },
    ]);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("stops on a paging link that repeats", async () => {
    request.mockImplementation(async () =>
      answer([record(MAC, 4)], "/Rest/next"),
    );

    await expect(
      utilization.forDeviceType(session, ["Ultrasound"], range),
    ).rejects.toThrow(/already returned/);
  });

  it("stops after 50 pages", async () => {
    request.mockImplementation(async (path: string) =>
      answer([record(MAC, 4)], `${path}x`),
    );

    await expect(
      utilization.forDeviceType(session, ["Ultrasound"], range),
    ).rejects.toThrow(/more pages/);
    expect(request).toHaveBeenCalledTimes(50);
  });
});
