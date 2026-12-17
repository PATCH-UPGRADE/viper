// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { listChanged, type OrdrDevice, toCanonical } from "../devices";

const DEVICE: OrdrDevice = {
  MacAddress: "02:00:00:aa:bb:01",
  IpAddress: "192.0.2.10",
  Subnet: "192.0.2.0/24",
  MfgName: "Acme",
  LongMfgName: "Acme Medical, Inc.",
  ModelNameNo: "Analyzer 100",
  SwVersion: "1.2.3",
  SerialNo: "SN-0001",
  fqdn: "analyzer.hospital.example",
  dhcpHostname: "analyzer",
  deviceLocation: "Main Campus",
};

const sessionReturning = (...bodies: unknown[]) => {
  const request = vi.fn();
  for (const body of bodies) {
    request.mockResolvedValueOnce(new Response(JSON.stringify(body)));
  }
  return { request };
};

const collect = async (session: ReturnType<typeof sessionReturning>) => {
  const items: OrdrDevice[] = [];
  for await (const page of listChanged(session, null)) {
    items.push(...page.items);
  }
  return items;
};

describe("listChanged", () => {
  it("asks for the location, and follows the next link until there is none", async () => {
    const next = "/Rest/Devices?limit=1000&include=location&clientMacToken=abc";
    const second = { ...DEVICE, MacAddress: "02:00:00:AA:BB:02" };
    const session = sessionReturning(
      { MetaData: { Count: 1, next }, Devices: [DEVICE] },
      { MetaData: { Count: 1 }, Devices: [second] },
    );

    await expect(collect(session)).resolves.toEqual([DEVICE, second]);
    expect(session.request.mock.calls).toEqual([
      ["/Rest/Devices?limit=1000&include=location"],
      [next],
    ]);
  });

  it("stops at an empty page that still has a next link", async () => {
    const session = sessionReturning({
      MetaData: { Count: 0, next: "/Rest/Devices?clientMacToken=abc" },
      Devices: [],
    });

    await expect(collect(session)).resolves.toEqual([]);
    expect(session.request).toHaveBeenCalledTimes(1);
  });

  it("throws on a paging link that repeats", async () => {
    const page = {
      MetaData: { next: "/Rest/Devices?clientMacToken=abc" },
      Devices: [DEVICE],
    };

    await expect(collect(sessionReturning(page, page))).rejects.toThrow(
      /already returned/,
    );
  });

  it("throws on an error status", async () => {
    const request = vi.fn(async () => new Response("", { status: 401 }));

    await expect(collect({ request })).rejects.toThrow(/401/);
  });
});

describe("toCanonical", () => {
  it.each(["02-00-00-aa-bb-01", "0200.00aa.bb01", " 02:00:00:AA:bb:01 "])(
    "uses one form of the MAC address for %s",
    (MacAddress) => {
      expect(toCanonical({ ...DEVICE, MacAddress })).toMatchObject({
        externalId: "02:00:00:AA:BB:01",
        macAddress: "02:00:00:AA:BB:01",
      });
    },
  );

  it("maps a device to the asset fields", () => {
    expect(toCanonical(DEVICE)).toEqual({
      externalId: "02:00:00:AA:BB:01",
      macAddress: "02:00:00:AA:BB:01",
      ip: "192.0.2.10",
      networkSegment: "192.0.2.0/24",
      hostname: "analyzer.hospital.example",
      serialNumber: "SN-0001",
      location: { facility: "Main Campus" },
      manufacturerName: "Acme",
      modelName: "Analyzer 100",
      softwareVersion: "1.2.3",
    });
  });

  it("gives null for a field that is missing, blank, or a placeholder", () => {
    expect(
      toCanonical({
        MacAddress: "02:00:00:AA:BB:01",
        MfgName: "Unknown",
        ModelNameNo: "",
        SerialNo: "N/A",
        deviceLocation: "NA",
      }),
    ).toEqual({
      externalId: "02:00:00:AA:BB:01",
      macAddress: "02:00:00:AA:BB:01",
      ip: null,
      networkSegment: null,
      hostname: null,
      serialNumber: null,
      location: null,
      manufacturerName: null,
      modelName: null,
      softwareVersion: null,
    });
  });

  it("falls back to the DHCP hostname and the long manufacturer name", () => {
    expect(toCanonical({ ...DEVICE, fqdn: null, MfgName: null })).toMatchObject(
      {
        hostname: "analyzer",
        manufacturerName: "Acme Medical, Inc.",
      },
    );
  });
});
