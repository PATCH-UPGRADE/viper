import "server-only";
import type { Prisma } from "@/generated/prisma";
import type { TransactionClient } from "@/lib/db";
import { asRaw } from "@/lib/db-raw";
import type {
  EntityDefinition,
  FieldMap,
  FieldWithMark,
  ModelScalars,
} from "./types";

const fields = {
  ip: "tracked",
  hostname: "tracked",
  macAddress: "tracked",
  serialNumber: "tracked",
  location: "tracked",
  manufacturerId: "tracked",
  productId: "tracked",
  versionId: "tracked",
  versionStatus: "tracked",

  // Likely to change significantly, so not worth a history yet.
  networkSegment: "ignored",
  role: "ignored",
  status: "ignored",
  // A large hourly grid, so each change would store several copies of it.
  utilization: "ignored",

  // Set by the database.
  id: "ignored",
  createdAt: "ignored",
  updatedAt: "ignored",

  // Tracked through their foreign key.
  manufacturer: "ignored",
  product: "ignored",
  version: "ignored",

  // Rows of other models that point at the asset.
  issueAssets: "ignored",
  externalMappings: "ignored",
  assetTickets: "ignored",
  sourceRecordMappings: "ignored",
  nodes: "ignored",
  managedBy: "ignored",
} as const satisfies FieldMap<"Asset">;

// A version must belong to its product, and a product to its manufacturer.
const groups = {
  device: ["manufacturerId", "productId", "versionId", "versionStatus"],
} as const satisfies Record<
  string,
  readonly FieldWithMark<typeof fields, "tracked">[]
>;

export const assetEntity = {
  model: "Asset",
  fields,
  sets: {},
  groups,
  jsonFields: ["location", "utilization"],
  emptyIsNull: ["ip", "hostname", "macAddress", "serialNumber"],
  labels: {
    manufacturerId: async (tx, id) =>
      (
        await tx.manufacturer.findUnique({
          where: { id },
          select: { canonicalDisplayName: true },
        })
      )?.canonicalDisplayName,
    productId: async (tx, id) =>
      (
        await tx.product.findUnique({
          where: { id },
          select: { canonicalDisplayName: true },
        })
      )?.canonicalDisplayName,
    versionId: async (tx, id) =>
      (
        await tx.version.findUnique({
          where: { id },
          select: { canonicalDisplayName: true },
        })
      )?.canonicalDisplayName,
  },
  // Not FOR UPDATE: that also blocks inserting rows that point at the asset,
  // so two transactions that each add a mapping first would deadlock.
  lock: (tx, id) =>
    tx.$queryRaw`SELECT 1 FROM asset WHERE id = ${id} FOR NO KEY UPDATE`,
  // The lock that DELETE takes. Upgrading to it later would deadlock with a
  // transaction that adds a mapping and then locks the asset.
  lockForDelete: (tx, id) =>
    tx.$queryRaw`SELECT 1 FROM asset WHERE id = ${id} FOR UPDATE`,
  read: (tx, id) =>
    tx.asset.findUnique({ where: { id }, omit: { utilization: true } }),
  update: (tx, id, data) =>
    asRaw(tx).asset.update({
      where: { id },
      data: data as Prisma.AssetUncheckedUpdateInput,
      select: { id: true },
    }),
  updateMany: (client, where, data) =>
    asRaw(client as TransactionClient).asset.updateMany({
      where: where as Prisma.AssetWhereInput,
      data: data as Prisma.AssetUncheckedUpdateManyInput,
    }),
} as const satisfies EntityDefinition<"Asset">;

// For client code that lists these fields again, since it can't import this
// module: `import type` them, and a `satisfies` fails to compile until a
// field marked here is listed there too.

/** The asset fields that have a history. */
export type TrackedAssetColumn = FieldWithMark<typeof fields, "tracked">;
/** The foreign keys, which history stores as `{ id, label }`. */
export type AssetForeignKey = keyof typeof assetEntity.labels;
/** The fields where `""` is stored as null. */
export type AssetEmptyIsNullField = (typeof assetEntity.emptyIsNull)[number];

type AssetScalars = ModelScalars<"Asset">;
type DeviceField = (typeof groups)["device"][number];

/**
 * The fields of an asset that a source states. A missing key means it said
 * nothing about that field, and null says the field is empty. A source states
 * all four device fields or none of them.
 */
export type AssetInput = Partial<
  Pick<AssetScalars, "ip" | "hostname" | "macAddress" | "serialNumber">
> & { location?: Prisma.InputJsonValue | null } & Partial<
    Pick<AssetScalars, "networkSegment" | "role" | "status">
  > & { utilization?: Prisma.InputJsonValue | null } & (
    | Pick<AssetScalars, DeviceField>
    | { [K in DeviceField]?: undefined }
  );

/** The columns of a new asset. A JSON column is left out when it is null. */
export const assetColumns = (fields: AssetInput) => ({
  ...fields,
  location: fields.location ?? undefined,
  utilization: fields.utilization ?? undefined,
});
