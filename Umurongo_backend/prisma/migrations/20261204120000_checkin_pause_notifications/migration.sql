-- Phases 2 to 5 (4 Dec 2026): self check-in (QR, USSD), pause / resume, missed calls, notifications.
-- Additive only: no column is dropped or renamed, every existing row is kept.
-- CreateEnum
CREATE TYPE "PauseRequest" AS ENUM ('PAUSE', 'RESUME');

-- CreateEnum
CREATE TYPE "CheckInStatus" AS ENUM ('MISSING_ITEMS', 'HELP_REQUESTED', 'COMPLETED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "NotificationKind" AS ENUM ('PATIENT_WAITING', 'ROOM_ASSIGNED', 'PATIENT_SENT', 'RESULTS_READY', 'REFERRAL_SENT', 'REFERRAL_ARRIVED', 'CHECK_IN', 'HELP_REQUESTED', 'PAUSE_REQUESTED', 'RESUME_REQUESTED', 'CALL_MISSED', 'STAFF_MESSAGE');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "TicketStatus" ADD VALUE 'PAUSED';
ALTER TYPE "TicketStatus" ADD VALUE 'MISSED';

-- AlterTable
ALTER TABLE "CallLog" ADD COLUMN     "roomRw" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "Department" ADD COLUMN     "maxMisses" INTEGER NOT NULL DEFAULT 2,
ADD COLUMN     "maxPauseMinutes" INTEGER NOT NULL DEFAULT 15,
ADD COLUMN     "pauseAllowed" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "responseMinutes" INTEGER NOT NULL DEFAULT 10;

-- AlterTable
ALTER TABLE "Room" ADD COLUMN     "nameRw" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "Ticket" ADD COLUMN     "missCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "pauseRequest" "PauseRequest",
ADD COLUMN     "pauseRequestedAt" TIMESTAMP(3),
ADD COLUMN     "pausedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "CheckIn" (
    "id" TEXT NOT NULL,
    "hospitalId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "channel" "CheckInChannel" NOT NULL DEFAULT 'QR',
    "status" "CheckInStatus" NOT NULL,
    "displayName" TEXT NOT NULL,
    "phone" TEXT,
    "language" "Language" NOT NULL DEFAULT 'RW',
    "arrivalPathway" "ArrivalPathway" NOT NULL DEFAULT 'DIRECT',
    "insurance" "InsuranceType" NOT NULL DEFAULT 'NONE',
    "missingItems" "ReadyCheckItemKind"[],
    "journeyId" TEXT,
    "helpAt" TIMESTAMP(3),
    "overrideReason" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CheckIn_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" TEXT NOT NULL,
    "hospitalId" TEXT NOT NULL,
    "kind" "NotificationKind" NOT NULL,
    "staffId" TEXT,
    "departmentId" TEXT,
    "role" "StaffRole",
    "text" TEXT NOT NULL,
    "ticketId" TEXT,
    "senderId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NotificationRead" (
    "notificationId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NotificationRead_pkey" PRIMARY KEY ("notificationId","staffId")
);

-- CreateIndex
CREATE UNIQUE INDEX "CheckIn_token_key" ON "CheckIn"("token");

-- CreateIndex
CREATE UNIQUE INDEX "CheckIn_journeyId_key" ON "CheckIn"("journeyId");

-- CreateIndex
CREATE INDEX "CheckIn_hospitalId_createdAt_idx" ON "CheckIn"("hospitalId", "createdAt");

-- CreateIndex
CREATE INDEX "CheckIn_status_expiresAt_idx" ON "CheckIn"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "Notification_hospitalId_createdAt_idx" ON "Notification"("hospitalId", "createdAt");

-- AddForeignKey
ALTER TABLE "CheckIn" ADD CONSTRAINT "CheckIn_hospitalId_fkey" FOREIGN KEY ("hospitalId") REFERENCES "Hospital"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CheckIn" ADD CONSTRAINT "CheckIn_journeyId_fkey" FOREIGN KEY ("journeyId") REFERENCES "Journey"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_hospitalId_fkey" FOREIGN KEY ("hospitalId") REFERENCES "Hospital"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotificationRead" ADD CONSTRAINT "NotificationRead_notificationId_fkey" FOREIGN KEY ("notificationId") REFERENCES "Notification"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotificationRead" ADD CONSTRAINT "NotificationRead_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "Staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

