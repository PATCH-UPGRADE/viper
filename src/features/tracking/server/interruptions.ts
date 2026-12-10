import "server-only";
import { TRPCError } from "@trpc/server";
import { assetNameSelect, getAssetDisplayName } from "@/features/assets/utils";
import {
  type Prisma,
  RescheduleStatus,
  type TicketCategory,
  TicketStatus,
} from "@/generated/prisma";
import prisma from "@/lib/db";
import { readHistory } from "@/lib/provenance/read";
import { plural } from "@/lib/utils";
import {
  type Availability,
  byScheduledAtNullsLast,
  DEFAULT_TICKET_CATEGORY,
  effectiveTicketField,
  ticketDetailInclude,
} from "../types";

// What a clinician sees is decided here, from the signed-in user alone: their
// department → the assets it manages → those assets' device tickets. Drafts and
// DONE tickets are never shown.
const open = {
  isDraft: false,
  status: { not: TicketStatus.DONE },
} satisfies Prisma.WorkOrderTicketWhereInput;

const categoryOf = (
  ticket: { category: TicketCategory | null },
  owner: { category: TicketCategory | null },
) =>
  effectiveTicketField(
    { category: ticket.category, parentValues: owner },
    "category",
  ).value ?? DEFAULT_TICKET_CATEGORY;

const departmentOf = async (userId: string) =>
  (
    await prisma.user.findUnique({
      where: { id: userId },
      select: { departmentId: true },
    })
  )?.departmentId;

const managedBy = (departmentId: string) =>
  ({ managedBy: { some: { departmentId } } }) satisfies Prisma.AssetWhereInput;

// A device ticket this department manages, on an open work order.
const scopedDevice = (departmentId: string) =>
  ({
    asset: managedBy(departmentId),
    ticket: open,
  }) satisfies Prisma.AssetTicketWhereInput;

const inScope = (departmentId: string): Prisma.AssetTicketWhereInput => ({
  ...scopedDevice(departmentId),
  parentTicket: open,
});

// assetNameSelect already reaches the device type for the name; this adds its icon.
const assetSelect = {
  ...assetNameSelect,
  location: true,
  product: {
    select: { deviceType: { select: { displayName: true, icon: true } } },
  },
} as const;

type SelectedAsset = Prisma.AssetGetPayload<{ select: typeof assetSelect }>;

const iconOf = (asset: SelectedAsset) =>
  asset.product?.deviceType?.icon ?? null;

// "Medical-Surgical Unit · Bed 18"
const placeOf = (location: unknown) => {
  const { building, room } = (location ?? {}) as Record<string, string>;
  return [building, room].filter(Boolean).join(" · ") || null;
};

// The icon for a group of devices: their shared icon, or none if they differ.
const sharedIcon = (icons: (string | null)[]) =>
  icons.every((icon) => icon === icons[0]) ? (icons[0] ?? null) : null;

const AVAILABILITIES: Availability[] = ["AVAILABLE", "PARTIAL", "UNAVAILABLE"];

// TODO: how availability is determined is undecided. Until then this picks a
// value from the work order's id, so it is stable but not real.
const availabilityOf = (workOrder: { id: string }): Availability =>
  AVAILABILITIES[workOrder.id.charCodeAt(workOrder.id.length - 1) % 3];

// Minutes between a work order's start and end, and its availability.
const timing = (w: {
  id: string;
  scheduledAt: Date | null;
  scheduledEndTime: Date | null;
}) => ({
  durationEstimate:
    w.scheduledAt && w.scheduledEndTime
      ? Math.round(
          (w.scheduledEndTime.getTime() - w.scheduledAt.getTime()) / 60_000,
        )
      : null,
  availability: availabilityOf(w),
});

// Is a reschedule request waiting for a decision on this ticket?
const pendingReschedule = {
  where: { status: RescheduleStatus.PENDING },
  select: { id: true },
  take: 1,
} as const;

const anyPending = (...tickets: { rescheduleRequests: unknown[] }[]) =>
  tickets.some((ticket) => ticket.rescheduleRequests.length > 0);

// The list is one row per device ticket. Duration, availability and "unread"
// belong to the owner ticket: a reader opens that, not every device ticket.
const itemSelect = (userId: string) =>
  ({
    parentTicketId: true,
    parentTicket: {
      select: {
        id: true,
        summary: true,
        category: true,
        scheduledAt: true,
        scheduledEndTime: true,
        seenBy: { where: { userId }, select: { userId: true } },
        rescheduleRequests: pendingReschedule,
      },
    },
    asset: { select: assetSelect },
    ticket: {
      select: {
        id: true,
        summary: true,
        status: true,
        category: true,
        scheduledAt: true,
        rescheduleRequests: pendingReschedule,
      },
    },
  }) satisfies Prisma.AssetTicketSelect;

type ItemRow = Prisma.AssetTicketGetPayload<{
  select: ReturnType<typeof itemSelect>;
}>;

const toItem = ({ parentTicketId, parentTicket, asset, ticket }: ItemRow) => ({
  id: ticket.id,
  summary: ticket.summary,
  status: ticket.status,
  category: categoryOf(ticket, parentTicket),
  // A device ticket with no time of its own is on its owner's schedule.
  scheduledAt: ticket.scheduledAt ?? parentTicket.scheduledAt,
  unread: parentTicket.seenBy.length === 0,
  reschedulePending: anyPending(ticket, parentTicket),
  workOrderId: parentTicketId,
  workOrderSummary: parentTicket.summary,
  ...timing(parentTicket),
  assetName: getAssetDisplayName(asset),
  place: placeOf(asset.location),
});

// A work order that owns device tickets ("owner ticket") is on the calendar at
// its own time, as "N devices". A device ticket only gets its own event when
// its time differs from its owner's, and never shows an unread dot.
export const getInterruptionCalendar = async (
  userId: string,
  range: { from: Date; to: Date },
) => {
  const departmentId = await departmentOf(userId);
  if (!departmentId) return [];

  const inRange = { scheduledAt: { gte: range.from, lte: range.to } };
  const [owners, devices] = await Promise.all([
    prisma.workOrderTicket.findMany({
      where: {
        ...open,
        ...inRange,
        assets: { some: scopedDevice(departmentId) },
      },
      select: {
        id: true,
        summary: true,
        status: true,
        category: true,
        scheduledAt: true,
        scheduledEndTime: true,
        seenBy: { where: { userId }, select: { userId: true } },
        rescheduleRequests: pendingReschedule,
        assets: {
          where: scopedDevice(departmentId),
          select: {
            asset: { select: assetSelect },
            ticket: {
              select: {
                scheduledAt: true,
                rescheduleRequests: pendingReschedule,
              },
            },
          },
        },
      },
    }),
    prisma.assetTicket.findMany({
      where: { ...inScope(departmentId), ticket: { ...open, ...inRange } },
      select: {
        parentTicketId: true,
        parentTicket: {
          select: {
            id: true,
            summary: true,
            category: true,
            scheduledAt: true,
            scheduledEndTime: true,
            rescheduleRequests: pendingReschedule,
          },
        },
        asset: { select: assetSelect },
        ticket: {
          select: {
            id: true,
            status: true,
            category: true,
            scheduledAt: true,
            rescheduleRequests: pendingReschedule,
          },
        },
      },
    }),
  ]);
  // Both queries only return tickets with a time.
  return [
    ...owners.flatMap((owner) => {
      // A device with its own time is on the calendar at that time instead.
      const here = owner.assets.filter(
        ({ ticket }) =>
          !ticket.scheduledAt ||
          ticket.scheduledAt.getTime() === owner.scheduledAt?.getTime(),
      );
      if (here.length === 0) return [];
      return {
        id: owner.id,
        workOrderId: owner.id,
        category: owner.category ?? DEFAULT_TICKET_CATEGORY,
        summary: owner.summary,
        status: owner.status,
        scheduledAt: owner.scheduledAt as Date,
        ...timing(owner),
        unread: owner.seenBy.length === 0,
        reschedulePending: anyPending(
          owner,
          ...owner.assets.map(({ ticket }) => ticket),
        ),
        deviceCount: here.length,
        icon: sharedIcon(here.map(({ asset }) => iconOf(asset))),
        assetName: `${here.length} ${plural("device", here.length)}`,
      };
    }),
    ...devices
      .filter(
        ({ ticket, parentTicket }) =>
          ticket.scheduledAt?.getTime() !== parentTicket.scheduledAt?.getTime(),
      )
      .map(({ parentTicketId, parentTicket, asset, ticket }) => ({
        id: ticket.id,
        workOrderId: parentTicketId,
        category: categoryOf(ticket, parentTicket),
        summary: parentTicket.summary,
        status: ticket.status,
        scheduledAt: ticket.scheduledAt as Date,
        ...timing(parentTicket),
        unread: false,
        reschedulePending: anyPending(ticket, parentTicket),
        deviceCount: 1,
        icon: iconOf(asset),
        assetName: getAssetDisplayName(asset),
        place: placeOf(asset.location),
      })),
  ];
};

export const getInterruptionList = async (userId: string) => {
  const departmentId = await departmentOf(userId);
  if (!departmentId) return [];

  const rows = await prisma.assetTicket.findMany({
    where: inScope(departmentId),
    // Most device tickets have no time of their own, so the owner's time picks
    // the 500. The sort below then puts a device with its own time in place.
    orderBy: { parentTicket: { scheduledAt: { sort: "asc", nulls: "last" } } },
    take: 500,
    select: itemSelect(userId),
  });
  return rows.map(toItem).sort(byScheduledAtNullsLast);
};

// A work order's own details, and the devices it lists: only this
// department's, and never the one being viewed. Other departments' stay hidden.
const workOrderFields = (departmentId: string, id: string) =>
  ({
    id: true,
    body: true,
    category: true,
    scheduledAt: true,
    departments: { select: { id: true, name: true } },
    // Only this department's readers; other departments' users stay hidden.
    seenBy: {
      where: { user: { departmentId } },
      select: {
        seenAt: true,
        user: {
          select: {
            id: true,
            name: true,
            image: true,
            department: { select: { name: true } },
          },
        },
      },
    },
    assets: {
      where: { ticketId: { not: id }, ...scopedDevice(departmentId) },
      select: {
        asset: { select: assetSelect },
        ticket: { select: { id: true, status: true, scheduledAt: true } },
      },
    },
  }) satisfies Prisma.WorkOrderTicketSelect;

const contactSelect = {
  name: true,
  email: true,
  phone: true,
  department: { select: { name: true } },
} satisfies Prisma.UserSelect;

// An owner ticket or a device ticket in the user's scope: the ones the drawer opens.
const openable = (departmentId: string, id: string) =>
  ({
    id,
    OR: [
      { ticket: inScope(departmentId) },
      { ...open, assets: { some: scopedDevice(departmentId) } },
    ],
  }) satisfies Prisma.WorkOrderTicketWhereInput;

// NOT_FOUND unless the user may open this ticket in the drawer.
export const assertCanOpen = async (userId: string, id: string) => {
  const departmentId = await departmentOf(userId);
  const found =
    departmentId &&
    (await prisma.workOrderTicket.count({
      where: openable(departmentId, id),
    }));
  if (!found) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Ticket not found" });
  }
};

// What the drawer shows beyond the card, for an owner ticket or a device ticket
// in the user's scope. Anything else is NOT_FOUND. A device ticket has no
// description of its own: it comes from its owner ticket.
export const getInterruptionDetail = async (userId: string, id: string) => {
  const departmentId = await departmentOf(userId);
  const ticket = departmentId
    ? await prisma.workOrderTicket.findFirst({
        where: openable(departmentId, id),
        select: {
          ...workOrderFields(departmentId, id),
          assignee: { select: contactSelect },
          creator: { select: contactSelect },
          ticket: {
            select: {
              parentTicket: { select: workOrderFields(departmentId, id) },
            },
          },
          comments: ticketDetailInclude.comments,
          rescheduleRequests: ticketDetailInclude.rescheduleRequests,
          // What the timeline's "created" entry names, read live.
          notification: { select: { title: true } },
          vulnerabilities: { select: { displayId: true }, take: 1 },
          externalMapping: { select: { externalId: true } },
        },
      })
    : null;
  if (!ticket || !departmentId) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Ticket not found" });
  }
  const workOrder = ticket.ticket?.parentTicket ?? ticket;
  // Devices on the work order that this department does not manage.
  const [elsewhere, related, history] = await Promise.all([
    prisma.assetTicket.findMany({
      where: {
        parentTicketId: workOrder.id,
        ticket: open,
        asset: { managedBy: { none: { departmentId } } },
      },
      select: {
        asset: { select: { managedBy: { select: { departmentId: true } } } },
      },
    }),
    // A request on a device ticket and one on its owner are not on the same
    // ticket, so each side looks at the other.
    prisma.rescheduleRequest.findFirst({
      where: {
        status: RescheduleStatus.PENDING,
        ...(ticket.ticket
          ? { ticketId: workOrder.id }
          : { ticket: { parentId: id, ticket: scopedDevice(departmentId) } }),
      },
      select: { proposedAt: true, requestedBy: { select: { name: true } } },
    }),
    readHistory(prisma, "WORK_ORDER", ticket.id),
  ]);
  return {
    comments: ticket.comments,
    history,
    rescheduleRequests: ticket.rescheduleRequests,
    creation: {
      advisoryTitle: ticket.notification?.title ?? null,
      displayId: ticket.vulnerabilities[0]?.displayId ?? null,
      externalId: ticket.externalMapping?.externalId ?? null,
    },
    seenBy: workOrder.seenBy.map(({ seenAt, user }) => ({
      readAt: seenAt,
      user,
    })),
    category: categoryOf(ticket, workOrder),
    workOrderId: workOrder.id,
    isDeviceTicket: Boolean(ticket.ticket),
    departments: workOrder.departments,
    elsewhere: {
      devices: elsewhere.length,
      departments: new Set(
        elsewhere.flatMap((a) => a.asset.managedBy.map((m) => m.departmentId)),
      ).size,
    },
    contact: ticket.assignee ?? ticket.creator,
    reschedule:
      ticket.rescheduleRequests.find(
        (r) => r.status === RescheduleStatus.PENDING,
      ) ?? null,
    relatedReschedule: related && {
      ...related,
      onWorkOrder: Boolean(ticket.ticket),
    },
    pastReschedules: ticket.rescheduleRequests.filter(
      (r) => r.status !== RescheduleStatus.PENDING,
    ),
    why: workOrder.body,
    otherDevices: workOrder.assets.map(({ asset, ticket }) => ({
      id: ticket.id,
      name: getAssetDisplayName(asset),
      place: placeOf(asset.location),
      status: ticket.status,
      scheduledAt: ticket.scheduledAt ?? workOrder.scheduledAt,
    })),
  };
};
