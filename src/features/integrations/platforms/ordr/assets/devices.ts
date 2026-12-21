import { z } from "zod";
import { canonicalMac } from "../../../core/sync/mac-address";
import { knownText, normalizeSerial } from "../../../core/sync/serials";
import type { Cursor, Page, Session } from "../../../core/types";

// used by index.ts and sync.ts, in a separate file to avoid a loop

const PAGE_SIZE = 1000;

// Only the fields we consume are declared; unknown fields are stripped.
const ordrDeviceSchema = z.object({
  MacAddress: z.string().min(1),
  IpAddress: z.string().nullish(),
  Subnet: z.string().nullish(),
  MfgName: z.string().nullish(),
  LongMfgName: z.string().nullish(),
  ModelNameNo: z.string().nullish(),
  SwVersion: z.string().nullish(),
  SerialNo: z.string().nullish(),
  fqdn: z.string().nullish(),
  dhcpHostname: z.string().nullish(),
  deviceLocation: z.string().nullish(),
});

export type OrdrDevice = z.infer<typeof ordrDeviceSchema>;

const devicesResponseSchema = z.object({
  MetaData: z.object({ next: z.string().nullish() }).nullish(),
  Devices: z.array(ordrDeviceSchema),
});

export interface OrdrAssetItem {
  externalId: string;
  macAddress: string;
  ip: string | null;
  networkSegment: string | null;
  hostname: string | null;
  serialNumber: string | null;
  location: { facility: string } | null;
  manufacturerName: string | null;
  modelName: string | null;
  softwareVersion: string | null;
}

/**
 * ORDR has no "changed since" filter, so every sync reads the full inventory.
 * A failed page throws, so a partial inventory never looks complete.
 */
export async function* listChanged(
  session: Session,
  _cursor: Cursor | null,
): AsyncIterable<Page<OrdrDevice>> {
  const requested = new Set<string>();
  let path: string | null = `/Rest/Devices?limit=${PAGE_SIZE}&include=location`;
  while (path) {
    if (requested.has(path)) {
      throw new Error("ORDR returned a paging link that it already returned");
    }
    requested.add(path);

    const res = await session.request(path);
    if (!res.ok) {
      throw new Error(`ORDR /Rest/Devices returned ${res.status}`);
    }
    // TODO: one invalid device fails the whole sync. Consider a skip of that
    // device and a sync `warning`.
    const { MetaData, Devices } = devicesResponseSchema.parse(await res.json());
    yield { items: Devices, cursor: null };
    path = Devices.length > 0 ? (MetaData?.next ?? null) : null;
  }
}

export function toCanonical(raw: OrdrDevice): OrdrAssetItem {
  const macAddress = canonicalMac(raw.MacAddress);
  const facility = knownText(raw.deviceLocation);
  return {
    externalId: macAddress,
    macAddress,
    ip: knownText(raw.IpAddress),
    networkSegment: knownText(raw.Subnet),
    // Not `deviceName`: ORDR fills it with the MAC address when it has no name.
    hostname: knownText(raw.fqdn) ?? knownText(raw.dhcpHostname),
    serialNumber: normalizeSerial(raw.SerialNo),
    location: facility ? { facility } : null,
    manufacturerName: knownText(raw.MfgName) ?? knownText(raw.LongMfgName),
    modelName: knownText(raw.ModelNameNo),
    softwareVersion: knownText(raw.SwVersion),
  };
}
