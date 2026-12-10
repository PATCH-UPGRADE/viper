-- AlterTable
ALTER TABLE "work_order_ticket" ALTER COLUMN "category" DROP NOT NULL,
ALTER COLUMN "priority" DROP NOT NULL;

-- An asset sub-ticket with a null field takes the value of its parent ticket.
-- Clear each field that still holds the value copied from the parent, so the
-- sub-ticket follows the parent from here on. A field that differs is an
-- override and stays.
UPDATE "work_order_ticket" AS child
SET
  "category" = CASE WHEN child."category" = parent."category" THEN NULL ELSE child."category" END,
  "priority" = CASE WHEN child."priority" = parent."priority" THEN NULL ELSE child."priority" END,
  "sourceLabel" = CASE WHEN child."sourceLabel" = parent."sourceLabel" THEN NULL ELSE child."sourceLabel" END,
  "scheduledAt" = CASE WHEN child."scheduledAt" = parent."scheduledAt" THEN NULL ELSE child."scheduledAt" END
FROM "asset_ticket" AS link
JOIN "work_order_ticket" AS parent ON parent."id" = link."parentTicketId"
WHERE link."ticketId" = child."id";
