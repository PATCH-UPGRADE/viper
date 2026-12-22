import { z } from "zod";
import { canonicalMac } from "../../core/sync/mac-address";
import type {
  Session,
  UtilizationModule,
  UtilizationRange,
  UtilizationReading,
} from "../../core/types";

const responseSchema = z.object({
  MetaData: z.object({ next: z.string().nullish() }).nullish(),
  DeviceUtilRecords: z.array(
    z.object({ MacAddress: z.string().min(1), UtilPercent: z.number() }),
  ),
});
// Bounds the load of one answer on ORDR and on VIPER.
const MAX_PAGES = 50;

async function readUtilization(
  session: Session,
  filter: { mac: string } | { deviceType: string },
  { start, end }: UtilizationRange,
): Promise<UtilizationReading[]> {
  const query = new URLSearchParams({
    ...filter,
    // Milliseconds. ORDR answers 0 percent, not an error, for seconds.
    startTime: String(start.getTime()),
    endTime: String(end.getTime()),
  });
  const readings: UtilizationReading[] = [];
  const requested = new Set<string>();
  let path: string | null = `/Rest/DeviceUtil?${query}`;
  while (path) {
    if (requested.has(path)) {
      throw new Error("ORDR returned a paging link that it already returned");
    }
    if (requested.size === MAX_PAGES) {
      throw new Error("ORDR has more pages than VIPER reads for one answer");
    }
    requested.add(path);

    const res = await session.request(path);
    if (!res.ok) {
      // The body is not forwarded: its text can name a device.
      throw new Error(
        res.status === 400 && "mac" in filter
          ? "ORDR does not know a device with the MAC address of this asset"
          : `ORDR refused the utilization request with status ${res.status}`,
      );
    }
    const { MetaData, DeviceUtilRecords } = responseSchema.parse(
      await res.json(),
    );
    for (const { MacAddress, UtilPercent } of DeviceUtilRecords) {
      readings.push({
        externalId: canonicalMac(MacAddress),
        utilizationPercent: UtilPercent,
      });
    }
    path = DeviceUtilRecords.length > 0 ? (MetaData?.next ?? null) : null;
  }
  return readings;
}

export const utilization: UtilizationModule = {
  guidance:
    "One average percentage per device for the whole range. To find when a device is least used, ask again with short ranges, for example each 6-hour block of a few past days, and compare the answers. 0 can mean that the device was idle, or that ORDR has no usage data for it.",

  async forAsset(session, { externalId, macAddress }, range) {
    const mac = externalId ?? macAddress;
    if (!mac) {
      throw new Error(
        "This asset has no MAC address, and ORDR finds a device by its MAC address",
      );
    }
    // ORDR answers "unknown MAC" for a lowercase address.
    const [reading] = await readUtilization(
      session,
      { mac: canonicalMac(mac) },
      range,
    );
    if (!reading) throw new Error("ORDR has no utilization for this asset");
    return reading.utilizationPercent;
  },

  async forDeviceType(session, names, range) {
    // ORDR ignores case, and returns no devices for a type it does not have.
    const perName = await Promise.all(
      names.map((deviceType) =>
        readUtilization(session, { deviceType }, range),
      ),
    );
    return perName.flat();
  },
};
