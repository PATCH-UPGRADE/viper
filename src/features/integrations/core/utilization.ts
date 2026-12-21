import "server-only";
import * as Sentry from "@sentry/nextjs";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { deviceTypeLabelSelect, getAssetTitle } from "@/features/assets/utils";
import prisma from "@/lib/db";
import { loadIntegrationContext } from "./context";
import { displayNameFor, enabledModules } from "./registry";
import { openSession } from "./session";
import type { Session, UtilizationModule, UtilizationRange } from "./types";

const HOUR_MS = 3_600_000;
const UNIT_MS = { h: HOUR_MS, d: 24 * HOUR_MS, w: 7 * 24 * HOUR_MS };
const DEFAULT_RANGE_MS = 30 * UNIT_MS.d;
const RELATIVE_TIME = /^-(\d{1,4})([hdw])$/;
/** Keeps one answer small enough for a model's context. */
export const MAX_LISTED_DEVICES = 100;
// Prisma accepts 32,767 bind variables in one query.
const IDS_PER_QUERY = 10_000;

const ISO_DATETIME = z.iso.datetime({ offset: true });

const TIME_FORMATS =
  '"now", a time before now such as "-12h", "-7d" or "-2w", or an ISO 8601 datetime with an offset such as "2026-10-20T00:00:00Z"';

function parseTime(value: string, now: Date): Date | null {
  const text = value.trim();
  if (text.toLowerCase() === "now") return now;
  const relative = RELATIVE_TIME.exec(text);
  if (relative) {
    const [, amount, unit] = relative;
    const ms = Number(amount) * UNIT_MS[unit as keyof typeof UNIT_MS];
    return new Date(now.getTime() - ms);
  }
  return ISO_DATETIME.safeParse(text).success ? new Date(text) : null;
}

const timeSchema = z
  .string()
  .refine((value) => parseTime(value, new Date()) !== null, {
    message: `Use ${TIME_FORMATS}`,
  });

export const UTILIZATION_RANGE_DESCRIPTION = `startTime and endTime each take ${TIME_FORMATS}. Without a time range, the answer covers the past 30 days. If only endTime is given, the range starts 30 days before it.`;

export const utilizationInputSchema = z.object({
  id: z.string(),
  startTime: timeSchema.optional(),
  endTime: timeSchema.optional(),
});
type RangeInput = Omit<z.infer<typeof utilizationInputSchema>, "id">;

export function resolveUtilizationRange(
  { startTime, endTime }: RangeInput,
  now = new Date(),
): UtilizationRange {
  const requestedEnd = (endTime && parseTime(endTime, now)) || now;
  const end = requestedEnd > now ? now : requestedEnd;
  const start =
    (startTime && parseTime(startTime, now)) ||
    new Date(end.getTime() - DEFAULT_RANGE_MS);
  if (start >= end) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "startTime must be before endTime, and in the past",
    });
  }
  return { start, end };
}

const rangeSchema = z.object({ startTime: z.string(), endTime: z.string() });
const sourceSchema = z.object({
  integration: z.string(),
  platform: z.string(),
  /** How to read this platform's numbers. */
  guidance: z.string(),
  /** Why this source has no answer, or null. */
  error: z.string().nullable(),
});

export const assetUtilizationResponseSchema = z.object({
  range: rangeSchema,
  sources: z.array(
    sourceSchema.extend({ utilizationPercent: z.number().nullable() }),
  ),
});

const deviceTypeAnswerSchema = z.object({
  averageUtilizationPercent: z.number().nullable(),
  deviceCount: z.number().int(),
  /** Devices that the platform reports and VIPER has no asset for. */
  devicesNotInViper: z.number().int(),
  /** The most used devices first, at most MAX_LISTED_DEVICES. */
  devices: z.array(
    z.object({
      assetId: z.string(),
      name: z.string(),
      utilizationPercent: z.number(),
    }),
  ),
});
type DeviceTypeAnswer = z.infer<typeof deviceTypeAnswerSchema>;

export const deviceTypeUtilizationResponseSchema = z.object({
  range: rangeSchema,
  sources: z.array(sourceSchema.extend(deviceTypeAnswerSchema.shape)),
});

interface SourceCall {
  integrationId: string;
  utilization: UtilizationModule;
  session: Session;
  range: UtilizationRange;
}

/** What a platform threw. Only this message goes to the user and the model. */
class PlatformError extends Error {}

const askPlatform = async <T>(call: () => Promise<T>): Promise<T> => {
  try {
    return await call();
  } catch (error) {
    throw new PlatformError(
      error instanceof Error ? error.message : String(error),
    );
  }
};

const VIPER_ERROR = "VIPER could not ask this integration";

// One slow source must not hold the answers of the others.
const SOURCE_DEADLINE_MS = 30_000;

const withDeadline = <T>(work: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new PlatformError("The integration did not answer in time")),
      SOURCE_DEADLINE_MS,
    );
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
};

/**
 * Asks each enabled integration whose platform reports utilization. One that
 * fails gives an error next to the others' answers.
 */
async function askSources<T>(
  input: RangeInput,
  ask: (call: SourceCall) => Promise<T>,
  noAnswer: T,
) {
  const range = resolveUtilizationRange(input);
  const reporting = new Map(
    enabledModules().flatMap(({ definition, utilization }) =>
      utilization ? [[definition.platform, utilization] as const] : [],
    ),
  );
  const integrations = await prisma.integration.findMany({
    where: { enabled: true, platform: { in: [...reporting.keys()] } },
    select: { id: true, name: true, platform: true },
    orderBy: { name: "asc" },
  });

  const sources = await Promise.all(
    integrations.flatMap(({ id: integrationId, name, platform }) => {
      const utilization = reporting.get(platform);
      if (!utilization) return [];
      const source = {
        integration: name,
        platform: displayNameFor(platform),
        guidance: utilization.guidance,
      };
      const answer = async () => {
        try {
          const { module, config, creds } =
            await loadIntegrationContext(integrationId);
          const session = openSession(module, { integrationId, config, creds });
          const answered = await withDeadline(
            ask({ integrationId, utilization, session, range }),
          );
          return { ...source, error: null, ...answered };
        } catch (error) {
          if (error instanceof PlatformError) {
            return { ...source, error: error.message, ...noAnswer };
          }
          // The message of any other error can hold internal details.
          Sentry.captureException(error, { tags: { platform } });
          return { ...source, error: VIPER_ERROR, ...noAnswer };
        }
      };
      return [answer()];
    }),
  );
  return {
    range: {
      startTime: range.start.toISOString(),
      endTime: range.end.toISOString(),
    },
    sources,
  };
}

export async function getAssetUtilization(
  asset: { id: string; macAddress: string | null },
  input: RangeInput,
): Promise<z.infer<typeof assetUtilizationResponseSchema>> {
  return askSources<{ utilizationPercent: number | null }>(
    input,
    async ({ integrationId, utilization, session, range }) => {
      const mapping = await prisma.externalAssetMapping.findFirst({
        where: { integrationId, itemId: asset.id },
        select: { externalId: true },
      });
      const device = {
        externalId: mapping?.externalId ?? null,
        macAddress: asset.macAddress,
      };
      return {
        utilizationPercent: await askPlatform(() =>
          utilization.forAsset(session, device, range),
        ),
      };
    },
    { utilizationPercent: null },
  );
}

const NO_DEVICES: DeviceTypeAnswer = {
  averageUtilizationPercent: null,
  deviceCount: 0,
  devicesNotInViper: 0,
  devices: [],
};

export async function getDeviceTypeUtilization(
  deviceType: { displayName: string; nameMappings: string[] },
  input: RangeInput,
): Promise<z.infer<typeof deviceTypeUtilizationResponseSchema>> {
  return askSources<DeviceTypeAnswer>(
    input,
    async ({ integrationId, utilization, session, range }) => {
      const answered = await askPlatform(() =>
        utilization.forDeviceType(
          session,
          [deviceType.displayName, ...deviceType.nameMappings],
          range,
        ),
      );
      // A device that the platform returns twice counts once.
      const readings = [
        ...new Map(
          answered.map((reading) => [reading.externalId, reading]),
        ).values(),
      ];
      if (readings.length === 0) return NO_DEVICES;

      const externalIds = readings.map(({ externalId }) => externalId);
      const assetIdOf = new Map<string, string>();
      for (let start = 0; start < externalIds.length; start += IDS_PER_QUERY) {
        const mappings = await prisma.externalAssetMapping.findMany({
          where: {
            integrationId,
            externalId: { in: externalIds.slice(start, start + IDS_PER_QUERY) },
          },
          select: { externalId: true, itemId: true },
        });
        for (const { externalId, itemId } of mappings) {
          assetIdOf.set(externalId, itemId);
        }
      }
      const inViper = readings
        .flatMap(({ externalId, utilizationPercent }) => {
          const assetId = assetIdOf.get(externalId);
          return assetId ? [{ assetId, utilizationPercent }] : [];
        })
        .sort((a, b) => b.utilizationPercent - a.utilizationPercent);
      const listed = inViper.slice(0, MAX_LISTED_DEVICES);
      const assets = await prisma.asset.findMany({
        where: { id: { in: listed.map(({ assetId }) => assetId) } },
        select: {
          id: true,
          hostname: true,
          product: { select: deviceTypeLabelSelect },
        },
      });
      const nameOf = new Map(
        assets.map((asset) => [
          asset.id,
          asset.hostname ?? getAssetTitle(asset),
        ]),
      );
      const total = readings.reduce((sum, r) => sum + r.utilizationPercent, 0);
      return {
        averageUtilizationPercent:
          Math.round((total / readings.length) * 10) / 10,
        deviceCount: readings.length,
        devicesNotInViper: readings.length - inViper.length,
        devices: listed.map(({ assetId, utilizationPercent }) => ({
          assetId,
          name: nameOf.get(assetId) ?? assetId,
          utilizationPercent,
        })),
      };
    },
    NO_DEVICES,
  );
}
