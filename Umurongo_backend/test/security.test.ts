// Security: tenant isolation (hospital A never reads or changes hospital B), headers and tokens.
// See SECURITY.md for the review these tests back up.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { env } from '../src/env';
import { dailyClose } from '../src/jobs/jobs';
import { api, as, bearer, describeDb, dept, prisma, reseed, walkIn } from './helpers';

const PASSWORD = 'other-hospital-pass';
const OTHER = 'other';

/** A second hospital with its own admin, reception and doctor, next to the demo facilities. */
async function seedOtherHospital() {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);
  await prisma.hospital.create({ data: { id: OTHER, name: 'Other Hospital', district: 'Gasabo', address: 'Gasabo', smsSenderId: 'OTHER' } });
  await prisma.department.create({
    data: { id: 'dept-oth-opd', hospitalId: OTHER, code: 'OPD', kind: 'CONSULTATION', nameEn: 'Consultation', nameRw: 'Isuzumwa', prefix: 'OTH', closesAt: '00:01', opensAt: '00:00' },
  });
  const room = await prisma.room.create({ data: { hospitalId: OTHER, name: 'Room 1', departmentId: 'dept-oth-opd' } });
  for (const [key, role] of [['admin', 'HOSPITAL_ADMIN'], ['reception', 'RECEPTIONIST'], ['doctor', 'CLINICIAN']] as const) {
    await prisma.staff.create({
      data: {
        id: `oth-${key}`,
        hospitalId: OTHER,
        fullName: `Other ${key}`,
        email: `${key}@other.test`,
        passwordHash,
        role,
        departmentId: role === 'CLINICIAN' ? 'dept-oth-opd' : null,
        roomId: role === 'CLINICIAN' ? room.id : null,
      },
    });
  }
}

async function otherAs(key: 'admin' | 'reception' | 'doctor') {
  const res = await api.post('/api/auth/login').send({ email: `${key}@other.test`, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return bearer(res.body.token);
}

describeDb('security', () => {
  beforeAll(async () => {
    await reseed();
    await seedOtherHospital();
  });
  // Leave the database as the demo expects it (one hospital): the demo reset refuses otherwise.
  afterAll(() => reseed());

  describe('hospital isolation', () => {
    it('never shows hospital A data to hospital B staff', async () => {
      const reception = await otherAs('reception');
      const admin = await otherAs('admin');
      const dhTicket = await walkIn({ displayName: 'Aline', phone: '0788 123 456' });

      const depts = await api.get('/api/departments').set(reception);
      expect(depts.body.map((d: { id: string }) => d.id)).toEqual(['dept-oth-opd']);
      const staff = await api.get('/api/staff').set(reception);
      expect(staff.body.every((s: { id: string }) => s.id.startsWith('oth-'))).toBe(true);
      expect((await api.get('/api/queues/dept-opd').set(reception)).status).toBe(404);
      expect((await api.get(`/api/tickets/${dhTicket.ticket.id}`).set(reception)).status).toBe(404);
      expect((await api.get('/api/search').query({ q: 'OPD' }).set(reception)).body).toEqual([]);
      expect((await api.get('/api/search').query({ q: '0788123456' }).set(reception)).body).toEqual([]);

      const audit = await api.get('/api/admin/audit').set(admin);
      expect(JSON.stringify(audit.body)).not.toContain(dhTicket.ticket.number);
      const sms = await api.get('/api/admin/sms').set(admin);
      expect(JSON.stringify(sms.body)).not.toContain(dhTicket.ticket.number);
      const analytics = await api.get('/api/admin/analytics').query({ departmentId: 'dept-opd' }).set(admin);
      expect(analytics.status).toBe(200);
      expect(JSON.stringify(analytics.body)).not.toMatch(/OPD-0\d\d/);
      const settings = await api.get('/api/admin/settings').set(admin);
      expect(settings.body.id).toBe(OTHER);
      const rooms = await api.get('/api/admin/rooms').set(admin);
      expect(JSON.stringify(rooms.body)).not.toContain('Room 3');
    });

    it('never lets hospital B staff change hospital A records', async () => {
      const reception = await otherAs('reception');
      const admin = await otherAs('admin');
      const t = await walkIn({ displayName: 'Kalisa' });
      const id = t.ticket.id;
      const room = await prisma.room.findFirstOrThrow({ where: { hospitalId: 'dh-demo' } });
      const tries = [
        api.post('/api/walk-ins').set(reception).send({ departmentId: 'dept-opd', displayName: 'Aline' }),
        api.post(`/api/tickets/${id}/cancel`).set(reception).send({ reason: 'test' }),
        api.post(`/api/tickets/${id}/priority`).set(reception).send({ priority: 'EMERGENCY', reason: 'test' }),
        api.post(`/api/tickets/${id}/reorder`).set(reception).send({ direction: 'UP', reason: 'test' }),
        api.post(`/api/tickets/${id}/no-show`).set(reception),
        api.post(`/api/tickets/${id}/call-again`).set(reception),
        api.patch('/api/staff/staff-uwase/status').set(reception).send({ status: 'OFF_DUTY' }),
        api.put('/api/admin/departments/dept-opd').set(admin).send({ code: 'OPD', nameEn: 'Hacked', nameRw: 'Hacked', kind: 'CONSULTATION', prefix: 'OPD' }),
        api.put(`/api/admin/rooms/${room.id}`).set(admin).send({ name: 'Hacked', departmentId: null, active: true }),
        api.put('/api/admin/staff/staff-uwase').set(admin).send({ fullName: 'Hacked', email: 'claudine@dh.demo', role: 'CLINICIAN', departmentId: null, roomId: null, title: '', active: false }),
        api.post('/api/admin/staff/staff-uwase/invite').set(admin),
      ];
      for (const [i, res] of (await Promise.all(tries)).entries()) {
        expect([400, 404], `attempt ${i}: ${res.status} ${JSON.stringify(res.body)}`).toContain(res.status);
      }
      // Linking a new account to another hospital's department or room is refused too.
      const create = await api
        .post('/api/admin/staff')
        .set(admin)
        .send({ fullName: 'New Doctor', email: 'new@other.test', role: 'CLINICIAN', departmentId: 'dept-opd', roomId: room.id, title: '' });
      expect(create.status).toBe(400);

      const after = await prisma.ticket.findUniqueOrThrow({ where: { id } });
      expect(after).toMatchObject({ status: 'CHECKED_IN', priority: 'NORMAL' });
      expect(await prisma.staff.findUniqueOrThrow({ where: { id: 'staff-uwase' } })).toMatchObject({ active: true, fullName: 'Dr. Claudine Uwase' });
      expect((await dept('OPD')).nameEn).toBe('General consultation');
      expect(await prisma.auditLog.count({ where: { hospitalId: 'dh-demo', actorId: { startsWith: 'oth-' } } })).toBe(0);
    });

    it('refers only to departments of the same hospital', async () => {
      const doctor = await otherAs('doctor');
      const reception = await otherAs('reception');
      expect((await api.post('/api/walk-ins').set(reception).send({ departmentId: 'dept-oth-opd', displayName: 'Aline' })).status).toBe(201);
      expect((await api.post('/api/me/call-next').set(doctor)).status).toBe(200);
      const refer = await api.post('/api/me/refer').set(doctor).send({ departmentId: 'dept-lab' });
      expect(refer.status).toBe(404);
      expect(await prisma.ticket.count({ where: { departmentId: 'dept-lab', hospitalId: OTHER } })).toBe(0);
    });

    it('keeps the demo reset and manual jobs inside the caller\'s hospital', async () => {
      // With a real second hospital on the server, the demo reset (which wipes every table) is refused.
      const reset = await api.post('/api/dev/reset').set(await as('admin'));
      expect(reset.status).toBe(403);
      expect(await prisma.hospital.count()).toBe(3); // the two demo facilities and the other hospital

      // A daily close run for one hospital leaves the other alone, even when both are past closing time.
      const late = new Date(Date.now() + 36 * 3600_000);
      const waitingBefore = await prisma.ticket.count({ where: { hospitalId: 'dh-demo', status: 'CHECKED_IN' } });
      await dailyClose(late, OTHER);
      expect(await prisma.ticket.count({ where: { hospitalId: 'dh-demo', status: 'CHECKED_IN' } })).toBe(waitingBefore);
    });
  });

  describe('rate limits', () => {
    it('lets many patients behind one IP follow their pages, but stops one page being hammered', async () => {
      const { setRateLimitEnabled } = await import('../src/rate-limit');
      const tokens = (await prisma.ticket.findMany({ where: { hospitalId: 'dh-demo' }, select: { publicToken: true }, take: 40 })).map((t) => t.publicToken);
      setRateLimitEnabled(true);
      try {
        // 40 pages on the hospital Wi-Fi (one IP), each refetching 3 times: all answered.
        const shared = await Promise.all(tokens.flatMap((tk) => [1, 2, 3].map(() => api.get(`/api/public/tickets/${tk}`).redirects(1))));
        expect(shared.filter((r) => r.status !== 200)).toHaveLength(0);
        // One page asked 70 times in a minute: the limit (60 per page) answers 429 with Retry-After.
        const one = tokens[0];
        const burst = [];
        for (let i = 0; i < 70; i++) burst.push((await api.get(`/api/public/tickets/${one}`).redirects(1)).status);
        expect(burst.filter((s) => s === 429).length).toBeGreaterThan(0);
        expect((await api.get(`/api/public/tickets/${one}`).redirects(1)).headers['retry-after']).toBeDefined();
      } finally {
        setRateLimitEnabled(false);
      }
    });
  });

  describe('tokens', () => {
    it('refuses unsigned, wrongly signed and wrong-algorithm tokens', async () => {
      const claims = { kind: 'staff', staffId: 'staff-admin', role: 'HOSPITAL_ADMIN', hospitalId: 'dh-demo' };
      const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const unsigned = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.`;
      const wrongKey = jwt.sign(claims, 'not-the-real-secret-at-all', { algorithm: 'HS256' });
      const otherAlg = jwt.sign(claims, env.JWT_SECRET, { algorithm: 'HS512' });
      const expired = jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 10 }, env.JWT_SECRET, { algorithm: 'HS256' });
      for (const token of [unsigned, wrongKey, otherAlg, expired, 'garbage']) {
        expect((await api.get('/api/staff/me').set(bearer(token))).status).toBe(401);
      }
      const real = jwt.sign(claims, env.JWT_SECRET, { algorithm: 'HS256' });
      expect((await api.get('/api/staff/me').set(bearer(real))).status).toBe(200);
    });
  });

  describe('headers', () => {
    it('sends security headers and never caches API answers', async () => {
      const res = await api.get('/api/health');
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers['content-security-policy']).toBe("default-src 'none';frame-ancestors 'none'");
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(res.headers['strict-transport-security']).toMatch(/max-age=15552000/);
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('answers CORS only for the configured web origin', async () => {
      const ok = await api.options('/api/auth/login').set('Origin', 'http://localhost:5173').set('Access-Control-Request-Method', 'POST');
      expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
      const evil = await api.options('/api/auth/login').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST');
      expect(evil.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('rejects oversized and malformed bodies cleanly', async () => {
      const big = await api.post('/api/auth/login').set('Content-Type', 'application/json').send(JSON.stringify({ email: 'a@b.c', password: 'x'.repeat(200_000) }));
      expect(big.status).toBe(413);
      const bad = await api.post('/api/auth/login').set('Content-Type', 'application/json').send('{"email":');
      expect(bad.status).toBe(400);
      expect(JSON.stringify(bad.body)).not.toMatch(/at .*\.ts/); // no stack traces
    });
  });
});
