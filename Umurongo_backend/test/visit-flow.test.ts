// V3 visit flow through the API, against the real database (District Hospital Demo):
// desk check-in -> triage -> room assignment by doctor load -> consultation -> lab -> results
// processing -> results ready -> back to the SAME room -> pharmacy -> visit complete.
import { beforeAll, describe, expect, it } from 'vitest';
import { PHONE_LIKE, api, as, describeDb, prisma } from './helpers';
import { reseed } from './helpers';

type Who = Parameters<typeof as>[0];
const ROOM = (name: string) => prisma.room.findFirstOrThrow({ where: { hospitalId: 'dh-demo', name } });

/** Desk check-in at the hospital (no department: the patient goes to triage). */
async function checkIn(displayName: string, extra: Record<string, unknown> = {}) {
  const res = await api
    .post('/api/journeys')
    .set(await as('reception'))
    .send({ displayName, phone: '0788 300 300', arrivalPathway: 'DIRECT', insurance: 'MUTUELLE', readyCheck: { ID_SHOWN: 'CONFIRMED', INSURANCE_CARD_SHOWN: 'CONFIRMED' }, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { visitNumber: number; code: string; token: string; ticket: { id: string; number: string; departmentCode: string; displayNumber: string; journeyCode: string } };
}

/** Calls next until the patient with this visit number is called (others ahead are started and finished). */
async function callUntil(who: Who, visitNumber: number, onOther?: (h: Record<string, string>) => Promise<void>) {
  const h = await as(who);
  for (let i = 0; i < 12; i++) {
    const res = await api.post('/api/me/call-next').set(h);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    if (res.body.called.visitNumber === visitNumber) return { h, called: res.body.called };
    await api.post('/api/me/start').set(h);
    if (onOther) await onOther(h);
    else await api.post('/api/me/finish').set(h);
  }
  throw new Error(`visit ${visitNumber} was never called`);
}

describeDb('visit flow (V3)', () => {
  beforeAll(() => reseed());

  let v21: Awaited<ReturnType<typeof checkIn>>;
  let v22: Awaited<ReturnType<typeof checkIn>>;

  it('desk check-in: visit 21 at triage, pathway and insurance type stored, Ready Check ticked, SMS with the visit number', async () => {
    v21 = await checkIn('Aline');
    expect(v21.visitNumber).toBe(21);
    expect(v21.ticket).toMatchObject({ departmentCode: 'TRI', number: 'TRI-002', displayNumber: '21' });
    const journey = await prisma.journey.findUniqueOrThrow({ where: { token: v21.token }, include: { readyCheckItems: true } });
    expect(journey).toMatchObject({ arrivalPathway: 'DIRECT', insurance: 'MUTUELLE', checkInChannel: 'DESK' });
    expect(journey.readyCheckItems.map((i) => `${i.item}:${i.result}`).sort()).toEqual(['ID_SHOWN:CONFIRMED', 'INSURANCE_CARD_SHOWN:CONFIRMED']);
    const sms = await prisma.smsMessage.findFirstOrThrow({ where: { ticketId: v21.ticket.id, template: 'JOURNEY_STARTED' } });
    expect(sms.body).toContain('21');
    expect(sms.body).not.toContain('TRI-002');
    const page = await api.get(`/api/public/journeys/${v21.token}`);
    expect(page.body).toMatchObject({ number: '21', status: 'CHECKED_IN', peopleAhead: 1 });

    // Validation on the server: insurance is a fixed list, never a number.
    const bad = await api.post('/api/journeys').set(await as('reception')).send({ displayName: 'Bad', insurance: '1234567' });
    expect(bad.status).toBe(400);
  });

  it('triage: suggests the room with the lowest doctor load, with the reason; never an off-duty or in-surgery room', async () => {
    const { h } = await callUntil('triage', 20, async () => undefined);
    expect((await api.post('/api/me/start').set(h)).status).toBe(200);
    const rooms = await api.get('/api/me/rooms').set(h);
    expect(rooms.status).toBe(200);
    expect(rooms.body.suggestion).toMatchObject({ name: 'Room 8', reason: 'Room 8: doctor available, 0 waiting' });
    const byName = Object.fromEntries(rooms.body.rooms.map((r: { name: string; assignable: boolean }) => [r.name, r.assignable]));
    expect(byName).toEqual({ 'Room 3': false, 'Room 4': true, 'Room 5': false, 'Room 6': true, 'Room 8': true });
    expect(JSON.stringify(rooms.body)).not.toMatch(PHONE_LIKE);

    const opd = rooms.body.department.id as string;
    const room3 = await ROOM('Room 3');
    const room6 = await ROOM('Room 6');
    // Another room than the suggestion needs a reason; an off-duty doctor's room is refused.
    expect((await api.post('/api/me/assign-room').set(h).send({ departmentId: opd, roomId: room6.id })).status).toBe(400);
    expect((await api.post('/api/me/assign-room').set(h).send({ departmentId: opd, roomId: room3.id, reason: 'any' })).status).toBe(409);
    const ok = await api.post('/api/me/assign-room').set(h).send({ departmentId: opd, roomId: room6.id, reason: 'Seen by Dr. Habimana last week' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.assigned).toMatchObject({ visitNumber: 20, departmentCode: 'OPD', assignedRoomName: 'Room 6', returning: false });

    const logged = await prisma.auditLog.findFirstOrThrow({ where: { action: 'ROOM_ASSIGNED', ticketId: ok.body.assigned.id } });
    expect(logged.reason).toBe('Seen by Dr. Habimana last week');
    expect(logged.detail).toMatchObject({ suggested: 'Room 8', chosen: 'Room 6', overridden: true });
    const sms = await prisma.smsMessage.findFirstOrThrow({ where: { ticketId: ok.body.assigned.id, template: 'ROOM_ASSIGNED' } });
    expect(sms.body).toContain('Icyumba 6');
  });

  it('triage assigns visit 21 to the suggested room (Room 8), audited with the reason', async () => {
    const { h } = await callUntil('triage', 21);
    await api.post('/api/me/start').set(h);
    const rooms = await api.get('/api/me/rooms').set(h);
    expect(rooms.body.suggestion.name).toBe('Room 8');
    const room8 = await ROOM('Room 8');
    const ok = await api.post('/api/me/assign-room').set(h).send({ departmentId: rooms.body.department.id, roomId: room8.id });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.assigned).toMatchObject({ visitNumber: 21, assignedRoomName: 'Room 8' });
    const logged = await prisma.auditLog.findFirstOrThrow({ where: { action: 'ROOM_ASSIGNED', ticketId: ok.body.assigned.id } });
    expect(logged.reason).toBe('Room 8: doctor available, 0 waiting');
    expect(logged.detail).toMatchObject({ overridden: false });
    const page = await api.get(`/api/public/journeys/${v21.token}`);
    expect(page.body).toMatchObject({ number: '21', room: 'Room 8', department: { code: 'OPD' }, peopleAhead: 0 });
    // Only triage assigns rooms.
    expect((await api.post('/api/me/assign-room').set(await as('reception')).send({ departmentId: rooms.body.department.id, roomId: room8.id })).status).toBe(403);
  });

  it('the Room 8 doctor: clinical priority first, then their own room before the older general line; TV and SMS show "21"', async () => {
    const h = await as('didier');
    const queue = await api.get('/api/me/queue').set(h);
    // G. K. (elderly, PRIORITY) waits in the general line: priority is never overtaken.
    expect(queue.body.queue[0]).toMatchObject({ number: 'OPD-022', priority: 'PRIORITY', assignedRoomName: null });
    // Then visit 21 (triaged to Room 8) before OPD-020, who has waited longer but in the general line.
    expect(queue.body.queue[1]).toMatchObject({ visitNumber: 21, assignedRoomName: 'Room 8' });
    expect(queue.body.queue[2]).toMatchObject({ number: 'OPD-020' });
    const { called } = await callUntil('didier', 21);
    expect(called).toMatchObject({ visitNumber: 21, number: expect.stringMatching(/^OPD-/) });
    const tv = await api.get('/api/public/tv/dh-demo');
    expect(tv.body.calls[0]).toMatchObject({ ticketNumber: '21', room: 'Room 8' });
    const sms = await prisma.smsMessage.findFirstOrThrow({ where: { ticketId: called.id, template: 'CALLED' } });
    expect(sms.body).toBe('Umurongo: Igihe cyawe kirageze! 21, jya kuri Icyumba 8 ubu.');
    expect((await api.post('/api/me/start').set(h)).status).toBe(200);
    // Lab only: a doctor cannot mark "service done".
    expect((await api.post('/api/me/service-done').set(h)).status).toBe(409);
  });

  it('doctor sends to LAB; lab: service done -> results processing (visit stays open) -> results ready -> back to Room 8, ahead of new patients', async () => {
    const lab = (await prisma.department.findFirstOrThrow({ where: { hospitalId: 'dh-demo', code: 'LAB' } })).id;
    const sent = await api.post('/api/me/refer').set(await as('didier')).send({ departmentId: lab });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.referredTo).toMatchObject({ visitNumber: 21, departmentCode: 'LAB' });

    // A new patient (visit 22) is assigned to Room 8 while 21 is at the lab.
    v22 = await checkIn('Bosco', { phone: '' });
    const { h: nurse } = await callUntil('triage', 22);
    await api.post('/api/me/start').set(nurse);
    const choice = await api.get('/api/me/rooms').set(nurse);
    expect(choice.body.suggestion.name).toBe('Room 8');
    expect((await api.post('/api/me/assign-room').set(nurse).send({ departmentId: choice.body.department.id, roomId: choice.body.suggestion.roomId })).status).toBe(200);

    const { h: labH, called } = await callUntil('lab', 21);
    await api.post('/api/me/start').set(labH);
    const done = await api.post('/api/me/service-done').set(labH);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.current).toBeNull();
    expect(done.body.processing.map((t: { visitNumber: number }) => t.visitNumber)).toContain(21);
    expect((await prisma.journey.findUniqueOrThrow({ where: { token: v21.token } })).status).toBe('ACTIVE');
    const processing = await api.get(`/api/public/journeys/${v21.token}`);
    expect(processing.body).toMatchObject({ number: '21', status: 'RESULTS_PROCESSING' });
    expect(JSON.stringify(processing.body)).not.toMatch(PHONE_LIKE);

    const ready = await api.post(`/api/tickets/${called.id}/results-ready`).set(labH);
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    expect(ready.body.returning).toMatchObject({ visitNumber: 21, departmentCode: 'OPD', assignedRoomName: 'Room 8', returning: true });
    expect((await api.post(`/api/tickets/${called.id}/results-ready`).set(labH)).status).toBe(409);
    const sms = await prisma.smsMessage.findFirstOrThrow({ where: { ticketId: ready.body.returning.id, template: 'RESULTS_READY' } });
    expect(sms.body).toContain('Icyumba 8');
    expect(sms.body).toContain('21');

    // AFTER_CURRENT (default): 21 is ahead of 22, who was waiting for Room 8 first.
    const back = await api.get(`/api/public/journeys/${v21.token}`);
    expect(back.body).toMatchObject({ status: 'CHECKED_IN', room: 'Room 8', peopleAhead: 0 });
    expect((await api.get(`/api/public/journeys/${v22.token}`)).body.peopleAhead).toBe(1);
  });

  it('the doctor sees "returning", sends to pharmacy; pharmacy finishes and the visit closes', async () => {
    const h = await as('didier');
    const queue = await api.get('/api/me/queue').set(h);
    expect(queue.body.queue.slice(0, 2).map((t: { visitNumber: number; returning: boolean }) => [t.visitNumber, t.returning])).toEqual([
      [21, true],
      [22, false],
    ]);
    const called = await api.post('/api/me/call-next').set(h);
    expect(called.body.called).toMatchObject({ visitNumber: 21, returning: true });
    await api.post('/api/me/start').set(h);
    const pha = (await prisma.department.findFirstOrThrow({ where: { hospitalId: 'dh-demo', code: 'PHA' } })).id;
    expect((await api.post('/api/me/refer').set(h).send({ departmentId: pha })).status).toBe(200);

    const { h: ph } = await callUntil('pharmacy', 21);
    await api.post('/api/me/start').set(ph);
    expect((await api.post('/api/me/finish').set(ph)).status).toBe(200);
    const journey = await prisma.journey.findUniqueOrThrow({ where: { token: v21.token }, include: { tickets: { orderBy: { joinedAt: 'asc' }, include: { department: true } } } });
    expect(journey.status).toBe('CLOSED');
    // One visit number on every ticket of the visit: triage, Room 8, lab, Room 8 again, pharmacy.
    expect(journey.tickets.map((t) => `${t.department.code}:${t.visitNumber}:${t.status}`)).toEqual([
      'TRI:21:REFERRED',
      'OPD:21:REFERRED',
      'LAB:21:RESULTS_READY',
      'OPD:21:REFERRED',
      'PHA:21:DONE',
    ]);
    const timeline = (await api.get(`/api/public/journeys/${v21.token}`)).body.timeline.map((t: { displayNumber: string; roomName: string | null; departmentCode: string }) => [t.departmentCode, t.displayNumber, t.roomName]);
    expect(timeline[1]).toEqual(['OPD', '21', 'Room 8']);
  });

  it('a doctor sends the patient to another room with a reason; never to an off-duty room', async () => {
    const h = await as('didier');
    const called = await api.post('/api/me/call-next').set(h);
    expect(called.body.called.visitNumber).toBe(22);
    const room4 = await ROOM('Room 4');
    const room3 = await ROOM('Room 3');
    expect((await api.post('/api/me/transfer-room').set(h).send({ roomId: room4.id })).status).toBe(400);
    expect((await api.post('/api/me/transfer-room').set(h).send({ roomId: room3.id, reason: 'Needs a second opinion' })).status).toBe(409);
    const moved = await api.post('/api/me/transfer-room').set(h).send({ roomId: room4.id, reason: 'Needs a second opinion' });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.assigned).toMatchObject({ visitNumber: 22, assignedRoomName: 'Room 4' });
    expect(await prisma.auditLog.count({ where: { action: 'ROOM_TRANSFER', reason: 'Needs a second opinion' } })).toBe(1);
  });

  it('visit complete by staff: waiting tickets are cancelled with the reason; refused while the patient is being served', async () => {
    const teta = await prisma.journey.findFirstOrThrow({ where: { displayName: 'Teta' } });
    expect((await api.post(`/api/journeys/${teta.id}/complete`).set(await as('reception')).send({})).status).toBe(400);
    const res = await api.post(`/api/journeys/${teta.id}/complete`).set(await as('reception')).send({ reason: 'Patient left before the consultation' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('CLOSED');
    const tickets = await prisma.ticket.findMany({ where: { journeyId: teta.id }, orderBy: { joinedAt: 'asc' } });
    expect(tickets.map((t) => t.status)).toEqual(['REFERRED', 'CANCELLED']);
    expect(await prisma.auditLog.count({ where: { action: 'VISIT_COMPLETED', entityId: teta.id, reason: 'Patient left before the consultation' } })).toBe(1);
    expect((await api.post(`/api/journeys/${teta.id}/complete`).set(await as('reception')).send({ reason: 'again' })).status).toBe(409);

    // Fabrice is in consultation in Room 4: refused.
    const fabrice = await prisma.journey.findFirstOrThrow({ where: { displayName: 'Fabrice' } });
    expect((await api.post(`/api/journeys/${fabrice.id}/complete`).set(await as('reception')).send({ reason: 'test' })).status).toBe(409);
  });

  it('demo sign-in buttons come from the seeded database, health centre first, never a patient', async () => {
    const res = await api.get('/api/dev/demo-accounts');
    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({ email: 'reception@cs.demo', facility: 'Centre de Sante Demo' });
    const didier = res.body.find((a: { email: string }) => a.email === 'didier@dh.demo');
    expect(didier).toMatchObject({ facility: 'District Hospital Demo', label: 'General practitioner, General consultation, Room 8' });
    expect(res.body.find((a: { email: string }) => a.email === 'triage@dh.demo').label).toContain('Triage room');
    expect(JSON.stringify(res.body)).not.toMatch(PHONE_LIKE);
  });

  it('survives a restart: everything above is in the database, not in memory', async () => {
    const journey = await prisma.journey.findUniqueOrThrow({ where: { token: v21.token } });
    expect(journey.status).toBe('CLOSED');
    expect(await prisma.ticket.count({ where: { journeyId: journey.id, visitNumber: 21 } })).toBe(5);
    expect((await prisma.hospital.findUniqueOrThrow({ where: { id: 'dh-demo' } })).visitCounter).toBe(22);
  });
});
