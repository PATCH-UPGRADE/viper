/*
  Warnings:

  - The values [AFFECTED,UNDER_INVESTIGATION] on the enum `IssueStatus` will be removed. If these variants are still used in the database, this will fail.
  - You are about to drop the column `deviceGroupMatchingId` on the `issue` table. All the data in the column will be lost.
  - You are about to drop the column `notAffectedJustification` on the `issue` table. All the data in the column will be lost.
  - You are about to drop the column `vulnerabilityId` on the `issue` table. All the data in the column will be lost.
  - You are about to drop the column `priority` on the `vulnerability` table. All the data in the column will be lost.
  - You are about to drop the `_VulnerabilityMatchings` table. If the table is not empty, all the data it contains will be lost.
  - A unique constraint covering the columns `[affectedId]` on the table `issue` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `affectedId` to the `issue` table without a default value. This is not possible if the table is not empty.

*/
-- CreateEnum
CREATE TYPE "IssueJustification" AS ENUM ('HOSPITAL_COMPENSATING_CONTROL', 'HOSPITAL_ACCEPTS_RISK');

-- CreateEnum
CREATE TYPE "AffectedStatus" AS ENUM ('AFFECTED', 'NOT_AFFECTED', 'FIXED', 'UNDER_INVESTIGATION');

-- CreateEnum
CREATE TYPE "VexJustification" AS ENUM ('COMPONENT_NOT_PRESENT', 'VULNERABLE_CODE_NOT_PRESENT', 'VULNERABLE_CODE_NOT_IN_EXECUTE_PATH', 'VULNERABLE_CODE_CANNOT_BE_CONTROLLED_BY_ADVERSARY', 'INLINE_MITIGATIONS_ALREADY_EXIST');

-- AlterEnum
BEGIN;
CREATE TYPE "IssueStatus_new" AS ENUM ('NOT_AFFECTED', 'FIXED');
ALTER TABLE "public"."issue" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "issue" ALTER COLUMN "status" TYPE "IssueStatus_new" USING ("status"::text::"IssueStatus_new");
ALTER TABLE "issue_asset" ALTER COLUMN "status" TYPE "IssueStatus_new" USING ("status"::text::"IssueStatus_new");
ALTER TYPE "IssueStatus" RENAME TO "IssueStatus_old";
ALTER TYPE "IssueStatus_new" RENAME TO "IssueStatus";
DROP TYPE "public"."IssueStatus_old";
COMMIT;

-- DropForeignKey
ALTER TABLE "_VulnerabilityMatchings" DROP CONSTRAINT "_VulnerabilityMatchings_A_fkey";

-- DropForeignKey
ALTER TABLE "_VulnerabilityMatchings" DROP CONSTRAINT "_VulnerabilityMatchings_B_fkey";

-- DropForeignKey
ALTER TABLE "issue" DROP CONSTRAINT "issue_assetId_fkey";

-- DropForeignKey
ALTER TABLE "issue" DROP CONSTRAINT "issue_deviceGroupMatchingId_fkey";

-- DropForeignKey
ALTER TABLE "issue" DROP CONSTRAINT "issue_vulnerabilityId_fkey";

-- DropIndex
DROP INDEX "issue_assetId_idx";

-- DropIndex
DROP INDEX "issue_assetId_vulnerabilityId_key";

-- DropIndex
DROP INDEX "issue_deviceGroupMatchingId_idx";

-- DropIndex
DROP INDEX "issue_deviceGroupMatchingId_vulnerabilityId_key";

-- DropIndex
DROP INDEX "issue_vulnerabilityId_idx";

-- DropIndex
DROP INDEX "vulnerability_priority_idx";

-- AlterTable
ALTER TABLE "issue" DROP COLUMN "deviceGroupMatchingId",
DROP COLUMN "notAffectedJustification",
DROP COLUMN "vulnerabilityId",
ADD COLUMN     "affectedId" TEXT NOT NULL,
ADD COLUMN     "justification" "IssueJustification",
ADD COLUMN     "priority" "Priority" NOT NULL DEFAULT 'Unsorted',
ALTER COLUMN "status" DROP NOT NULL,
ALTER COLUMN "status" DROP DEFAULT;

-- AlterTable
ALTER TABLE "metric" ADD COLUMN     "affectedId" TEXT;

-- AlterTable
ALTER TABLE "vulnerability" DROP COLUMN "priority";

-- DropTable
DROP TABLE "_VulnerabilityMatchings";

-- DropEnum
DROP TYPE "NotAffectedJustification";

-- CreateTable
CREATE TABLE "affected" (
    "id" TEXT NOT NULL,
    "vulnerabilityId" TEXT NOT NULL,
    "deviceGroupMatchingId" TEXT NOT NULL,
    "status" "AffectedStatus" NOT NULL DEFAULT 'AFFECTED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "affected_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "affected_report" (
    "affectedId" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "status" "AffectedStatus" NOT NULL,
    "justification" "VexJustification",
    "impactStatement" TEXT,
    "statusConfidence" "ConfidenceLevel",
    "fixedVersions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "affected_report_pkey" PRIMARY KEY ("affectedId","recordId")
);

-- CreateTable
CREATE TABLE "issue_asset" (
    "issueId" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "status" "IssueStatus",
    "justification" "IssueJustification",
    "statusNotes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "issue_asset_pkey" PRIMARY KEY ("issueId","assetId")
);

-- CreateIndex
CREATE INDEX "affected_deviceGroupMatchingId_idx" ON "affected"("deviceGroupMatchingId");

-- CreateIndex
CREATE UNIQUE INDEX "affected_vulnerabilityId_deviceGroupMatchingId_key" ON "affected"("vulnerabilityId", "deviceGroupMatchingId");

-- CreateIndex
CREATE INDEX "affected_report_recordId_idx" ON "affected_report"("recordId");

-- CreateIndex
CREATE INDEX "issue_asset_assetId_idx" ON "issue_asset"("assetId");

-- CreateIndex
CREATE UNIQUE INDEX "issue_affectedId_key" ON "issue"("affectedId");

-- CreateIndex
CREATE INDEX "issue_priority_idx" ON "issue"("priority");

-- AddForeignKey
ALTER TABLE "metric" ADD CONSTRAINT "metric_affectedId_fkey" FOREIGN KEY ("affectedId") REFERENCES "affected"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue" ADD CONSTRAINT "issue_affectedId_fkey" FOREIGN KEY ("affectedId") REFERENCES "affected"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue" ADD CONSTRAINT "issue_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "affected" ADD CONSTRAINT "affected_vulnerabilityId_fkey" FOREIGN KEY ("vulnerabilityId") REFERENCES "vulnerability"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "affected" ADD CONSTRAINT "affected_deviceGroupMatchingId_fkey" FOREIGN KEY ("deviceGroupMatchingId") REFERENCES "device_group_matching"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "affected_report" ADD CONSTRAINT "affected_report_affectedId_fkey" FOREIGN KEY ("affectedId") REFERENCES "affected"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "affected_report" ADD CONSTRAINT "affected_report_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "vulnerability_record"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_asset" ADD CONSTRAINT "issue_asset_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "issue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_asset" ADD CONSTRAINT "issue_asset_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset"("id") ON DELETE CASCADE ON UPDATE CASCADE;
