import "server-only";
import { z } from "zod";
import {
  deviceTypeUtilizationResponseSchema,
  getDeviceTypeUtilization,
  MAX_LISTED_DEVICES,
  UTILIZATION_RANGE_DESCRIPTION,
  utilizationInputSchema,
} from "@/features/integrations/core/utilization";
import prisma from "@/lib/db";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";
import { requireExistence } from "@/trpc/middleware";

const deviceTypeCountsSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      slug: z.string(),
      displayName: z.string(),
      assetCount: z.number().int(),
    }),
  ),
  untypedAssetCount: z.number().int(),
});

/**
 * The number of assets of each device type, whatever their status, so the
 * count agrees with the assets a workflow node of that type resolves to.
 * untypedAssetCount is the assets whose product has no device type: while it
 * is above 0, a type's count is only a lower bound.
 */
export async function countAssetsByDeviceType(): Promise<
  z.infer<typeof deviceTypeCountsSchema>
> {
  const [deviceTypes, products, assetsWithoutProduct] = await Promise.all([
    prisma.deviceType.findMany({
      select: { id: true, slug: true, displayName: true },
      orderBy: { displayName: "asc" },
    }),
    prisma.product.findMany({
      select: {
        deviceTypeId: true,
        _count: { select: { assets: true } },
      },
    }),
    prisma.asset.count({ where: { productId: null } }),
  ]);

  const countByTypeId = new Map<string, number>();
  let untypedAssetCount = assetsWithoutProduct;
  for (const product of products) {
    const count = product._count.assets;
    const deviceTypeId = product.deviceTypeId;
    if (deviceTypeId) {
      countByTypeId.set(
        deviceTypeId,
        (countByTypeId.get(deviceTypeId) ?? 0) + count,
      );
    } else {
      untypedAssetCount += count;
    }
  }

  return {
    items: deviceTypes.map(({ id, slug, displayName }) => ({
      id,
      slug,
      displayName,
      assetCount: countByTypeId.get(id) ?? 0,
    })),
    untypedAssetCount,
  };
}

export async function getDeviceGuides({
  deviceTypeIds,
  productIds,
}: {
  deviceTypeIds: string[];
  productIds: string[];
}) {
  const topic = "TYPICAL_USAGE";
  const [deviceTypes, productGuides] = await Promise.all([
    prisma.deviceType.findMany({
      where: { id: { in: deviceTypeIds } },
      select: {
        id: true,
        displayName: true,
        guides: { where: { topic }, select: { body: true } },
      },
    }),
    productIds.length === 0
      ? []
      : prisma.deviceGuide.findMany({
          where: { topic, productId: { in: productIds } },
          select: { productId: true, body: true },
        }),
  ]);
  return {
    deviceTypes: deviceTypes.map((deviceType) => ({
      id: deviceType.id,
      displayName: deviceType.displayName,
      generalText: deviceType.guides.at(0)?.body ?? null,
    })),
    productGuides,
  };
}
export type DeviceGuides = Awaited<ReturnType<typeof getDeviceGuides>>;

export const deviceTypesRouter = createTRPCRouter({
  getMany: protectedProcedure
    .meta({
      openapi: {
        method: "GET",
        path: "/deviceTypes",
        tags: ["DeviceTypes"],
        summary: "List Device Types",
        description:
          "List every device type with the number of assets of that type, whatever their status. untypedAssetCount is the number of assets whose product has no device type.",
      },
    })
    .input(z.object({}))
    .output(deviceTypeCountsSchema)
    .query(() => countAssetsByDeviceType()),

  getUtilization: protectedProcedure
    .meta({
      openapi: {
        method: "GET",
        path: "/deviceTypes/{id}/utilization",
        tags: ["DeviceTypes"],
        summary: "Get Device Type Utilization",
        description: `Ask each connected integration that reports utilization how much the devices of one type were in use. ${UTILIZATION_RANGE_DESCRIPTION} The integration decides which devices have the type. devices lists the ${MAX_LISTED_DEVICES} most used, and the average covers all of them.`,
      },
    })
    .input(utilizationInputSchema)
    .output(deviceTypeUtilizationResponseSchema)
    .query(async ({ input }) => {
      const deviceType = await prisma.deviceType.findUnique({
        where: { id: input.id },
        select: { displayName: true, nameMappings: true },
      });
      return getDeviceTypeUtilization(
        requireExistence(deviceType, "Device type"),
        input,
      );
    }),

  getGuides: protectedProcedure
    .input(
      z.object({
        deviceTypeIds: z.array(z.string()),
        productIds: z.array(z.string()),
      }),
    )
    .query(({ input }) => getDeviceGuides(input)),
});
