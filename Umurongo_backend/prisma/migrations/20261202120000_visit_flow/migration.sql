-- V3 visit flow (2 Dec 2026): visit number per facility, triage room assignment, lab results loop,
-- check-in details. Additive only: no column is dropped or renamed, every existing row is kept.
-- Insurance is a TYPE only (never a number). Arrival pathway and insurance never change clinical priority.

-- CreateEnum
CREATE TYPE "ArrivalPathway" AS ENUM ('DIRECT', 'REFERRED');

-- CreateEnum
CREATE TYPE "InsuranceType" AS ENUM ('MUTUELLE', 'RAMA', 'MMI', 'PRIVATE', 'NONE');

-- CreateEnum
CREATE TYPE "CheckInChannel" AS ENUM ('DESK', 'QR', 'USSD');

-- CreateEnum
CREATE TYPE "ReturnPlacement" AS ENUM ('AFTER_CURRENT', 'END');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "DepartmentKind" ADD VALUE 'RECEPTION';
ALTER TYPE "DepartmentKind" ADD VALUE 'TRIAGE';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "TicketStatus" ADD VALUE 'RESULTS_PROCESSING';
ALTER TYPE "TicketStatus" ADD VALUE 'RESULTS_READY';

-- AlterTable
ALTER TABLE "Department" ADD COLUMN     "returnPlacement" "ReturnPlacement" NOT NULL DEFAULT 'AFTER_CURRENT';

-- AlterTable
ALTER TABLE "Hospital" ADD COLUMN     "shortCode" TEXT,
ADD COLUMN     "visitCounter" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "visitCounterDate" DATE NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "Journey" ADD COLUMN     "arrivalPathway" "ArrivalPathway" NOT NULL DEFAULT 'DIRECT',
ADD COLUMN     "checkInChannel" "CheckInChannel" NOT NULL DEFAULT 'DESK',
ADD COLUMN     "insurance" "InsuranceType";

-- AlterTable
ALTER TABLE "Room" ADD COLUMN     "number" INTEGER;

-- AlterTable
ALTER TABLE "Ticket" ADD COLUMN     "returning" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "roomId" TEXT,
ADD COLUMN     "visitNumber" INTEGER;

-- CreateIndex
CREATE UNIQUE INDEX "Hospital_shortCode_key" ON "Hospital"("shortCode");

-- CreateIndex
CREATE INDEX "Ticket_roomId_status_idx" ON "Ticket"("roomId", "status");

-- AddForeignKey
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "Room"("id") ON DELETE SET NULL ON UPDATE CASCADE;

