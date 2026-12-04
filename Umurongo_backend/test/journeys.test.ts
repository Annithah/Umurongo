// Sprint 1 checkpoint C: journeys across facilities through the API.
// Health centre (Centre de Sante Demo) -> District Hospital Demo, same journey, same code.
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isValidJourneyCode } from '@umurongo/shared';
import { HEALTH_CENTRE_ID, HOSPITAL_ID } from '../src/seed-data';
import { PHONE_LIKE, api, as, describeDb, prisma, reseed, walkIn } from './helpers';

const HC_OPD = 'cs-dept-opd';
type Who = Parameters<typeof as>[0];

/** Calls next (starting everyone ahead) until the given ticket number is called. */
async function serveUntil(who: Who, number: string) {
  const h = await as(who);
  for (let i = 0; i < 8; i++) {
    const res = await api.post('/api/me/call-next').set(h);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    if (res.body.called.number === number) {
      expect((await api.post('/api/me/start').set(h)).status).toBe(200);
      return { h, ticketId: res.body.called.id as string };
    }
    await api.post('/api/me/start').set(h);
  }
  throw new Error(`${number} was never called`);
}

/** Starts a journey at the health centre and returns its parts. */
async function startAtHealthCentre(body: Record<string, unknown> = {}) {
  const res = await api.post('/api/journeys').set(await as('csReception')).send({ departmentId: HC_OPD, displayName: 'Aline', ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { code: string; token: string; patientUrl: string; ticket: { id: string; number: string; publicToken: string; phone: string | null; journeyCode: string }; readyCheck: { status: string; missing: string[] } };
}

const journeyOf = (token: string) => prisma.journey.findUniqueOrThrow({ where: { token }, include: { referrals: true, readyCheckItems: true, tickets: { orderBy: { joinedAt: 'asc' } } } });

/** The journey of the referral already on its way in the seed (Clementine, letter missing). */
const onItsWay = () => prisma.referral.findFirstOrThrow({ where: { status: 'SENT' }, include: { journey: true } });

describeDb('journeys API', () => {
  describe('full cross-facility journey', () => {
    beforeAll(() => reseed());

    it('health centre -> Ready Check -> consult -> refer -> expected -> lookup -> arrive -> hospital queue -> pharmacy -> closed', async () => {
      // 1. Health centre reception starts the journey and ticks the Ready Check.
      const start = await startAtHealthCentre({ phone: '0788 123 456', readyCheck: { ID_SHOWN: 'CONFIRMED', INSURANCE_CARD_SHOWN: 'CONFIRMED' } });
      expect(isValidJourneyCode(start.code)).toBe(true);
      expect(start.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(start.ticket).toMatchObject({ number: 'HC-012', phone: '+250788123456', journeyCode: start.code });
      expect(start.readyCheck).toMatchObject({ status: 'COMPLETE', missing: [] });
      expect(start.patientUrl).toBe(`https://umurongo.test/t/${start.token}`);
      const startedSms = await prisma.smsMessage.findFirstOrThrow({ where: { ticketId: start.ticket.id, template: 'JOURNEY_STARTED' } });
      expect(startedSms.body).toContain(start.code);
      expect(startedSms.body).toContain(start.patientUrl);
      expect(startedSms.body.length).toBeLessThanOrEqual(160);
      expect(await prisma.smsMessage.count({ where: { template: 'JOINED' } })).toBe(0);

      // 2. The nurse calls until it is Aline's turn (the pregnant priority patient first).
      const nurse = await serveUntil('csNurse', 'HC-012');

      // 3. A referral to another facility needs a reason category, never free text.
      const referPath = `/api/tickets/${nurse.ticketId}/referrals`;
      const noReason = await api.post(referPath).set(nurse.h).send({ toHospitalId: HOSPITAL_ID, toDepartmentId: 'dept-opd' });
      expect(noReason.status).toBe(400);
      const withNote = await api.post(referPath).set(nurse.h).send({ toHospitalId: HOSPITAL_ID, toDepartmentId: 'dept-opd', reasonCategory: 'OTHER', note: 'chest pain' });
      expect(withNote.status).toBe(400);
      const refer = await api.post(referPath).set(nurse.h).send({ toHospitalId: HOSPITAL_ID, toDepartmentId: 'dept-opd', reasonCategory: 'SPECIALIST_CONSULTATION' });
      expect(refer.status, JSON.stringify(refer.body)).toBe(201);
      expect(refer.body.referral).toMatchObject({ status: 'SENT', reasonCategory: 'SPECIALIST_CONSULTATION', from: { id: HEALTH_CENTRE_ID }, to: { id: HOSPITAL_ID, name: 'District Hospital Demo' } });
      expect(refer.body.current).toBeNull();
      expect(JSON.stringify(refer.body)).not.toMatch(PHONE_LIKE);
      let journey = await journeyOf(start.token);
      expect(journey.status).toBe('REFERRED');
      expect(journey.tickets[0].status).toBe('REFERRED');
      const referredSms = await prisma.smsMessage.findFirstOrThrow({ where: { ticketId: start.ticket.id, template: 'REFERRED' } });
      expect(referredSms.body).toContain(start.code);
      expect(referredSms.body).toContain('District Hospital Demo');
      expect(referredSms.body.length).toBeLessThanOrEqual(160);
      expect(await prisma.auditLog.count({ where: { action: 'REFERRAL_SENT', ticketId: start.ticket.id } })).toBe(1);
      // Referring again from a ticket that is no longer being served is refused.
      expect((await api.post(referPath).set(nurse.h).send({ toHospitalId: HOSPITAL_ID, toDepartmentId: 'dept-opd', reasonCategory: 'LAB_TEST' })).status).toBe(409);

      // The patient page shows the referral on its way.
      const onTheWay = await api.get(`/api/public/journeys/${start.token}`);
      expect(onTheWay.status).toBe(200);
      expect(onTheWay.body).toMatchObject({ code: start.code, journeyStatus: 'REFERRED', status: 'REFERRED', number: '12', referral: { status: 'SENT', to: { name: 'District Hospital Demo' } } });

      // The health centre marks the referral letter as missing (it may change anything there).
      const hcCheck = await api.put(`/api/journeys/${journey.id}/ready-check`).set(await as('csReception')).send({ REFERRAL_LETTER: 'MISSING' });
      expect(hcCheck.status, JSON.stringify(hcCheck.body)).toBe(200);
      expect(hcCheck.body.readyCheck).toMatchObject({ status: 'INCOMPLETE', missing: ['REFERRAL_LETTER'] });

      // 4. Hospital reception sees it in "Expected referrals today", without a phone number.
      const hospitalReception = await as('reception');
      const incoming = await api.get('/api/referrals/incoming?date=today').set(hospitalReception);
      expect(incoming.status).toBe(200);
      const row = incoming.body.find((r: { code: string }) => r.code === start.code);
      expect(row).toMatchObject({ displayName: 'Aline', journeyStatus: 'REFERRED', referral: { status: 'SENT', toDepartment: { code: 'OPD' } }, readyCheck: { status: 'INCOMPLETE', missing: ['REFERRAL_LETTER'] }, arrivalTicketNumber: null });
      expect(JSON.stringify(incoming.body)).not.toMatch(PHONE_LIKE);

      // 5. Reception types the code the way people do: lowercase, no dashes.
      const typed = start.code.toLowerCase().replace(/-/g, ' ');
      const lookup = await api.get('/api/journeys/lookup').query({ code: typed }).set(hospitalReception);
      expect(lookup.status, JSON.stringify(lookup.body)).toBe(200);
      expect(lookup.body).toMatchObject({ code: start.code, status: 'REFERRED', atStartFacility: false, canArrive: true, startFacility: { id: HEALTH_CENTRE_ID } });
      expect(lookup.body.timeline.map((t: { number: string }) => t.number)).toEqual(['HC-012']);
      expect(JSON.stringify(lookup.body)).not.toMatch(PHONE_LIKE);
      expect(lookup.body).not.toHaveProperty('phone');

      // The receiving facility may confirm the letter it now sees (MISSING -> CONFIRMED), audited.
      const letter = await api.put(`/api/journeys/${journey.id}/ready-check`).set(hospitalReception).send({ REFERRAL_LETTER: 'CONFIRMED' });
      expect(letter.status, JSON.stringify(letter.body)).toBe(200);
      expect(letter.body.changes).toEqual([{ item: 'REFERRAL_LETTER', result: 'CONFIRMED', outcome: 'UPDATED' }]);
      expect(letter.body.readyCheck.status).toBe('COMPLETE');
      const checkAudit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'READY_CHECK_UPDATED', hospitalId: HOSPITAL_ID, entityId: journey.id } });
      expect(checkAudit.detail).toMatchObject({ item: 'REFERRAL_LETTER', from: 'MISSING', to: 'CONFIRMED', atStartFacility: false });

      // 6. Arrival: no new registration, no new Ready Check. The patient joins the OPD queue.
      const itemsBefore = await prisma.readyCheckItem.count({ where: { journeyId: journey.id } });
      const arrive = await api.post(`/api/journeys/${journey.id}/arrive`).set(hospitalReception);
      expect(arrive.status, JSON.stringify(arrive.body)).toBe(201);
      expect(arrive.body.referral).toMatchObject({ status: 'ARRIVED' });
      expect(arrive.body.ticket).toMatchObject({ number: 'OPD-024', channel: 'REFERRAL', journeyCode: start.code, status: 'CHECKED_IN' });
      expect(arrive.body.peopleAhead).toBe(4); // joins by arrival time (referralPriority NONE)
      expect(await prisma.readyCheckItem.count({ where: { journeyId: journey.id } })).toBe(itemsBefore);
      expect((await api.post(`/api/journeys/${journey.id}/arrive`).set(hospitalReception)).status).toBe(409);
      journey = await journeyOf(start.token);
      expect(journey.status).toBe('ACTIVE');
      expect(journey.tickets.at(-1)?.referralId).toBe(journey.referrals[0].id);
      expect(await prisma.auditLog.count({ where: { action: 'REFERRAL_ARRIVED', hospitalId: HOSPITAL_ID } })).toBe(1);
      const arrivedRow = (await api.get('/api/referrals/incoming').set(hospitalReception)).body.find((r: { code: string }) => r.code === start.code);
      expect(arrivedRow).toMatchObject({ referral: { status: 'ARRIVED' }, arrivalTicketNumber: 'OPD-024' });

      // 7. The hospital doctor calls next until OPD-024; the doctor never sees the phone number.
      const doctor = await serveUntil('uwase', 'OPD-024');
      const myQueue = await api.get('/api/me/queue').set(doctor.h);
      expect(myQueue.body.current).toMatchObject({ number: 'OPD-024', channel: 'REFERRAL' });
      expect(JSON.stringify(myQueue.body)).not.toMatch(PHONE_LIKE);

      // 8. Refer to the pharmacy inside the hospital (the same route, no facility: a next-step ticket).
      const toPharmacy = await api.post(`/api/tickets/${doctor.ticketId}/referrals`).set(doctor.h).send({ toDepartmentId: 'dept-pha' });
      expect(toPharmacy.status, JSON.stringify(toPharmacy.body)).toBe(201);
      expect(toPharmacy.body.referral).toBeNull();
      const pharmacyNumber = toPharmacy.body.referredTo.number;
      expect(pharmacyNumber).toMatch(/^PHA-/);
      const nextSms = await prisma.smsMessage.findFirstOrThrow({ where: { template: 'NEXT_STEP', ticket: { number: pharmacyNumber, hospitalId: HOSPITAL_ID } } });
      expect(nextSms.to).toBe('+250788123456'); // the same number, kept on the journey
      expect(nextSms.body).toContain(`/t/${start.token}`);

      // 9. The pharmacy finishes: the journey is closed and feedback is asked once.
      const pharmacist = await serveUntil('pharmacy', pharmacyNumber);
      expect((await api.post('/api/me/finish').set(pharmacist.h)).status).toBe(200);
      journey = await journeyOf(start.token);
      expect(journey.status).toBe('CLOSED');
      expect(journey.finishedAt).not.toBeNull();
      expect(journey.tickets.map((t) => t.number)).toEqual(['HC-012', 'OPD-024', pharmacyNumber]);
      expect(await prisma.smsMessage.count({ where: { ticket: { journeyId: journey.id }, template: 'FEEDBACK' } })).toBe(1);

      // 10. The patient page: one journey across both facilities, no phone number.
      const page = await api.get(`/api/public/journeys/${start.token}`);
      expect(page.status).toBe(200);
      // The patient sees the visit number at the hospital (21), not the internal PHA number.
      expect(page.body).toMatchObject({ code: start.code, journeyStatus: 'CLOSED', number: '21', status: 'DONE', referral: { status: 'ARRIVED' }, readyCheck: { status: 'COMPLETE' } });
      expect(page.body.facilities.map((f: { id: string }) => f.id)).toEqual([HEALTH_CENTRE_ID, HOSPITAL_ID]);
      expect(page.body.timeline.map((t: { number: string; hospitalName: string }) => `${t.hospitalName}: ${t.number}`)).toEqual([
        'Centre de Sante Demo: HC-012',
        'District Hospital Demo: OPD-024',
        `District Hospital Demo: ${pharmacyNumber}`,
      ]);
      expect(JSON.stringify(page.body)).not.toMatch(PHONE_LIKE);

      // The old printed ticket link still works: 308 to the journey route, showing that ticket.
      const old = await api.get(`/api/public/tickets/${start.ticket.publicToken}`);
      expect(old.status).toBe(308);
      expect(old.headers.location).toBe(`/api/public/journeys/${start.token}?ticket=${start.ticket.publicToken}`);
      const followed = await api.get(`/api/public/tickets/${start.ticket.publicToken}`).redirects(1);
      expect(followed.body).toMatchObject({ number: '12', status: 'REFERRED', code: start.code });
    });
  });

  describe('who can see a journey', () => {
    beforeEach(() => reseed());

    it('is "not found" at a facility the journey never started at or was referred to', async () => {
      // A journey that started at the hospital is invisible to the health centre, and the reverse.
      const atHospital = await walkIn({ displayName: 'Eric', phone: '0722000111' });
      const hospitalJourney = await prisma.journey.findFirstOrThrow({ where: { tickets: { some: { id: atHospital.ticket.id } } } });
      const csReception = await as('csReception');
      expect((await api.get('/api/journeys/lookup').query({ code: hospitalJourney.code }).set(csReception)).status).toBe(404);
      expect((await api.post(`/api/journeys/${hospitalJourney.id}/arrive`).set(csReception)).status).toBe(404);
      expect((await api.put(`/api/journeys/${hospitalJourney.id}/ready-check`).set(csReception).send({ ID_SHOWN: 'CONFIRMED' })).status).toBe(404);

      const hcOnly = await startAtHealthCentre({ displayName: 'Alain' });
      const reception = await as('reception');
      const notReferred = await prisma.journey.findUniqueOrThrow({ where: { token: hcOnly.token } });
      expect((await api.get('/api/journeys/lookup').query({ code: hcOnly.code }).set(reception)).status).toBe(404);
      expect((await api.post(`/api/journeys/${notReferred.id}/arrive`).set(reception)).status).toBe(404);

      // The facility where it started finds it.
      const own = await api.get('/api/journeys/lookup').query({ code: hcOnly.code }).set(csReception);
      expect(own.status).toBe(200);
      expect(own.body).toMatchObject({ atStartFacility: true, canArrive: false, status: 'ACTIVE' });
    });

    it('asks to check a code with a wrong character, and audits every lookup, found or not', async () => {
      const { journey } = await onItsWay();
      const reception = await as('reception');
      const wrong = journey.code.slice(0, -1) + (journey.code.endsWith('2') ? '3' : '2');
      const before = await prisma.auditLog.count({ where: { action: 'JOURNEY_LOOKUP' } });

      const bad = await api.get('/api/journeys/lookup').query({ code: wrong }).set(reception);
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatch(/check the code/i);
      expect((await api.get('/api/journeys/lookup').query({ code: 'hello' }).set(reception)).status).toBe(400);
      expect((await api.get('/api/journeys/lookup').query({ code: journey.code }).set(await as('csReception'))).status).toBe(200);
      expect((await api.get('/api/journeys/lookup').query({ code: journey.code }).set(reception)).status).toBe(200);

      const rows = await prisma.auditLog.findMany({ where: { action: 'JOURNEY_LOOKUP' } });
      expect(rows).toHaveLength(before + 4);
      const found = rows.slice(before).map((r) => (r.detail as { found: boolean }).found);
      expect(found.filter((f) => !f)).toHaveLength(2);
      expect(rows.filter((r) => r.hospitalId === HOSPITAL_ID && (r.detail as { found: boolean }).found)).toHaveLength(1);
      expect(JSON.stringify(rows.map((r) => r.detail))).not.toContain('hello'); // raw input is not stored
    });

    it('is for reception: clinicians and counters cannot look up, arrive or change the Ready Check', async () => {
      const { journey } = await onItsWay();
      for (const who of ['uwase', 'lab'] as const) {
        const h = await as(who);
        expect((await api.get('/api/journeys/lookup').query({ code: journey.code }).set(h)).status).toBe(403);
        expect((await api.post(`/api/journeys/${journey.id}/arrive`).set(h)).status).toBe(403);
        expect((await api.get('/api/referrals/incoming').set(h)).status).toBe(403);
        expect((await api.put(`/api/journeys/${journey.id}/ready-check`).set(h).send({ REFERRAL_LETTER: 'CONFIRMED' })).status).toBe(403);
      }
      expect((await api.post('/api/journeys').set(await as('csNurse')).send({ departmentId: HC_OPD, displayName: 'Aline' })).status).toBe(403);
      expect((await api.get('/api/journeys/lookup').query({ code: journey.code })).status).toBe(401);
    });
  });

  describe('code lookup rate limit', () => {
    beforeAll(() => reseed());

    it('answers 429 after 20 lookups a minute by one staff member', async () => {
      const { setRateLimitEnabled } = await import('../src/rate-limit');
      const { journey } = await onItsWay();
      const reception = await as('reception');
      setRateLimitEnabled(true);
      try {
        const statuses: number[] = [];
        for (let i = 0; i < 22; i++) statuses.push((await api.get('/api/journeys/lookup').query({ code: journey.code }).set(reception)).status);
        expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
        expect(statuses.slice(20)).toEqual([429, 429]);
        // Another staff member (another facility, same IP) is not blocked by the first one's limit.
        expect((await api.get('/api/journeys/lookup').query({ code: journey.code }).set(await as('csReception'))).status).toBe(200);
      } finally {
        setRateLimitEnabled(false);
      }
    });
  });

  describe('Ready Check at the receiving facility', () => {
    beforeEach(() => reseed());

    it('allows MISSING -> CONFIRMED only; CONFIRMED -> MISSING and new items get 409; the same result is "unchanged"', async () => {
      const { journey } = await onItsWay(); // ID and insurance confirmed, letter missing, at the health centre
      const reception = await as('reception');
      const path = `/api/journeys/${journey.id}/ready-check`;

      const down = await api.put(path).set(reception).send({ ID_SHOWN: 'MISSING' });
      expect(down.status).toBe(409);
      // Nothing is written when one item in the request is refused.
      const mixed = await api.put(path).set(reception).send({ REFERRAL_LETTER: 'CONFIRMED', INSURANCE_CARD_SHOWN: 'MISSING' });
      expect(mixed.status).toBe(409);
      expect((await prisma.readyCheckItem.findFirstOrThrow({ where: { journeyId: journey.id, item: 'REFERRAL_LETTER' } })).result).toBe('MISSING');
      expect(await prisma.auditLog.count({ where: { action: 'READY_CHECK_REFUSED', entityId: journey.id } })).toBe(2);

      const same = await api.put(path).set(reception).send({ ID_SHOWN: 'CONFIRMED' });
      expect(same.status).toBe(200);
      expect(same.body.changes).toEqual([{ item: 'ID_SHOWN', result: 'CONFIRMED', outcome: 'UNCHANGED' }]);

      const up = await api.put(path).set(reception).send({ REFERRAL_LETTER: 'CONFIRMED' });
      expect(up.status).toBe(200);
      expect(up.body.readyCheck).toMatchObject({ status: 'COMPLETE', missing: [] });
      const item = await prisma.readyCheckItem.findFirstOrThrow({ where: { journeyId: journey.id, item: 'REFERRAL_LETTER' } });
      expect(item).toMatchObject({ result: 'CONFIRMED', hospitalId: HOSPITAL_ID });
      expect(await prisma.auditLog.count({ where: { action: 'READY_CHECK_UPDATED', entityId: journey.id, hospitalId: HOSPITAL_ID } })).toBe(1);

      // And back to missing is refused at the hospital, but allowed where the journey started.
      expect((await api.put(path).set(reception).send({ REFERRAL_LETTER: 'MISSING' })).status).toBe(409);
      expect((await api.put(path).set(await as('csReception')).send({ REFERRAL_LETTER: 'MISSING' })).status).toBe(200);
    });

    it('accepts tick boxes only', async () => {
      const { journey } = await onItsWay();
      const csReception = await as('csReception');
      const path = `/api/journeys/${journey.id}/ready-check`;
      expect((await api.put(path).set(csReception).send({})).status).toBe(400);
      expect((await api.put(path).set(csReception).send({ ID_SHOWN: 'YES' })).status).toBe(400);
      expect((await api.put(path).set(csReception).send({ ID_SHOWN: 'CONFIRMED', idNumber: '1199080012345678' })).status).toBe(400);
      expect((await api.post('/api/journeys').set(csReception).send({ departmentId: HC_OPD, displayName: 'Aline', readyCheck: { CARD_PHOTO: 'CONFIRMED' } })).status).toBe(400);
    });
  });

  describe('expiry and refusals', () => {
    beforeEach(() => reseed());

    it('refuses a referral on an expired journey and marks it EXPIRED', async () => {
      // HC-007 is with the nurse now; its journey's code expired a moment ago.
      const t = await prisma.ticket.findFirstOrThrow({ where: { number: 'HC-007', hospitalId: HEALTH_CENTRE_ID } });
      await prisma.journey.update({ where: { id: t.journeyId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const res = await api.post(`/api/tickets/${t.id}/referrals`).set(await as('csNurse')).send({ toHospitalId: HOSPITAL_ID, toDepartmentId: 'dept-opd', reasonCategory: 'IMAGING' });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/expired/);
      expect((await prisma.journey.findUniqueOrThrow({ where: { id: t.journeyId } })).status).toBe('EXPIRED');
      expect(await prisma.referral.count({ where: { journeyId: t.journeyId } })).toBe(0);
      expect((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('IN_CONSULTATION');
    });

    it('marks an expired referral on lookup, and refuses the arrival', async () => {
      const { journey } = await onItsWay();
      await prisma.journey.update({ where: { id: journey.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const reception = await as('reception');
      const lookup = await api.get('/api/journeys/lookup').query({ code: journey.code }).set(reception);
      expect(lookup.status).toBe(200);
      expect(lookup.body).toMatchObject({ status: 'EXPIRED', canArrive: false, referral: { status: 'EXPIRED' } });
      expect((await api.post(`/api/journeys/${journey.id}/arrive`).set(reception)).status).toBe(409);
      expect((await api.get('/api/referrals/incoming').set(reception)).body.map((r: { code: string }) => r.code)).not.toContain(journey.code);
    });

    it('refers only the patient being served now, to an open department of a real facility', async () => {
      const nurse = await as('csNurse');
      const waiting = await prisma.ticket.findFirstOrThrow({ where: { number: 'HC-009', hospitalId: HEALTH_CENTRE_ID } });
      const body = { toHospitalId: HOSPITAL_ID, toDepartmentId: 'dept-opd', reasonCategory: 'LAB_TEST' };
      expect((await api.post(`/api/tickets/${waiting.id}/referrals`).set(nurse).send(body)).status).toBe(409);

      const current = await prisma.ticket.findFirstOrThrow({ where: { number: 'HC-007', hospitalId: HEALTH_CENTRE_ID } });
      const path = `/api/tickets/${current.id}/referrals`;
      expect((await api.post(path).set(nurse).send({ ...body, toHospitalId: 'nowhere' })).status).toBe(404);
      // A department of another facility than the one named is not found.
      expect((await api.post(path).set(nurse).send({ ...body, toDepartmentId: HC_OPD })).status).toBe(404);
      await prisma.department.update({ where: { id: 'dept-lab' }, data: { isOpen: false } });
      const closed = await api.post(path).set(nurse).send({ ...body, toDepartmentId: 'dept-lab' });
      expect(closed.status).toBe(409);
      expect(closed.body.error).toMatch(/closed/);
      expect((await prisma.ticket.findUniqueOrThrow({ where: { id: current.id } })).status).toBe('IN_CONSULTATION');
      // The old route keeps working for a step inside the facility (no note).
      expect((await api.post('/api/me/refer').set(nurse).send({ departmentId: HC_OPD })).status).toBe(400);
    });
  });

  describe('referralPriority setting', () => {
    beforeEach(() => reseed());

    it('PRIORITY places the arrival behind the PRIORITY tickets already waiting', async () => {
      await prisma.hospital.update({ where: { id: HOSPITAL_ID }, data: { referralPriority: 'PRIORITY' } });
      const { journey } = await onItsWay();
      const arrive = await api.post(`/api/journeys/${journey.id}/arrive`).set(await as('reception'));
      expect(arrive.status, JSON.stringify(arrive.body)).toBe(201);
      expect(arrive.body.ticket).toMatchObject({ priority: 'PRIORITY', channel: 'REFERRAL' });
      expect(arrive.body.peopleAhead).toBe(1); // behind OPD-022 (elderly priority), ahead of the normal tickets
    });
  });

  describe('phone numbers stay at reception', () => {
    beforeAll(() => reseed());

    it('clinician, counter, TV, incoming referrals and lookup never carry one, even when every journey has a phone', async () => {
      await prisma.journey.updateMany({ where: { finishedAt: null }, data: { phone: '+250788555444' } });
      const opd = 'dept-opd';
      const sent = await onItsWay();
      const responses = await Promise.all([
        api.get(`/api/queues/${opd}`).set(await as('uwase')),
        api.get('/api/me/queue').set(await as('uwase')),
        api.get('/api/me/queue').set(await as('lab')),
        api.get('/api/me/queue').set(await as('pharmacy')),
        api.get('/api/public/tv/dh-demo'),
        api.get('/api/public/tv/cs-demo'),
        api.get('/api/referrals/incoming').set(await as('reception')),
        api.get('/api/journeys/lookup').query({ code: sent.journey.code }).set(await as('reception')),
      ]);
      for (const r of responses) {
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(JSON.stringify(r.body)).not.toMatch(PHONE_LIKE);
      }
      // Reception's own queue view does show it (they need it to help the patient).
      expect(JSON.stringify((await api.get(`/api/queues/${opd}`).set(await as('reception'))).body)).toMatch(PHONE_LIKE);
    });
  });

  describe('patient page', () => {
    beforeAll(() => reseed());

    it('validates the token and never shows a phone number', async () => {
      expect((await api.get('/api/public/journeys/not-a-token')).status).toBe(400);
      expect((await api.get('/api/public/journeys/AAAAAAAAAAAAAAAAAAAAAA')).status).toBe(404);
      const start = await startAtHealthCentre({ phone: '0788777666' });
      const page = await api.get(`/api/public/journeys/${start.token}`);
      expect(page.body).toMatchObject({ number: '12', status: 'CHECKED_IN', journeyStatus: 'ACTIVE', smsEnabled: true, referral: null, readyCheck: { status: 'INCOMPLETE' } });
      expect(JSON.stringify(page.body)).not.toMatch(PHONE_LIKE);
      // A ticket token from another journey does not change which journey is shown.
      const other = await prisma.ticket.findFirstOrThrow({ where: { number: 'OPD-020' } });
      expect((await api.get(`/api/public/journeys/${start.token}`).query({ ticket: other.publicToken })).body.number).toBe('12');
    });
  });
});
