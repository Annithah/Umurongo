// Edge cases for pilot quality: empty queue, nobody on duty, closed department, a shared phone,
// a referral chain of three, simultaneous calls, and the daily counter at midnight.
import { beforeEach, describe, expect, it } from 'vitest';
import { kigaliToday } from '../src/time';
import { DEMO_PASSWORD } from '../src/seed-data';
import { api, as, bearer, describeDb, dept, prisma, reseed, walkIn } from './helpers';

const OPD_DOCTORS = ['staff-uwase', 'staff-habimana', 'staff-mukamana', 'staff-niyonzima', 'staff-nshimiyimana'];

/** Empties the OPD line and finishes the two patients in consultation, so a test starts clean. */
async function emptyOpd() {
  const opd = await dept('OPD');
  await prisma.ticket.updateMany({ where: { departmentId: opd.id, status: { in: ['WAITING', 'CHECKED_IN', 'CALLED', 'IN_CONSULTATION'] } }, data: { status: 'CANCELLED', finishedAt: new Date() } });
  return opd;
}

async function signIn(email: string) {
  const res = await api.post('/api/auth/login').send({ email, password: DEMO_PASSWORD });
  expect(res.status).toBe(200);
  return bearer(res.body.token);
}

describeDb('edge cases', () => {
  beforeEach(() => reseed());

  describe('empty queue', () => {
    it('answers "No one is waiting" and every screen still works', async () => {
      const opd = await emptyOpd();
      const doctor = await as('uwase');
      const call = await api.post('/api/me/call-next').set(doctor);
      expect(call.status).toBe(404);
      expect(call.body.error).toBe('No one is waiting');

      const mine = await api.get('/api/me/queue').set(doctor);
      expect(mine.status).toBe(200);
      expect(mine.body).toMatchObject({ current: null, queue: [] });
      const board = await api.get(`/api/queues/${opd.id}`).set(await as('reception'));
      expect(board.body).toMatchObject({ waiting: [], serving: [] });
      const summary = (await api.get('/api/departments').set(doctor)).body.find((d: { id: string }) => d.id === opd.id);
      expect(summary.waitingCount).toBe(0);
      expect((await api.get('/api/public/tv/dh-demo')).status).toBe(200);
      expect((await api.post('/api/me/finish').set(doctor)).status).toBe(409);

      // The first patient into an empty line has nobody ahead.
      const first = await walkIn({ displayName: 'Aline' });
      expect(first.peopleAhead).toBe(0);
      expect(first.estimateMinutes).not.toBeNull();
    });
  });

  describe('all doctors off duty', () => {
    it('still registers, shows no estimate and tells the patient no doctor is available', async () => {
      const reception = await as('reception');
      for (const id of OPD_DOCTORS) {
        const res = await api.patch(`/api/staff/${id}/status`).set(reception).send({ status: 'OFF_DUTY' });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
      }
      const opd = await dept('OPD');
      const summary = (await api.get('/api/departments').set(reception)).body.find((d: { id: string }) => d.id === opd.id);
      expect(summary).toMatchObject({ availableStaff: 0, estimateMinutes: null });

      const reg = await walkIn({ displayName: 'Aline', phone: '0788 123 456', language: 'RW' });
      expect(reg.estimateMinutes).toBeNull();
      const joined = await prisma.smsMessage.findFirstOrThrow({ where: { ticketId: reg.ticket.id, template: 'JOURNEY_STARTED' } });
      expect(joined.body).toContain('nta muganga uhari ubu');
      const page = await api.get(`/api/public/tickets/${reg.ticket.publicToken}`).redirects(1);
      expect(page.body).toMatchObject({ estimateMinutes: null, staff: { available: 0, onDuty: 0 } });
    });
  });

  describe('department closed', () => {
    it('refuses new walk-ins and referrals but lets staff finish the people already waiting', async () => {
      const opd = await dept('OPD');
      const lab = await dept('LAB');
      await prisma.department.update({ where: { id: lab.id }, data: { isOpen: false } });

      // Dr. Uwase has OPD-018 in consultation: a referral to the closed lab is refused and changes nothing.
      const doctor = await as('uwase');
      const refer = await api.post('/api/me/refer').set(doctor).send({ departmentId: lab.id });
      expect(refer.status).toBe(409);
      expect(refer.body.error).toMatch(/closed/);
      const current = await prisma.ticket.findFirstOrThrow({ where: { number: 'OPD-018' } });
      expect(current.status).toBe('IN_CONSULTATION');
      expect(await prisma.ticket.count({ where: { parentTicketId: current.id } })).toBe(0);

      await prisma.department.update({ where: { id: opd.id }, data: { isOpen: false } });
      const walk = await api.post('/api/walk-ins').set(await as('reception')).send({ departmentId: opd.id, displayName: 'Aline' });
      expect(walk.status).toBe(409);

      // Patients who were already in line are still served after closing the door.
      const call = await api.post('/api/me/call-next').set(doctor);
      expect(call.status, JSON.stringify(call.body)).toBe(200);
      expect(call.body.called.number).toBe('OPD-022');

      const page = await api.get('/api/public/tickets/' + (await prisma.ticket.findFirstOrThrow({ where: { number: 'OPD-020' } })).publicToken).redirects(1);
      expect(page.status).toBe(200);
    });
  });

  describe('duplicate phone', () => {
    it('lets two patients share one phone (a parent and a child), each with their own ticket and link', async () => {
      const a = await walkIn({ displayName: 'Aline', phone: '0788 123 456' });
      const b = await walkIn({ displayName: 'Kalisa', phone: '+250 788 123 456' });
      expect(a.ticket.phone).toBe('+250788123456');
      expect(b.ticket.phone).toBe('+250788123456');
      expect(a.ticket.number).not.toBe(b.ticket.number);
      expect(a.ticket.publicToken).not.toBe(b.ticket.publicToken);
      expect(b.peopleAhead).toBe(a.peopleAhead + 1);
      expect(await prisma.smsMessage.count({ where: { to: '+250788123456', template: 'JOURNEY_STARTED' } })).toBe(2);

      // Reception finds both by the phone number.
      const found = await api.get('/api/search').query({ q: '0788123456' }).set(await as('reception'));
      expect(found.body.map((t: { number: string }) => t.number).sort()).toEqual([a.ticket.number, b.ticket.number].sort());

      // Each patient page shows only its own ticket.
      const pageA = await api.get(`/api/public/tickets/${a.ticket.publicToken}`).redirects(1);
      expect(pageA.body.number).toBe(a.ticket.displayNumber); // the visit number patients see
      expect(JSON.stringify(pageA.body)).not.toContain('Kalisa');
    });
  });

  describe('referral chain of three', () => {
    it('links OPD -> LAB -> CSH -> PHA in one visit, and closes the visit only at the end', async () => {
      const reg = await walkIn({ displayName: 'Aline', phone: '0788 123 456', priority: 'EMERGENCY' });
      const steps: { who: 'uwase' | 'lab' | 'cashier' | 'pharmacy'; to: string | null }[] = [
        { who: 'uwase', to: 'LAB' },
        { who: 'lab', to: 'CSH' },
        { who: 'cashier', to: 'PHA' },
        { who: 'pharmacy', to: null },
      ];
      const chain: string[] = [reg.ticket.id];
      for (const step of steps) {
        const h = await as(step.who);
        await api.post('/api/me/finish').set(h); // whoever was in consultation
        const call = await api.post('/api/me/call-next').set(h);
        expect(call.status, JSON.stringify(call.body)).toBe(200);
        expect(call.body.called.id).toBe(chain.at(-1)); // emergency priority is kept along the chain
        expect((await api.post('/api/me/start').set(h)).status).toBe(200);
        if (step.to) {
          const res = await api.post('/api/me/refer').set(h).send({ departmentId: (await dept(step.to)).id });
          expect(res.status, JSON.stringify(res.body)).toBe(200);
          chain.push(res.body.referredTo.id);
          const visit = await prisma.journey.findFirstOrThrow({ where: { tickets: { some: { id: chain[0] } } } });
          expect(visit.finishedAt).toBeNull();
        } else {
          expect((await api.post('/api/me/finish').set(h)).status).toBe(200);
        }
      }

      const tickets = await Promise.all(chain.map((id) => prisma.ticket.findUniqueOrThrow({ where: { id }, include: { department: true } })));
      expect(tickets.map((t) => t.department.code)).toEqual(['OPD', 'LAB', 'CSH', 'PHA']);
      expect(tickets.map((t) => t.status)).toEqual(['REFERRED', 'REFERRED', 'REFERRED', 'DONE']);
      expect(new Set(tickets.map((t) => t.journeyId)).size).toBe(1);
      for (let i = 1; i < tickets.length; i++) expect(tickets[i].parentTicketId).toBe(tickets[i - 1].id);
      expect(tickets.every((t) => t.priority === 'EMERGENCY')).toBe(true);
      // One phone number for the whole journey, on the journey.
      expect((await prisma.journey.findUniqueOrThrow({ where: { id: tickets[0].journeyId } })).phone).toBe('+250788123456');

      // The first link still leads the patient on: each page points to the next ticket.
      for (let i = 0; i < tickets.length - 1; i++) {
        const page = await api.get(`/api/public/tickets/${tickets[i].publicToken}`).redirects(1);
        expect(page.body.nextTicket.number).toBe(String(tickets[i + 1].visitNumber)); // the same visit number all along
      }
      const visit = await prisma.journey.findUniqueOrThrow({ where: { id: tickets[0].journeyId } });
      expect(visit.finishedAt).not.toBeNull();
      expect(await prisma.smsMessage.count({ where: { ticket: { journeyId: visit.id }, template: 'FEEDBACK' } })).toBe(1);
    });
  });

  describe('simultaneous calls (transaction with a department row lock)', () => {
    it('gives the last waiting patient to exactly one of two clinicians', async () => {
      await emptyOpd();
      const only = await walkIn({ displayName: 'Aline' });
      const [a, b] = await Promise.all([api.post('/api/me/call-next').set(await as('uwase')), api.post('/api/me/call-next').set(await as('habimana'))]);
      expect([a.status, b.status].sort()).toEqual([200, 404]);
      const t = await prisma.ticket.findUniqueOrThrow({ where: { id: only.ticket.id } });
      expect(t.status).toBe('CALLED');
      expect(await prisma.auditLog.count({ where: { ticketId: t.id, action: 'CALLED' } })).toBe(1);
      expect(await prisma.callLog.count({ where: { ticketNumber: String(t.visitNumber) } })).toBe(1);
    });

    it('never calls two patients for one clinician who double-clicks', async () => {
      const doctor = await as('uwase');
      await api.post('/api/me/finish').set(doctor);
      const results = await Promise.all(Array.from({ length: 5 }, () => api.post('/api/me/call-next').set(doctor)));
      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
      expect(await prisma.ticket.count({ where: { staffId: 'staff-uwase', status: 'CALLED' } })).toBe(1);
    });

    it('gives three clinicians calling at once three different patients, in queue order', async () => {
      const doctors = [await as('uwase'), await as('habimana'), await signIn('grace@dh.demo')];
      await Promise.all(doctors.map((d) => api.post('/api/me/finish').set(d)));
      const results = await Promise.all(doctors.map((d) => api.post('/api/me/call-next').set(d)));
      expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(results.map((r) => r.body.called.number).sort()).toEqual(['OPD-020', 'OPD-021', 'OPD-022']);
    });

    it('finishes a patient once when finish is clicked twice', async () => {
      const doctor = await as('uwase');
      const results = await Promise.all([api.post('/api/me/finish').set(doctor), api.post('/api/me/finish').set(doctor)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const t = await prisma.ticket.findFirstOrThrow({ where: { number: 'OPD-018' } });
      expect(await prisma.auditLog.count({ where: { ticketId: t.id, action: 'FINISHED' } })).toBe(1);
    });
  });

  describe('daily counter', () => {
    it('uses the Kigali date: the day changes at 22:00 UTC', () => {
      expect(kigaliToday(new Date('2026-11-19T21:59:59.999Z')).toISOString().slice(0, 10)).toBe('2026-11-19');
      expect(kigaliToday(new Date('2026-11-19T22:00:00.000Z')).toISOString().slice(0, 10)).toBe('2026-11-20');
      expect(kigaliToday(new Date('2026-12-31T22:30:00.000Z')).toISOString().slice(0, 10)).toBe('2027-01-01');
    });

    it('restarts at 001 on the first ticket of a new day, and only then', async () => {
      const opd = await dept('OPD');
      const yesterday = new Date(kigaliToday().getTime() - 86_400_000);
      await prisma.department.update({ where: { id: opd.id }, data: { dailyCounter: 57, counterDate: yesterday } });
      expect((await walkIn({ displayName: 'Aline' })).ticket.number).toBe('OPD-001');
      expect((await walkIn({ displayName: 'Kalisa' })).ticket.number).toBe('OPD-002');
      const d = await prisma.department.findUniqueOrThrow({ where: { id: opd.id } });
      expect(d.counterDate?.toISOString().slice(0, 10)).toBe(kigaliToday().toISOString().slice(0, 10));

      // Same day: the counter carries on.
      await prisma.department.update({ where: { id: opd.id }, data: { dailyCounter: 57 } });
      expect((await walkIn({ displayName: 'Eric' })).ticket.number).toBe('OPD-058');
    });

    it('never gives two simultaneous registrations the same number', async () => {
      const opd = await dept('OPD');
      const reception = await as('reception');
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) => api.post('/api/walk-ins').set(reception).send({ departmentId: opd.id, displayName: `${"ABCDEF"[i]}. K.` })),
      );
      expect(results.map((r) => r.status), JSON.stringify(results.map((r) => r.body.error))).toEqual(Array(6).fill(201));
      expect(new Set(results.map((r) => r.body.ticket.number)).size).toBe(6);
    });
  });
});
