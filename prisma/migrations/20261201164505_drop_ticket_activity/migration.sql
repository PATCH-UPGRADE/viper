/*
  Warnings:

  - You are about to drop the `ticket_activity` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropForeignKey
ALTER TABLE "ticket_activity" DROP CONSTRAINT "ticket_activity_ticketId_fkey";

-- DropForeignKey
ALTER TABLE "ticket_activity" DROP CONSTRAINT "ticket_activity_userId_fkey";

-- AlterTable
ALTER TABLE "reschedule_request" ADD COLUMN     "decisionReason" TEXT;

-- DropTable
DROP TABLE "ticket_activity";

-- DropEnum
DROP TYPE "TicketActivityType";
