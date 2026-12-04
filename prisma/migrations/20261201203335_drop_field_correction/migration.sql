/*
  Warnings:

  - You are about to drop the `field_correction` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropForeignKey
ALTER TABLE "field_correction" DROP CONSTRAINT "field_correction_userId_fkey";

-- DropTable
DROP TABLE "field_correction";

-- DropEnum
DROP TYPE "CorrectionTargetType";
