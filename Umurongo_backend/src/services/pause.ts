// Pause / resume and missed calls. The rules are in packages/shared pause.ts.
// Clinical priority never changes: "the end of the line" is the end of the patient's own priority group.
import type { Staff } from '@prisma/client';
import { canRequest, displayNumber, isCallMissed, missedOutcome, pauseStateOf, type PauseRequest } from '@umurongo/shared';
import { prisma } from '../db';
import { HttpError, notFound } from '../http';
import { sendTemplate } from '../sms/outbox';
import { audit } from './audit';
import { touchJourney } from './journeys';
import { notify } from './notify';
import { afterQueueChange, deptName, emitTicket } from './queue';
import { ticketInclude, waitingOrder, type FullTicket } from './views';

const load = async (id: string) => prisma.ticket.findUniqueOrThrow({ where: { id }, include: ticketInclude });

async function aheadOf(t: FullTicket) {
  return Math.max(0, (await waitingOrder(t.departmentId, t.roomId)).findIndex((x) => x.id === t.id));
}

/** Tells every screen, and keeps the visit alive. */
async function changed(t: FullTicket) {
  await touchJourney(t.journeyId);
  await emitTicket(t);
  await afterQueueChange(t.department);
}

/** Reception, an admin, or someone serving this department. */
async function loadFor(staff: Staff, id: string) {
  const t = await prisma.ticket.findFirst({ where: { id, hospitalId: staff.hospitalId }, include: ticketInclude });
  if (!t) throw notFound('Ticket not found');
  const allowed = staff.role === 'RECEPTIONIST' || staff.role === 'HOSPITAL_ADMIN' || staff.departmentId === t.departmentId;
  if (!allowed) throw new HttpError(403, 'Only reception or this department can do that');
  return t;
}

/** The patient asks (phone or USSD). Nothing moves until staff confirm. */
export async function requestPause(journeyId: string, request: PauseRequest, now = new Date()) {
  const t = await prisma.ticket.findFirst({ where: { journeyId, status: { in: ['WAITING', 'CHECKED_IN', 'PAUSED'] } }, include: ticketInclude, orderBy: { joinedAt: 'desc' } });
  if (!t || !canRequest(t, request, t.department.pauseAllowed)) throw new HttpError(409, 'This is not possible right now');
  const claimed = await prisma.ticket.updateMany({ where: { id: t.id, status: t.status }, data: { pauseRequest: request, pauseRequestedAt: now } });
  if (!claimed.count) throw new HttpError(409, 'This is not possible right now');
  await audit({ hospitalId: t.hospitalId, action: `${request}_REQUESTED`, ticketId: t.id });
  await notify({
    hospitalId: t.hospitalId,
    kind: request === 'PAUSE' ? 'PAUSE_REQUESTED' : 'RESUME_REQUESTED',
    text: request === 'PAUSE' ? `${displayNumber(t)} asks to leave for a short time (${t.department.nameEn})` : `${displayNumber(t)} is back (${t.department.nameEn})`,
    role: 'RECEPTIONIST',
    departmentId: t.departmentId,
    ticketId: t.id,
  });
  await changed(await load(t.id));
}

/** Staff confirm (or refuse) what the patient asked. Resumed patients join the end of the line. */
export async function answerPause(staff: Staff, ticketId: string, confirm: boolean, now = new Date()) {
  const t = await loadFor(staff, ticketId);
  const state = pauseStateOf(t);
  if (state !== 'PAUSE_REQUESTED' && state !== 'RESUME_REQUESTED') throw new HttpError(409, 'This patient has no request waiting');
  const pausing = state === 'PAUSE_REQUESTED';
  const data = !confirm
    ? { pauseRequest: null, pauseRequestedAt: null }
    : pausing
      ? { status: 'PAUSED' as const, pausedAt: now, pauseRequest: null, pauseRequestedAt: null }
      : { status: 'CHECKED_IN' as const, pausedAt: null, pauseRequest: null, pauseRequestedAt: null, sortKey: now.getTime() };
  const claimed = await prisma.ticket.updateMany({ where: { id: t.id, status: t.status, pauseRequest: t.pauseRequest }, data });
  if (!claimed.count) throw new HttpError(409, 'This request was already answered');
  await audit({ hospitalId: t.hospitalId, actorId: staff.id, action: `${pausing ? 'PAUSE' : 'RESUME'}_${confirm ? 'CONFIRMED' : 'REFUSED'}`, ticketId: t.id });
  const updated = await load(t.id);
  if (confirm) {
    await sendTemplate({
      hospitalId: t.hospitalId,
      ticket: updated,
      template: pausing ? 'PAUSED' : 'RESUMED',
      vars: { number: displayNumber(t), ahead: pausing ? t.department.maxPauseMinutes : await aheadOf(updated), dept: deptName(t.department, t.journey.language) },
    });
  }
  await changed(updated);
  return updated;
}

/** A called patient who did not come: end of the line, or out of it after maxMisses (the visit stays open). */
export async function missCall(t: FullTicket, now = new Date()) {
  const { missCount, outcome } = missedOutcome(t.missCount, t.department.maxMisses);
  const out = outcome === 'OUT_OF_LINE';
  const claimed = await prisma.ticket.updateMany({
    where: { id: t.id, status: 'CALLED', calledAt: t.calledAt },
    data: { status: out ? 'MISSED' : 'CHECKED_IN', missCount, staffId: null, calledAt: null, sortKey: now.getTime() },
  });
  if (!claimed.count) return false; // started, finished or called again in the meantime
  await audit({ hospitalId: t.hospitalId, action: 'CALL_MISSED', ticketId: t.id, detail: { missCount, outcome } });
  const updated = await load(t.id);
  await notify({
    hospitalId: t.hospitalId,
    kind: 'CALL_MISSED',
    text: out ? `${displayNumber(t)} missed ${missCount} calls and left the line (${t.department.nameEn})` : `${displayNumber(t)} missed a call: now at the end of the line (${t.department.nameEn})`,
    role: 'RECEPTIONIST',
    departmentId: t.departmentId,
    ticketId: t.id,
  });
  await sendTemplate({
    hospitalId: t.hospitalId,
    ticket: updated,
    template: out ? 'MISSED_OUT' : 'MISSED_END',
    vars: { number: displayNumber(t), ahead: out ? 0 : await aheadOf(updated), dept: deptName(t.department, t.journey.language) },
  });
  await changed(updated);
  return true;
}

/** Job: every called ticket past its department's responseMinutes. */
export async function missedCalls(now = new Date(), hospitalId?: string) {
  const called = await prisma.ticket.findMany({ where: { status: 'CALLED', calledAt: { not: null }, ...(hospitalId ? { hospitalId } : {}) }, include: ticketInclude });
  let missed = 0;
  for (const t of called) if (isCallMissed(t.calledAt!, t.department.responseMinutes, now) && (await missCall(t, now))) missed += 1;
  return { missed };
}

/** Reception puts a patient who left the line back at its end. */
export async function reenter(staff: Staff, ticketId: string, now = new Date()) {
  const t = await loadFor(staff, ticketId);
  const claimed = await prisma.ticket.updateMany({ where: { id: t.id, status: 'MISSED' }, data: { status: 'CHECKED_IN', missCount: 0, sortKey: now.getTime() } });
  if (!claimed.count) throw new HttpError(409, 'Only a patient who missed their calls can be put back');
  await audit({ hospitalId: t.hospitalId, actorId: staff.id, action: 'REENTERED', ticketId: t.id });
  const updated = await load(t.id);
  await sendTemplate({ hospitalId: t.hospitalId, ticket: updated, template: 'RESUMED', vars: { number: displayNumber(t), ahead: await aheadOf(updated), dept: deptName(t.department, t.journey.language) } });
  await changed(updated);
  return updated;
}
