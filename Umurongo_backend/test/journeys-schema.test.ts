// Sprint 1 checkpoint B: the journeys migration and the two-facility demo seed.
// (The journey API itself is tested in checkpoint C.)
import { beforeAll, describe, expect, it } from 'vitest';
import { isValidJourneyCode, readyCheckStatus } from '@umurongo/shared';
import { HEALTH_CENTRE_ID, HOSPITAL_ID, seedDemo } from '../src/seed-data';
import { PUBLIC_TOKEN } from '../src/tokens';
import { api, as, describeDb, kigaliMorning, prisma, reseed, walkIn } from './helpers';

const DAY = 86_400_000;

describeDb('journeys: migration and seed', () => {
  beforeAll(() => reseed(3));

  describe('migration', () => {
    it('the database code generator follows the same check rule as packages/shared', async () => {
      // umr_journey_code() gave the existing rows their codes during the migration.
      const rows = await prisma.$queryRaw<{ code: string }[]>`SELECT umr_journey_code() AS code FROM generate_series(1, 500)`;
      expect(rows).toHaveLength(500);
      for (const { code } of rows) expect(isValidJourneyCode(code), code).toBe(true);
      expect(new Set(rows.map((r) => r.code)).size).toBeGreaterThan(490);
    });

    it('has no free-text note column left on tickets', async () => {
      const cols = await prisma.$queryRaw<{ column_name: string }[]>`
        SELECT column_name FROM information_schema.columns WHERE table_name = 'Ticket'`;
      const names = cols.map((c) => c.column_name);
      expect(names).toContain('journeyId');
      expect(names).not.toContain('note');
      expect(names).not.toContain('visitId');
    });

    it('stores the Ready Check as tick boxes only and referral reasons as a fixed list', async () => {
      const cols = await prisma.$queryRaw<{ table_name: string; column_name: string; data_type: string }[]>`
        SELECT table_name, column_name, data_type FROM information_schema.columns
        WHERE table_name IN ('ReadyCheckItem', 'Referral') AND data_type IN ('text', 'character varying')`;
      // Only ids (foreign keys) are text: no number, note or photo column.
      for (const c of cols) expect(c.column_name, `${c.table_name}.${c.column_name}`).toMatch(/^id$|Id$/);
    });
  });

  describe('seed', () => {
    it('has the two invented demo facilities with their types', async () => {
      const facilities = await prisma.hospital.findMany({ orderBy: { id: 'asc' }, select: { id: true, name: true, type: true, referralPriority: true, codeValidityDays: true } });
      expect(facilities).toEqual([
        { id: HEALTH_CENTRE_ID, name: 'Centre de Sante Demo', type: 'HEALTH_CENTRE', referralPriority: 'NONE', codeValidityDays: 14 },
        { id: HOSPITAL_ID, name: 'District Hospital Demo', type: 'DISTRICT_HOSPITAL', referralPriority: 'NONE', codeValidityDays: 14 },
      ]);
    });

    it('never mentions Masaka', async () => {
      const text = JSON.stringify([
        await prisma.hospital.findMany(),
        await prisma.staff.findMany({ select: { email: true, fullName: true, title: true } }),
        await prisma.department.findMany(),
        await prisma.room.findMany(),
      ]);
      expect(text.toLowerCase()).not.toContain('masaka');
    });

    it('gives every journey a valid, unique code and a 22-character token', async () => {
      const journeys = await prisma.journey.findMany({ select: { code: true, token: true, expiresAt: true, lastActivityAt: true } });
      expect(journeys.length).toBeGreaterThan(40);
      expect(new Set(journeys.map((j) => j.code)).size).toBe(journeys.length);
      for (const j of journeys) {
        expect(isValidJourneyCode(j.code), j.code).toBe(true);
        expect(j.token).toMatch(PUBLIC_TOKEN);
        expect(j.expiresAt.getTime() - j.lastActivityAt.getTime()).toBe(14 * DAY);
      }
    });

    it('starts 12 journeys at the health centre, 3 of them referred to the hospital', async () => {
      const journeys = await prisma.journey.findMany({ where: { startHospitalId: HEALTH_CENTRE_ID }, include: { referrals: true } });
      expect(journeys).toHaveLength(12);
      const statuses = journeys.map((j) => j.status).sort();
      expect(statuses).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE', 'ACTIVE', 'ACTIVE', 'ACTIVE', 'ACTIVE', 'CLOSED', 'CLOSED', 'CLOSED', 'EXPIRED', 'REFERRED']);
      const referrals = journeys.flatMap((j) => j.referrals);
      expect(referrals.map((r) => r.status).sort()).toEqual(['ARRIVED', 'ARRIVED', 'CANCELLED', 'EXPIRED', 'SENT']);
      expect(referrals.every((r) => r.fromHospitalId === HEALTH_CENTRE_ID && r.toHospitalId === HOSPITAL_ID)).toBe(true);
      // The three referred to the hospital this morning: one on the way, one waiting in OPD, one at the pharmacy.
      expect(referrals.filter((r) => ['SENT', 'ARRIVED'].includes(r.status))).toHaveLength(3);
    });

    it('links each arrival to its referral and keeps the hospital queue as before', async () => {
      const arrivals = await prisma.ticket.findMany({ where: { channel: 'REFERRAL' }, include: { referral: true, department: true }, orderBy: { number: 'asc' } });
      expect(arrivals.map((t) => [t.hospitalId, t.number, t.status])).toEqual([
        [HOSPITAL_ID, 'OPD-010', 'REFERRED'],
        [HOSPITAL_ID, 'OPD-021', 'CHECKED_IN'],
      ]);
      expect(arrivals.every((t) => t.referral?.status === 'ARRIVED' && t.referral.toDepartmentId === t.departmentId)).toBe(true);
      // Jean's journey (OPD-010) continued to the pharmacy: one journey, both facilities.
      const jean = await prisma.journey.findUniqueOrThrow({ where: { id: arrivals[0].journeyId }, include: { tickets: { orderBy: { joinedAt: 'asc' } } } });
      expect(jean.startHospitalId).toBe(HEALTH_CENTRE_ID);
      expect(jean.tickets.map((t) => t.number)).toEqual(['HC-001', 'OPD-010', 'LAB-001', 'CSH-001', 'PHA-001']);
      expect(jean.tickets.at(-1)?.status).toBe('CHECKED_IN');
    });

    it('records the Ready Check at the health centre, with the letter missing for the referral on its way', async () => {
      const sent = await prisma.referral.findFirstOrThrow({ where: { status: 'SENT' }, include: { journey: { include: { readyCheckItems: true } } } });
      const items = sent.journey.readyCheckItems;
      expect(items.every((i) => i.hospitalId === HEALTH_CENTRE_ID)).toBe(true);
      expect(readyCheckStatus(items, { hasReferral: true })).toEqual({ status: 'INCOMPLETE', missing: ['REFERRAL_LETTER'] });
      expect(sent.journey.status).toBe('REFERRED');
      expect(sent.reasonCategory).toBe('SPECIALIST_CONSULTATION');
    });

    it('returns the code of the referral on its way, the same on every run', async () => {
      const a = await seedDemo(prisma, { historyDays: 0, closeCheckAt: kigaliMorning() });
      const b = await seedDemo(prisma, { historyDays: 0, closeCheckAt: kigaliMorning() });
      expect(isValidJourneyCode(a.expectedReferralCode)).toBe(true);
      expect(b.expectedReferralCode).toBe(a.expectedReferralCode);
      await reseed(3);
    });

    it('lets health centre staff sign in, and numbers health centre tickets HC-', async () => {
      const reception = await as('csReception');
      const queue = await api.get('/api/queues/cs-dept-opd').set(reception);
      expect(queue.status, JSON.stringify(queue.body)).toBe(200);
      expect(JSON.stringify(queue.body)).toContain('HC-011');
      // The hospital's queue stays out of sight of the health centre.
      expect((await api.get('/api/queues/dept-opd').set(reception)).status).toBe(404);
    });
  });

  describe('walk-ins now start a journey', () => {
    it('creates an ACTIVE journey with a code, a token and a 14-day expiry, and closes it when done', async () => {
      const reg = await walkIn({ displayName: 'Aline' });
      const t = await prisma.ticket.findUniqueOrThrow({ where: { id: reg.ticket.id }, include: { journey: true } });
      expect(t.journey).toMatchObject({ status: 'ACTIVE', startHospitalId: HOSPITAL_ID, displayName: 'Aline', language: 'RW' });
      expect(isValidJourneyCode(t.journey.code)).toBe(true);
      expect(t.journey.token).toMatch(PUBLIC_TOKEN);
      expect(t.journey.expiresAt.getTime() - t.journey.lastActivityAt.getTime()).toBe(14 * DAY);

      // An EMERGENCY walk-in is called first; finishing it closes its journey.
      const e = await walkIn({ displayName: 'Kalisa', priority: 'EMERGENCY' });
      const doctor = await as('habimana');
      await api.post('/api/me/finish').set(doctor);
      const called = await api.post('/api/me/call-next').set(doctor);
      expect(called.body.called?.number, JSON.stringify(called.body)).toBe(e.ticket.number);
      expect((await api.post('/api/me/finish').set(doctor)).status).toBe(200);
      const closed = await prisma.ticket.findUniqueOrThrow({ where: { id: e.ticket.id }, include: { journey: true } });
      expect(closed.journey.status).toBe('CLOSED');
      expect(closed.journey.finishedAt).not.toBeNull();
    });
  });
});
