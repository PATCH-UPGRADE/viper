import { addDays, addMinutes, startOfWeek } from "date-fns";
import { CREATE_TRANSACTION_TIMEOUT_MS } from "@/features/tracking/server/asset-tickets";
import prisma from "@/lib/db";
import { createWithObservation } from "@/lib/provenance/write";
import { SEED_USER_DEPARTMENT } from "./departments";

// [day (0 = Sunday), start, minutes, devices, summary, day the last device moves to]
const DEMO: [number, string, number, number, string, number?][] = [
  [1, "09:00", 90, 6, "Update infusion pump firmware"], // alone: full width
  [2, "10:00", 20, 1, "Replace ECG lead wires"], // short: title only
  [2, "11:00", 60, 2, "Replace infusion pump batteries", 4], // one device on Thursday
  [2, "13:00", 60, 3, "Patch bedside monitors"], // overlaps the next
  [2, "13:30", 60, 2, "Calibrate infusion pumps"],
  [4, "13:00", 60, 2, "Patch imaging workstations"], // a chain: first and last
  [4, "13:30", 60, 1, "Update PACS viewer"], // don't overlap, the middle
  [4, "14:15", 60, 1, "Firewall rule review"], // overlaps both
  [5, "23:30", 60, 3, "Overnight server patching"], // runs past midnight
  [6, "09:00", 20, 1, "Replace power supply"],
];

const timeOf = (day: number, start: string) => {
  const [hour, minute] = start.split(":").map(Number);
  const time = addDays(startOfWeek(new Date()), day);
  time.setHours(hour, minute, 0, 0);
  return time;
};

export async function seedCalendarWorkOrders(userId: string) {
  console.log("\n🌱 Seeding calendar work orders...");

  const assets = await prisma.asset.findMany({
    where: {
      managedBy: { some: { department: { name: SEED_USER_DEPARTMENT } } },
    },
    select: { id: true },
  });

  const origin = { source: "MANUAL", actorUserId: userId } as const;
  let next = 0;
  for (const [day, start, minutes, devices, summary, movedTo] of DEMO) {
    const scheduledAt = timeOf(day, start);
    const base = { summary, scheduledAt, category: "MAINTENANCE" } as const;
    const deviceIds = Array.from(
      { length: devices },
      () => assets[next++ % assets.length].id,
    );

    // The devices are created with the work order, so its CREATE states them
    // as its assets. Each device gets its own CREATE too.
    await prisma.$transaction(
      (tx) =>
        createWithObservation(
          tx,
          {
            entityType: "WORK_ORDER",
            fields: {
              ...base,
              scheduledEndTime: addMinutes(scheduledAt, minutes),
              assets: deviceIds,
            },
            origin,
          },
          async (raw) => {
            const owner = await raw.workOrderTicket.create({
              data: {
                ...base,
                creatorId: userId,
                scheduledEndTime: addMinutes(scheduledAt, minutes),
              },
              select: { id: true },
            });
            for (const [i, assetId] of deviceIds.entries()) {
              const moved = movedTo !== undefined && i === devices - 1;
              // A device takes its category, priority and time from its work
              // order. Only a moved device has a time of its own.
              const device = {
                summary,
                category: null,
                priority: null,
                scheduledAt: moved ? timeOf(movedTo, start) : null,
              };
              await createWithObservation(
                tx,
                { entityType: "WORK_ORDER", fields: device, origin },
                (raw) =>
                  raw.workOrderTicket.create({
                    data: {
                      ...device,
                      creatorId: userId,
                      parentId: owner.id,
                      ticket: { create: { assetId, parentTicketId: owner.id } },
                    },
                    select: { id: true },
                  }),
              );
            }
            return owner;
          },
        ),
      { timeout: CREATE_TRANSACTION_TIMEOUT_MS },
    );
  }

  console.log(`✅ Seeded ${DEMO.length} calendar work orders`);
}
