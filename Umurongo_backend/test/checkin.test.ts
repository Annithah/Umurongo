// Self check-in (QR, USSD), reception desk, pause / resume, missed calls and alerts, against the real database.
import { beforeAll, describe, expect, it } from 'vitest';
import { PHONE_LIKE, api, as, describeDb, prisma, reseed } from './helpers';
import { expireCheckIns } from '../src/services/checkin';
import { missedCalls } from '../src/services/pause';

const ME = { arrivalPathway: 'DIRECT', insurance: 'MUTUELLE', displayName: 'Keza', phone: '0788 400 400' };
const BOTH = ['ID_SHOWN', 'INSURANCE_CARD_SHOWN'];
const alerts = async (who: Parameters<typeof as>[0]) => (await api.get('/api/notifications').set(await as(who))).body as { unread: number; items: { id: string; text: string; kind: string; read: boolean }[] };
const ussd = async (text: string, phoneNumber = '+250788500500') => (await api.post('/api/ussd').type('form').send({ sessionId: 's1', serviceCode: '*XXX#', phoneNumber, text })).text;

describeDb('self check-in, pause, missed calls, alerts', () => {
  beforeAll(() => reseed());
  let journeyToken = '';

  it('QR check-in with every document gives a visit number in the reception line, and tells reception', async () => {
    expect((await api.get('/api/public/check-in/999')).status).toBe(404);
    expect((await api.get('/api/public/check-in/201')).body).toEqual({ name: 'District Hospital Demo', shortCode: '201', open: true });
    const res = await api.post('/api/public/check-in/201').send({ ...ME, have: BOTH });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ status: 'COMPLETED', missing: [], visit: { number: '21', ahead: 0 } });
    expect(JSON.stringify(res.body)).not.toMatch(PHONE_LIKE);
    journeyToken = res.body.visit.token;
    expect(await prisma.checkIn.count({ where: { phone: { not: null } } })).toBe(0); // only on the journey now

    const page = await api.get(`/api/public/journeys/${journeyToken}`);
    expect(page.body).toMatchObject({ number: '21', department: { kind: 'RECEPTION' }, line: [{ number: '21', me: true }], nowServing: [], pause: { state: 'NONE', canPause: true } });
    expect((await alerts('reception')).items[0]).toMatchObject({ kind: 'CHECK_IN', text: '21 checked in (QR)', read: false });
  });

  it('refuses numbers of any kind in a check-in, and full names', async () => {
    expect((await api.post('/api/public/check-in/201').send({ ...ME, have: [], nationalId: '1199' })).status).toBe(400);
    expect((await api.post('/api/public/check-in/201').send({ ...ME, have: [], displayName: 'Keza Uwase' })).status).toBe(400);
  });

  it('a missing document blocks; the patient asks for help; reception lets them in with a reason (audited)', async () => {
    const res = await api.post('/api/public/check-in/201').send({ ...ME, displayName: 'Gisa', have: ['ID_SHOWN'] });
    expect(res.body).toMatchObject({ status: 'MISSING_ITEMS', missing: ['INSURANCE_CARD_SHOWN'], visit: null });
    expect((await api.post(`/api/public/check-ins/${res.body.token}/help`)).body.status).toBe('HELP_REQUESTED');
    const reception = await as('reception');
    const desk = await api.get('/api/reception/desk').set(reception);
    const blocked = desk.body.blocked[0];
    expect(blocked).toMatchObject({ displayName: 'Gisa', status: 'HELP_REQUESTED', missing: ['INSURANCE_CARD_SHOWN'] });
    expect((await api.post(`/api/check-ins/${blocked.id}/override`).set(reception).send({})).status).toBe(400);
    expect((await api.post(`/api/check-ins/${blocked.id}/override`).set(await as('uwase')).send({ reason: 'Card at home' })).status).toBe(403);
    expect((await api.post(`/api/check-ins/${blocked.id}/override`).set(reception).send({ reason: 'Card at home' })).status).toBe(200);
    expect((await api.get(`/api/public/check-ins/${res.body.token}`)).body).toMatchObject({ status: 'COMPLETED', visit: { number: '22', ahead: 1 } });
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: 'CHECK_IN_OVERRIDE' } })).reason).toBe('Card at home');
  });

  it('an unfinished check-in expires after 30 minutes and its phone number is removed', async () => {
    const res = await api.post('/api/public/check-in/201').send({ ...ME, have: [] });
    await expireCheckIns(new Date(Date.now() + 29 * 60_000));
    expect((await prisma.checkIn.findUniqueOrThrow({ where: { token: res.body.token } })).status).toBe('MISSING_ITEMS');
    await expireCheckIns(new Date(Date.now() + 31 * 60_000));
    expect(await prisma.checkIn.findUniqueOrThrow({ where: { token: res.body.token } })).toMatchObject({ status: 'EXPIRED', phone: null });
  });

  it('reception calls 21, confirms the documents and sends to triage; triage gets an alert', async () => {
    const reception = await as('reception');
    const called = await api.post('/api/reception/call-next').set(reception);
    expect(called.body.current).toMatchObject({ visitNumber: 21, checkIn: { channel: 'QR', items: BOTH } });
    const tv = await api.get('/api/public/tv/dh-demo');
    expect(tv.body.calls[0]).toMatchObject({ ticketNumber: '21', room: 'Reception desk 1', roomRw: 'Ameza ya 1 yo kwakira' });
    expect((await api.post('/api/reception/send').set(reception).send({})).status).toBe(400);
    const sent = await api.post('/api/reception/send').set(reception).send({ ID_SHOWN: 'CONFIRMED', INSURANCE_CARD_SHOWN: 'CONFIRMED' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.current).toBeNull();
    expect((await api.get(`/api/public/journeys/${journeyToken}`)).body).toMatchObject({ number: '21', department: { kind: 'TRIAGE' }, readyCheck: { status: 'COMPLETE' } });
    expect((await alerts('triage')).items[0]).toMatchObject({ kind: 'PATIENT_SENT', text: '21 was sent to Triage' });
  });

  it('pause: asked by the patient, confirmed by staff, skipped by call next; resume goes to the end', async () => {
    const ask = (request: string) => api.post(`/api/public/journeys/${journeyToken}/pause`).send({ request });
    expect((await ask('RESUME')).status).toBe(409);
    expect((await ask('PAUSE')).status).toBe(200);
    const reception = await as('reception');
    const t = (await api.get('/api/reception/desk').set(reception)).body.pauses.find((p: { visitNumber: number }) => p.visitNumber === 21);
    expect(t.pauseState).toBe('PAUSE_REQUESTED');
    expect((await api.post(`/api/tickets/${t.id}/pause`).set(await as('lab')).send({ confirm: true })).status).toBe(403);
    expect((await api.post(`/api/tickets/${t.id}/pause`).set(reception).send({ confirm: true })).body).toMatchObject({ status: 'PAUSED' });
    const triage = await as('triage');
    const queue = (await api.get('/api/me/queue').set(triage)).body.queue as { visitNumber: number }[];
    expect(queue.length).toBeGreaterThan(0);
    expect(queue.map((q) => q.visitNumber)).not.toContain(21);
    expect((await ask('RESUME')).status).toBe(200);
    expect((await api.post(`/api/tickets/${t.id}/pause`).set(triage).send({ confirm: true })).body).toMatchObject({ status: 'CHECKED_IN' });
    const after = (await api.get('/api/me/queue').set(triage)).body.queue as { visitNumber: number }[];
    expect(after.at(-1)!.visitNumber).toBe(21);
  });

  it('missed calls: end of the line first, then out of it; reception can put the patient back', async () => {
    const triage = await as('triage');
    await prisma.ticket.updateMany({ where: { department: { code: 'TRI' }, status: 'CHECKED_IN', visitNumber: { not: 21 } }, data: { status: 'CANCELLED' } });
    const in9 = () => new Date(Date.now() + 9 * 60_000);
    const in11 = () => new Date(Date.now() + 11 * 60_000);
    await api.post('/api/me/call-next').set(triage);
    expect((await missedCalls(in9(), 'dh-demo')).missed).toBe(0);
    expect((await missedCalls(in11(), 'dh-demo')).missed).toBe(1);
    expect((await api.get(`/api/public/journeys/${journeyToken}`)).body).toMatchObject({ status: 'CHECKED_IN', missCount: 1 });
    await api.post('/api/me/call-next').set(triage);
    await missedCalls(in11(), 'dh-demo');
    const page = await api.get(`/api/public/journeys/${journeyToken}`);
    expect(page.body).toMatchObject({ status: 'MISSED', journeyStatus: 'ACTIVE' });
    const reception = await as('reception');
    const missed = (await api.get('/api/reception/desk').set(reception)).body.missed;
    expect((await api.post(`/api/tickets/${missed[0].id}/reenter`).set(reception)).body).toMatchObject({ status: 'CHECKED_IN', missCount: 0 });
  });

  it('a basic phone checks in, asks its place and its next step over USSD', async () => {
    expect(await ussd('')).toMatch(/^CON Umurongo/);
    expect(await ussd('1*201*1*1*Ineza*1')).toMatch(/^END Nimero yawe ni 23\. Abantu 1 bari imbere yawe/);
    expect(await ussd('1*201*1*1*Ineza*1')).toContain('Nimero yawe ni 23'); // sent twice by the gateway: one visit
    expect(await prisma.journey.count({ where: { displayName: 'Ineza' } })).toBe(1);
    expect(await ussd('2')).toMatch(/^END Nimero 23\./);
    expect(await ussd('0*4')).toBe('END Please go to: Reception. Main entrance');
    expect(await ussd('3*1')).toContain('Tegereza ko umukozi abyemeza');
    expect(await ussd('2', '+250788999111')).toContain('Nta nimero ufite');
    expect(await ussd('1*777*1*1*Ineza*1')).toContain('ntiboneka');
  });

  it('a referral code continues the same journey at the hospital, and only there', async () => {
    const referral = await prisma.referral.findFirstOrThrow({ where: { status: 'SENT' }, include: { journey: true } });
    const send = (facility: string) => api.post(`/api/public/check-in/${facility}/referral`).send({ journeyCode: referral.journey.code.toLowerCase() });
    expect((await send('101')).status).toBe(404);
    const ok = await send('201');
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.token).toBe(referral.journey.token);
    expect(JSON.stringify(ok.body)).not.toMatch(PHONE_LIKE);
    expect((await send('201')).status).toBe(404); // arrives once
  });

  it('staff messages are predefined only, reach the right people, and stay read after a reload', async () => {
    const doctor = await as('uwase');
    const triageDept = await prisma.department.findFirstOrThrow({ where: { hospitalId: 'dh-demo', code: 'TRI' } });
    const send = (body: object) => api.post('/api/staff-messages').set(doctor).send(body);
    expect((await send({ kind: 'CALL_AGAIN', toDepartmentId: triageDept.id })).status).toBe(400);
    expect((await send({ kind: 'CALL_AGAIN', visitNumber: 21, text: 'has malaria', toDepartmentId: triageDept.id })).status).toBe(400);
    expect((await send({ kind: 'CALL_AGAIN', visitNumber: 21, toDepartmentId: triageDept.id })).body.text).toBe('Please call 21 again');
    const before = await alerts('triage');
    expect(before.items[0]).toMatchObject({ text: 'Please call 21 again', read: false });
    expect((await alerts('lab')).items.some((i) => i.text === 'Please call 21 again')).toBe(false);
    const read = await api.post('/api/notifications/read').set(await as('triage')).send({ id: before.items[0].id });
    expect(read.body.unread).toBe(before.unread - 1);
    expect((await alerts('triage')).items[0].read).toBe(true);
    for (const n of await prisma.notification.findMany()) expect(n.text).not.toMatch(/Keza|Gisa|Ineza/);
  });
});
