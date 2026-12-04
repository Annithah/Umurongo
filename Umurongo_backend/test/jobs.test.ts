// Background jobs: data retention and daily close, run logging and the job lock.
import { beforeEach, describe, expect, it } from 'vitest';
import { clockToMinutes, kigaliDate } from '@umurongo/shared';
import { dailyClose, retention, runJob } from '../src/jobs/jobs';
import { withJobLock } from '../src/jobs/scheduler';
import { HEALTH_CENTRE_ID, HOSPITAL_ID } from '../src/seed-data';
import { api, as, describeDb, kigaliMorning, prisma, reseed, walkIn } from './helpers';

const DAY = 86_400_000;
/** A moment today in Kigali at the given clock time. */
const kigaliAt = (clock: string) => new Date(new Date(`${kigaliDate()}T00:00:00Z`).getTime() - 2 * 3600_000 + clockToMinutes(clock) * 60_000);

describeDb('jobs', () => {
  beforeEach(() => reseed());

  describe('retention', () => {
    // Fixed clock: every timestamp below is set relative to NOW, and NOW is passed to the job.
    const NOW = kigaliMorning();
    const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
    /** A journey (started by a walk-in with a phone) set to a given state on the fixed clock. */
    async function journeyWithPhone(name: string, phone: string, state: { status: 'ACTIVE' | 'CLOSED'; finishedDaysAgo?: number; lastActivityDaysAgo: number }) {
      const reg = await walkIn({ displayName: name, phone });
      const t = await prisma.ticket.findUniqueOrThrow({ where: { id: reg.ticket.id } });
      await prisma.journey.update({
        where: { id: t.journeyId },
        data: {
          status: state.status,
          startedAt: ago(state.lastActivityDaysAgo + 1),
          finishedAt: state.finishedDaysAgo === undefined ? null : ago(state.finishedDaysAgo),
          lastActivityAt: ago(state.lastActivityDaysAgo),
          expiresAt: ago(state.lastActivityDaysAgo - 14),
        },
      });
      return { ticket: t, journeyId: t.journeyId };
    }

    it('removes a journey phone 30 days after the journey closes or expires, and keeps it while the journey is open', async () => {
      const closedLongAgo = await journeyWithPhone('Aline', '0788123456', { status: 'CLOSED', finishedDaysAgo: 31, lastActivityDaysAgo: 31 });
      const closedRecently = await journeyWithPhone('Eric', '0722000111', { status: 'CLOSED', finishedDaysAgo: 29, lastActivityDaysAgo: 29 });
      // Started 40 days ago but still open (last activity yesterday): the number stays.
      const longButOpen = await journeyWithPhone('Joy', '0733000222', { status: 'ACTIVE', lastActivityDaysAgo: 1 });
      // Never closed, expired 31 days ago (last activity 45 days ago): the number goes.
      const expiredLongAgo = await journeyWithPhone('Moses', '0788999000', { status: 'ACTIVE', lastActivityDaysAgo: 45 });
      await prisma.journey.update({ where: { id: longButOpen.journeyId }, data: { startedAt: ago(40) } });
      await prisma.smsMessage.updateMany({ where: { ticketId: closedLongAgo.ticket.id }, data: { createdAt: ago(31) } });
      await prisma.inboundSms.create({ data: { from: '+250788123456', text: '1', receivedAt: ago(40) } });

      const result = await runJob('retention', () => retention(NOW));
      expect(result).toMatchObject({ ok: true, summary: { journeys: 2, smsMessages: 1, inboundSms: 1 } });

      const phoneOf = async (j: { journeyId: string }) => prisma.journey.findUniqueOrThrow({ where: { id: j.journeyId } });
      const removed = await phoneOf(closedLongAgo);
      expect(removed.phone).toBeNull();
      expect(removed.phoneRemovedAt).toEqual(NOW);
      expect(removed.code).toBeTruthy(); // the journey itself stays for analytics
      expect((await prisma.ticket.findUniqueOrThrow({ where: { id: closedLongAgo.ticket.id } })).number).toBe(closedLongAgo.ticket.number);
      expect((await phoneOf(expiredLongAgo)).phone).toBeNull();
      expect((await phoneOf(closedRecently)).phone).toBe('+250722000111');
      expect((await phoneOf(longButOpen)).phone).toBe('+250733000222');
      expect(await prisma.smsMessage.count({ where: { ticketId: closedLongAgo.ticket.id, to: { not: null } } })).toBe(0);
      expect(await prisma.inboundSms.count({ where: { from: { not: null } } })).toBe(0);

      // The run is logged, and the audit log says what was removed.
      const run = await prisma.jobRun.findFirstOrThrow({ where: { job: 'retention' } });
      expect(run).toMatchObject({ ok: true, summary: { journeys: 2, smsMessages: 1, inboundSms: 1 } });
      // One audit row per facility that had something to remove; together they add up to the run.
      const rows = await prisma.auditLog.findMany({ where: { action: 'RETENTION_RUN' } });
      expect(rows.length).toBeGreaterThanOrEqual(1);
      const total = (k: string) => rows.reduce((n, r) => n + ((r.detail as Record<string, number>)[k] ?? 0), 0);
      expect({ journeys: total('journeys'), smsMessages: total('smsMessages'), inboundSms: total('inboundSms') }).toEqual({ journeys: 2, smsMessages: 1, inboundSms: 1 });

      // Running again finds nothing new; a day later the recently closed one is past 30 days too.
      expect((await retention(NOW)).journeys).toBe(0);
      expect((await retention(new Date(NOW.getTime() + 2 * DAY))).journeys).toBe(1);
      expect((await phoneOf(closedRecently)).phone).toBeNull();
    });

    it('respects a facility retention period set by the admin', async () => {
      await journeyWithPhone('Joy', '0733000222', { status: 'CLOSED', finishedDaysAgo: 10, lastActivityDaysAgo: 10 });
      expect((await retention(NOW)).journeys).toBe(0);
      await prisma.hospital.update({ where: { id: 'dh-demo' }, data: { retentionDays: 7 } });
      expect((await retention(NOW)).journeys).toBe(1);
    });

    it('logs a failed run', async () => {
      const r = await runJob('retention', async () => {
        throw new Error('disk full');
      });
      expect(r).toEqual({ ok: false, error: 'disk full' });
      expect(await prisma.jobRun.findFirstOrThrow({ where: { ok: false } })).toMatchObject({ job: 'retention', error: 'disk full' });
    });
  });

  describe('daily close', () => {
    it('closes waiting tickets at closing time, sends the next opening time, once a day', async () => {
      const reg = await walkIn({ displayName: 'Aline', phone: '0788123456', language: 'EN' });
      // Before closing time: nothing happens.
      expect((await dailyClose(kigaliAt('18:59'))).closed).toEqual([]);

      const evening = kigaliAt('19:05');
      const r = await dailyClose(evening);
      const opd = r.closed.find((c) => c.hospitalId === HOSPITAL_ID && c.department === 'OPD');
      expect(opd?.tickets).toBe(5); // 020-023 and the new walk-in; 018 and 019 are in consultation
      expect(r.closed.find((c) => c.department === 'MAT')).toBeUndefined(); // open 24 hours
      // The health centre closes its own queue too: HC-008 (called) and HC-009 to HC-011 (waiting).
      expect(r.closed.find((c) => c.hospitalId === HEALTH_CENTRE_ID && c.department === 'OPD')?.tickets).toBe(4);

      const t = await prisma.ticket.findUniqueOrThrow({ where: { id: reg.ticket.id } });
      expect(t.status).toBe('CLOSED');
      expect((await prisma.ticket.findFirstOrThrow({ where: { number: 'OPD-018', hospitalId: HOSPITAL_ID } })).status).toBe('IN_CONSULTATION');
      const sms = await prisma.smsMessage.findFirstOrThrow({ where: { ticketId: t.id, template: 'DAY_CLOSED' } });
      expect(sms.body).toBe(`Umurongo: General consultation has closed for today and ticket ${t.visitNumber} has ended. We open again tomorrow at 07:00.`);

      const page = await api.get(`/api/public/tickets/${t.publicToken}`).redirects(1);
      expect(page.body.status).toBe('CLOSED');

      // Second run the same evening does nothing.
      expect((await dailyClose(kigaliAt('19:30'))).closed).toEqual([]);
      expect(await prisma.auditLog.count({ where: { action: 'DAY_CLOSED', ticketId: t.id } })).toBe(1);
    });

    it('can be run by an admin from the jobs screen', async () => {
      const res = await api.post('/api/admin/jobs/retention/run').set(await as('admin'));
      expect(res.body).toMatchObject({ ok: true });
      const runs = await api.get('/api/admin/jobs').set(await as('admin'));
      expect(runs.body[0]).toMatchObject({ job: 'retention', ok: true });
    });
  });

  describe('job lock', () => {
    it('lets only one process run a job at a time', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const first = withJobLock('retention', async () => {
        await gate;
        return 'first';
      });
      await new Promise((r) => setTimeout(r, 200)); // let the first take the lock
      const second = await withJobLock('retention', async () => 'second');
      release();
      expect(second).toBeNull();
      expect(await first).toBe('first');
      expect(await withJobLock('retention', async () => 'third')).toBe('third');
    });
  });
});
