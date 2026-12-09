import "server-only";
import type { Prisma } from "@/generated/prisma";
import prisma, { TransactionClient } from "@/lib/db";
import { notRejected } from "../types";

export const SOURCE_RECORD_RESUME = "inbox/source-record.resume" as const;

// checks whether we own any device in deviceGroupMatching row, product, manufacturer if no product, ignoring version,
const groupInInventory: Prisma.DeviceGroupMatchingWhereInput = {
  OR: [
    { productId: null, manufacturer: { assets: { some: {} } } },
    { product: { assets: { some: {} } } },
  ],
};

// check whether an advisory affects any device we own
export const sourceRecordInInventory: Prisma.SourceRecordWhereInput = {
  OR: [
    { assets: { some: notRejected } },
    {
      deviceGroupMatchings: {
        some: { AND: [notRejected, { deviceGroupMatching: groupInInventory }] },
      },
    },
    {
      vulnerabilities: {
        some: {
          AND: [
            notRejected,
            {
              vulnerability: {
                issues: {
                  some: {
                    OR: [
                      { assetId: { not: null } },
                      { deviceGroupMatching: groupInInventory },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    },
  ],
};

// check whether a notificaiton affects any device we own
export const notificationInInventory: Prisma.NotificationWhereInput = {
  sourceLinks: { some: { sourceRecord: sourceRecordInInventory } },
};

// decides whether a user sees a notification in the inbox
export const visibleToUser = (
  userId: string,
): Prisma.NotificationWhereInput => ({
  OR: [notificationInInventory, { reads: { some: { userId } } }],
});

// check one advisory against our devices. If nothign matches, stamps notificationSkippedAt
export async function markInventoryMatch(
  sourceRecordId: string,
  client: Pick<TransactionClient, "sourceRecord"> = prisma,
): Promise<boolean> {
  const matches = await prisma.sourceRecord.count({
    where: { id: sourceRecordId, AND: [sourceRecordInInventory] },
  });
  const inInventory = matches > 0;
  await client.sourceRecord.update({
    where: { id: sourceRecordId },
    data: { notificationSkippedAt: inInventory ? null : new Date() },
  });
  return inInventory;
}
