-- Sprint 1: journeys across facilities.
--
-- Visit becomes Journey. Every existing row is KEPT: the table and its columns are renamed, and
-- each journey gets a journey code (UMR-XXX-XXX with a check character), a patient-page token,
-- the display name and language of its first ticket, a status and an expiry.
-- Free-text ticket notes are DROPPED on purpose (team decision 26 Nov 2026): referrals use a fixed
-- reason list, and no clinical text is stored.
-- New: Hospital.type and referral settings, Referral, ReadyCheckItem, SYSTEM_ADMIN, channel REFERRAL.

-- ─── Enums ──────────────────────────────────────────────────────────────────
CREATE TYPE "FacilityType" AS ENUM ('HEALTH_CENTRE', 'DISTRICT_HOSPITAL', 'REFERRAL_HOSPITAL');
CREATE TYPE "JourneyStatus" AS ENUM ('ACTIVE', 'REFERRED', 'CLOSED', 'EXPIRED');
CREATE TYPE "ReferralReason" AS ENUM ('SPECIALIST_CONSULTATION', 'LAB_TEST', 'IMAGING', 'MATERNITY', 'OTHER');
CREATE TYPE "ReferralStatus" AS ENUM ('SENT', 'ARRIVED', 'EXPIRED', 'CANCELLED');
CREATE TYPE "ReferralPriority" AS ENUM ('NONE', 'PRIORITY');
CREATE TYPE "ReadyCheckItemKind" AS ENUM ('ID_SHOWN', 'INSURANCE_CARD_SHOWN', 'REFERRAL_LETTER');
CREATE TYPE "ReadyCheckResult" AS ENUM ('CONFIRMED', 'MISSING');
ALTER TYPE "Channel" ADD VALUE 'REFERRAL';
ALTER TYPE "StaffRole" ADD VALUE 'SYSTEM_ADMIN';

-- ─── Hospital (any facility) ────────────────────────────────────────────────
-- The facilities that exist today are district hospitals (pilot 1).
ALTER TABLE "Hospital"
  ADD COLUMN "type" "FacilityType" NOT NULL DEFAULT 'DISTRICT_HOSPITAL',
  ADD COLUMN "referralPriority" "ReferralPriority" NOT NULL DEFAULT 'NONE',
  ADD COLUMN "codeValidityDays" INTEGER NOT NULL DEFAULT 14;

-- ─── Journey code generator (same rule as packages/shared/src/journey.ts) ───
-- Kept in the database: the API tests call umr_journey_code() and check every result with the
-- TypeScript isValidJourneyCode, so the two implementations cannot drift apart.
CREATE FUNCTION umr_gf32_mul(a INTEGER, b INTEGER) RETURNS INTEGER
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  r INTEGER := 0;
BEGIN
  FOR i IN 1..5 LOOP
    IF (b & 1) = 1 THEN r := r # a; END IF;
    b := b >> 1;
    a := a << 1;
    IF (a & 32) <> 0 THEN a := a # 37; END IF; -- x^5 + x^2 + 1
  END LOOP;
  RETURN r;
END $$;

CREATE FUNCTION umr_journey_code() RETURNS TEXT
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  alphabet CONSTANT TEXT := '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  bytes BYTEA := uuid_send(gen_random_uuid()); -- cryptographically random
  body TEXT := '';
  v INTEGER;
  w INTEGER := 1;
  chk INTEGER := 0;
BEGIN
  FOR i IN 0..4 LOOP
    v := get_byte(bytes, i) & 31;
    w := umr_gf32_mul(w, 2); -- weights x^1 .. x^5
    chk := chk # umr_gf32_mul(w, v);
    body := body || substr(alphabet, v + 1, 1);
  END LOOP;
  body := body || substr(alphabet, chk + 1, 1);
  RETURN 'UMR-' || substr(body, 1, 3) || '-' || substr(body, 4, 3);
END $$;

-- ─── Visit -> Journey (rows kept) ───────────────────────────────────────────
ALTER TABLE "Visit" RENAME TO "Journey";
ALTER TABLE "Journey" RENAME CONSTRAINT "Visit_pkey" TO "Journey_pkey";
ALTER TABLE "Journey" RENAME COLUMN "hospitalId" TO "startHospitalId";
ALTER TABLE "Journey" RENAME CONSTRAINT "Visit_hospitalId_fkey" TO "Journey_startHospitalId_fkey";

ALTER TABLE "Journey"
  ADD COLUMN "code" TEXT,
  ADD COLUMN "token" TEXT,
  ADD COLUMN "displayName" TEXT,
  ADD COLUMN "language" "Language" NOT NULL DEFAULT 'RW',
  ADD COLUMN "status" "JourneyStatus" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "expiresAt" TIMESTAMP(3);

-- Display name and language from the journey's first ticket.
UPDATE "Journey" j
SET "displayName" = f."displayName", "language" = f."language"
FROM (
  SELECT DISTINCT ON ("visitId") "visitId", "displayName", "language"
  FROM "Ticket"
  ORDER BY "visitId", "joinedAt" ASC
) f
WHERE f."visitId" = j."id";
UPDATE "Journey" SET "displayName" = '-' WHERE "displayName" IS NULL;

-- Last activity: the latest moment anything happened on the journey or its tickets.
UPDATE "Journey" j
SET "lastActivityAt" = GREATEST(j."startedAt", COALESCE(j."finishedAt", j."startedAt"), COALESCE(t.last, j."startedAt"))
FROM (
  SELECT "visitId", MAX(GREATEST("joinedAt", COALESCE("calledAt", "joinedAt"), COALESCE("startedAt", "joinedAt"), COALESCE("finishedAt", "joinedAt"))) AS last
  FROM "Ticket"
  GROUP BY "visitId"
) t
WHERE t."visitId" = j."id";

-- Expiry from the start facility's code validity; status from what already happened.
UPDATE "Journey" j
SET "expiresAt" = j."lastActivityAt" + make_interval(days => h."codeValidityDays")
FROM "Hospital" h
WHERE h."id" = j."startHospitalId";
UPDATE "Journey"
SET "status" = CASE
  WHEN "finishedAt" IS NOT NULL THEN 'CLOSED'::"JourneyStatus"
  WHEN "expiresAt" <= CURRENT_TIMESTAMP THEN 'EXPIRED'::"JourneyStatus"
  ELSE 'ACTIVE'::"JourneyStatus"
END;

-- Codes (unique, retried on the rare collision) and 128-bit tokens.
DO $$
DECLARE
  r RECORD;
  c TEXT;
BEGIN
  FOR r IN SELECT "id" FROM "Journey" LOOP
    LOOP
      c := umr_journey_code();
      EXIT WHEN NOT EXISTS (SELECT 1 FROM "Journey" WHERE "code" = c);
    END LOOP;
    UPDATE "Journey"
    SET "code" = c,
        "token" = translate(encode(uuid_send(gen_random_uuid()), 'base64'), '+/=', '-_')
    WHERE "id" = r."id";
  END LOOP;
END $$;
-- base64 of 16 bytes is 24 characters ending in "=="; the API's tokens are 22 characters.
UPDATE "Journey" SET "token" = left("token", 22);

ALTER TABLE "Journey"
  ALTER COLUMN "code" SET NOT NULL,
  ALTER COLUMN "token" SET NOT NULL,
  ALTER COLUMN "displayName" SET NOT NULL,
  ALTER COLUMN "expiresAt" SET NOT NULL;

CREATE UNIQUE INDEX "Journey_code_key" ON "Journey"("code");
CREATE UNIQUE INDEX "Journey_token_key" ON "Journey"("token");
CREATE INDEX "Journey_startHospitalId_startedAt_idx" ON "Journey"("startHospitalId", "startedAt");
CREATE INDEX "Journey_status_expiresAt_idx" ON "Journey"("status", "expiresAt");

-- ─── Ticket ─────────────────────────────────────────────────────────────────
ALTER TABLE "Ticket" RENAME COLUMN "visitId" TO "journeyId";
ALTER TABLE "Ticket" RENAME CONSTRAINT "Ticket_visitId_fkey" TO "Ticket_journeyId_fkey";
ALTER INDEX "Ticket_visitId_idx" RENAME TO "Ticket_journeyId_idx";
ALTER TABLE "Ticket" DROP COLUMN "note";
ALTER TABLE "Ticket" ADD COLUMN "referralId" TEXT;

-- ─── InboundSms ─────────────────────────────────────────────────────────────
ALTER TABLE "InboundSms" RENAME COLUMN "visitId" TO "journeyId";

-- ─── Referral ───────────────────────────────────────────────────────────────
CREATE TABLE "Referral" (
    "id" TEXT NOT NULL,
    "journeyId" TEXT NOT NULL,
    "fromHospitalId" TEXT NOT NULL,
    "toHospitalId" TEXT NOT NULL,
    "toDepartmentId" TEXT NOT NULL,
    "fromTicketId" TEXT,
    "reasonCategory" "ReferralReason" NOT NULL,
    "status" "ReferralStatus" NOT NULL DEFAULT 'SENT',
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "arrivedAt" TIMESTAMP(3),
    "sentByStaffId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Referral_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Referral_toHospitalId_status_idx" ON "Referral"("toHospitalId", "status");
CREATE INDEX "Referral_journeyId_idx" ON "Referral"("journeyId");
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_journeyId_fkey" FOREIGN KEY ("journeyId") REFERENCES "Journey"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_fromHospitalId_fkey" FOREIGN KEY ("fromHospitalId") REFERENCES "Hospital"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_toHospitalId_fkey" FOREIGN KEY ("toHospitalId") REFERENCES "Hospital"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_toDepartmentId_fkey" FOREIGN KEY ("toDepartmentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_fromTicketId_fkey" FOREIGN KEY ("fromTicketId") REFERENCES "Ticket"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_sentByStaffId_fkey" FOREIGN KEY ("sentByStaffId") REFERENCES "Staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_referralId_fkey" FOREIGN KEY ("referralId") REFERENCES "Referral"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ─── ReadyCheckItem (tick boxes only) ───────────────────────────────────────
CREATE TABLE "ReadyCheckItem" (
    "id" TEXT NOT NULL,
    "journeyId" TEXT NOT NULL,
    "item" "ReadyCheckItemKind" NOT NULL,
    "result" "ReadyCheckResult" NOT NULL,
    "hospitalId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReadyCheckItem_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ReadyCheckItem_journeyId_item_key" ON "ReadyCheckItem"("journeyId", "item");
ALTER TABLE "ReadyCheckItem" ADD CONSTRAINT "ReadyCheckItem_journeyId_fkey" FOREIGN KEY ("journeyId") REFERENCES "Journey"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ReadyCheckItem" ADD CONSTRAINT "ReadyCheckItem_hospitalId_fkey" FOREIGN KEY ("hospitalId") REFERENCES "Hospital"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ReadyCheckItem" ADD CONSTRAINT "ReadyCheckItem_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "Staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
