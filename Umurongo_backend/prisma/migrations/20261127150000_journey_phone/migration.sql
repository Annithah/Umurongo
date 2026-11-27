-- Sprint 1 checkpoint C: the phone number moves from Ticket to Journey.
-- One journey has one phone number for every ticket at every facility, and the retention job
-- removes it 30 days (Hospital.retentionDays) after the journey closes or expires.
-- Existing data is kept: each journey takes the phone of its most recent ticket that has one,
-- and the latest phoneRemovedAt of its tickets.

ALTER TABLE "Journey" ADD COLUMN "phone" TEXT;
ALTER TABLE "Journey" ADD COLUMN "phoneRemovedAt" TIMESTAMP(3);

UPDATE "Journey" j
SET "phone" = t."phone"
FROM (
  SELECT DISTINCT ON ("journeyId") "journeyId", "phone"
  FROM "Ticket"
  WHERE "phone" IS NOT NULL AND "phone" <> ''
  ORDER BY "journeyId", "joinedAt" DESC, "id" DESC
) t
WHERE j."id" = t."journeyId";

UPDATE "Journey" j
SET "phoneRemovedAt" = t.removed
FROM (
  SELECT "journeyId", MAX("phoneRemovedAt") AS removed
  FROM "Ticket"
  WHERE "phoneRemovedAt" IS NOT NULL
  GROUP BY "journeyId"
) t
WHERE j."id" = t."journeyId" AND j."phone" IS NULL;

ALTER TABLE "Ticket" DROP COLUMN "phone";
ALTER TABLE "Ticket" DROP COLUMN "phoneRemovedAt";
