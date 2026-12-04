// Self check-in: the QR poster inside the facility (/c/<number>) and USSD. No account, no login.
// The patient says which documents they have (yes / no). With everything there, they join the
// reception line and get a visit number; reception then looks at the documents (Ready Check).
import type { ArrivalPathway, CheckIn, CheckInChannel, InsuranceType, Language, Staff } from '@prisma/client';
import {
  checkInExpiry,
  checkInItems,
  displayNumber,
  isJourneyOpen,
  isPauseOver,
  isValidJourneyCode,
  missingCheckInItems,
  normalizeJourneyCode,
  type CheckInView,
  type CheckInVisit,
  type ReadyCheckItemKind,
  type ReceptionDeskView,
  type SelfCheckInRow,
} from '@umurongo/shared';
import { prisma } from '../db';
import { HttpError, notFound } from '../http';
import { emit } from '../realtime';
import { randomToken } from '../tokens';
import { audit } from './audit';
import { updateReadyCheck, visibleJourney, type ReadyCheckInput } from './journeys';
import { notify } from './notify';
import { currentTicketOf, entryDepartment, referCurrent, startVisit } from './queue';
import { arriveJourney } from './referrals';
import { ticketInclude, toReceptionEntry, waitingLine, type FullTicket } from './views';

const OPEN = ['MISSING_ITEMS', 'HELP_REQUESTED'] as const;
const isOpen = (c: CheckIn) => c.status === 'MISSING_ITEMS' || c.status === 'HELP_REQUESTED';

/** Where a self check-in joins: the reception line when it is open, else triage or consultation. */
export async function checkInDepartment(hospitalId: string) {
  return (await prisma.department.findFirst({ where: { hospitalId, kind: 'RECEPTION', isOpen: true }, orderBy: { sortOrder: 'asc' } })) ?? (await entryDepartment(hospitalId));
}

export async function facilityByCode(shortCode: string) {
  const hospital = await prisma.hospital.findUnique({ where: { shortCode } });
  if (!hospital) throw notFound('Facility not found');
  return hospital;
}

async function view(c: CheckIn): Promise<CheckInView> {
  const ticket = c.journeyId ? await prisma.ticket.findFirst({ where: { journeyId: c.journeyId }, include: ticketInclude, orderBy: { joinedAt: 'asc' } }) : null;
  return {
    token: c.token,
    status: c.status,
    arrivalPathway: c.arrivalPathway,
    insurance: c.insurance,
    missing: c.missingItems,
    expiresAt: c.expiresAt.toISOString(),
    visit: ticket ? { token: ticket.journey.token, number: displayNumber(ticket), ahead: ticket.aheadAtJoin, nameEn: ticket.department.nameEn, nameRw: ticket.department.nameRw } : null,
  };
}

export interface CheckInInput {
  channel: CheckInChannel;
  arrivalPathway: ArrivalPathway;
  insurance: InsuranceType;
  displayName: string;
  phone: string | null;
  language: Language;
  /** Documents the patient says they have with them. */
  have: ReadyCheckItemKind[];
}

export async function startCheckIn(hospitalId: string, input: CheckInInput, now = new Date()): Promise<CheckInView> {
  if (!(await checkInDepartment(hospitalId))) throw new HttpError(409, 'Check-in is closed right now');
  const { have, ...data } = input;
  const c = await prisma.checkIn.create({
    data: { ...data, hospitalId, token: randomToken(), status: 'MISSING_ITEMS', missingItems: missingCheckInItems(input, have), expiresAt: checkInExpiry(now), createdAt: now },
  });
  await audit({ hospitalId, action: 'CHECK_IN_STARTED', entityType: 'CheckIn', entityId: c.id, detail: { channel: c.channel, missing: c.missingItems } });
  if (!c.missingItems.length) return view(await complete(c, null, null, now));
  emit.checkInUpdated(hospitalId, c.token);
  return view(c);
}

/** The visit starts: journey, visit number and a ticket. Claimed first, so a double tap starts one visit. */
async function complete(c: CheckIn, staff: Staff | null, overrideReason: string | null, now: Date): Promise<CheckIn> {
  const department = await checkInDepartment(c.hospitalId);
  if (!department) throw new HttpError(409, 'Check-in is closed right now');
  const claimed = await prisma.checkIn.updateMany({ where: { id: c.id, status: { in: [...OPEN] } }, data: { status: 'COMPLETED', completedAt: now, overrideReason } });
  if (!claimed.count) return prisma.checkIn.findUniqueOrThrow({ where: { id: c.id } });
  try {
    const { journey } = await startVisit(c.hospitalId, staff?.id ?? null, department, {
      displayName: c.displayName,
      phone: c.phone,
      language: c.language,
      priority: 'NORMAL',
      priorityReason: 'NONE',
      arrivalPathway: c.arrivalPathway,
      insurance: c.insurance,
      checkInChannel: c.channel,
    });
    // The phone now lives on the journey only (and is removed from there after 30 days).
    const done = await prisma.checkIn.update({ where: { id: c.id }, data: { journeyId: journey.id, phone: null } });
    emit.checkInUpdated(c.hospitalId, c.token);
    return done;
  } catch (e) {
    await prisma.checkIn.update({ where: { id: c.id }, data: { status: c.status, completedAt: null, overrideReason: null } });
    throw e;
  }
}

/** Not completed in 30 minutes: expired, and the phone number is removed. */
async function expireIfDue(c: CheckIn, now: Date): Promise<CheckIn> {
  if (!isOpen(c) || c.expiresAt > now) return c;
  await prisma.checkIn.updateMany({ where: { id: c.id, status: c.status }, data: { status: 'EXPIRED', phone: null } });
  emit.checkInUpdated(c.hospitalId, c.token);
  return prisma.checkIn.findUniqueOrThrow({ where: { id: c.id } });
}

export async function expireCheckIns(now = new Date(), hospitalId?: string) {
  const due = await prisma.checkIn.findMany({ where: { status: { in: [...OPEN] }, expiresAt: { lte: now }, ...(hospitalId ? { hospitalId } : {}) } });
  for (const c of due) await expireIfDue(c, now);
  return { expired: due.length };
}

async function byToken(token: string, now: Date) {
  const c = await prisma.checkIn.findUnique({ where: { token } });
  if (!c) throw notFound('Check-in not found');
  return expireIfDue(c, now);
}

export const checkInByToken = async (token: string, now = new Date()) => view(await byToken(token, now));

/** The patient found a missing document. */
export async function updateCheckIn(token: string, have: ReadyCheckItemKind[], now = new Date()) {
  const c = await byToken(token, now);
  if (!isOpen(c)) return view(c);
  const missingItems = c.missingItems.filter((i) => !have.includes(i));
  const updated = await prisma.checkIn.update({ where: { id: c.id }, data: { missingItems } });
  if (!missingItems.length) return view(await complete(updated, null, null, now));
  emit.checkInUpdated(c.hospitalId, c.token);
  return view(updated);
}

export async function requestHelp(token: string, now = new Date()) {
  const c = await byToken(token, now);
  if (c.status !== 'MISSING_ITEMS') return view(c);
  const updated = await prisma.checkIn.update({ where: { id: c.id }, data: { status: 'HELP_REQUESTED', helpAt: now } });
  await audit({ hospitalId: c.hospitalId, action: 'CHECK_IN_HELP', entityType: 'CheckIn', entityId: c.id, detail: { missing: c.missingItems } });
  await notify({ hospitalId: c.hospitalId, kind: 'HELP_REQUESTED', text: `A patient checking in (${c.channel}) needs help at reception`, role: 'RECEPTIONIST' });
  emit.checkInUpdated(c.hospitalId, c.token);
  return view(updated);
}

/** Reception lets the patient join without every document. A reason is required and audited. */
export async function overrideCheckIn(staff: Staff, id: string, reason: string, now = new Date()) {
  const found = await prisma.checkIn.findFirst({ where: { id, hospitalId: staff.hospitalId } });
  if (!found) throw notFound('Check-in not found');
  const c = await expireIfDue(found, now);
  if (!isOpen(c)) throw new HttpError(409, c.status === 'EXPIRED' ? 'This check-in has expired' : 'This patient has already joined');
  const done = await complete(c, staff, reason, now);
  await audit({ hospitalId: staff.hospitalId, actorId: staff.id, action: 'CHECK_IN_OVERRIDE', entityType: 'CheckIn', entityId: c.id, reason, detail: { missing: c.missingItems } });
  return view(done);
}

/** A referred patient with a code: the same journey continues here. No new registration, no new Ready Check. */
export async function arriveByCode(hospitalId: string, input: string, now = new Date()): Promise<CheckInVisit> {
  const code = normalizeJourneyCode(input);
  const found = code && isValidJourneyCode(code) ? await visibleJourney({ code }, hospitalId) : null;
  const pending = found?.journey.referrals.some((r) => r.toHospitalId === hospitalId && r.status === 'SENT');
  await audit({ hospitalId, action: 'JOURNEY_LOOKUP', entityType: 'Journey', entityId: pending ? found!.journey.id : undefined, detail: { found: !!pending, by: 'PATIENT' } });
  if (!found || !pending || !isJourneyOpen(found.journey.status, found.journey.expiresAt, now)) throw notFound('This code was not found here');
  const r = await arriveJourney({ id: null, hospitalId }, found.journey.id, now);
  return { token: found.journey.token, number: r.ticket.displayNumber, ahead: r.peopleAhead, nameEn: r.referral.toDepartment.nameEn, nameRw: r.referral.toDepartment.nameRw };
}

// ─── Reception desk ─────────────────────────────────────────────────────────

const row = (c: CheckIn): SelfCheckInRow => ({
  id: c.id,
  channel: c.channel,
  displayName: c.displayName,
  status: c.status,
  missing: c.missingItems,
  items: checkInItems(c),
  createdAt: c.createdAt.toISOString(),
  overrideReason: c.overrideReason,
});

export async function receptionDesk(staff: Staff, now = new Date()): Promise<ReceptionDeskView> {
  const { hospitalId } = staff;
  const department = await prisma.department.findFirst({ where: { hospitalId, kind: 'RECEPTION' }, orderBy: { sortOrder: 'asc' } });
  const [line, current, blocked, pauses, missed, next] = await Promise.all([
    department ? waitingLine(department.id) : Promise.resolve([]),
    currentTicketOf(staff.id),
    prisma.checkIn.findMany({ where: { hospitalId, status: { in: [...OPEN] }, expiresAt: { gt: now } }, orderBy: [{ status: 'desc' }, { createdAt: 'asc' }] }),
    prisma.ticket.findMany({ where: { hospitalId, OR: [{ status: 'PAUSED' }, { status: { in: ['WAITING', 'CHECKED_IN'] }, pauseRequest: 'PAUSE' }] }, include: ticketInclude, orderBy: { joinedAt: 'asc' } }),
    prisma.ticket.findMany({ where: { hospitalId, status: 'MISSED' }, include: ticketInclude, orderBy: { joinedAt: 'asc' } }),
    entryDepartment(hospitalId),
  ]);
  const ids = [...line, ...(current ? [current] : [])].map((t) => t.journeyId);
  const checkIns = new Map((await prisma.checkIn.findMany({ where: { journeyId: { in: ids } } })).map((c) => [c.journeyId, row(c)]));
  const entry = (t: FullTicket) => ({ ...toReceptionEntry(t), checkIn: checkIns.get(t.journeyId) ?? null });
  return {
    department: department ? { id: department.id, nameEn: department.nameEn } : null,
    canCall: !!department && staff.departmentId === department.id && !!staff.roomId,
    nextDepartment: next ? { id: next.id, nameEn: next.nameEn } : null,
    current: current ? entry(current) : null,
    waiting: line.map(entry),
    blocked: blocked.map(row),
    pauses: pauses.map((t) => ({ ...toReceptionEntry(t), late: t.status === 'PAUSED' && !!t.pausedAt && isPauseOver(t.pausedAt, t.department.maxPauseMinutes, now) })),
    missed: missed.map(toReceptionEntry),
  };
}

/** Reception looked at the documents: the Ready Check is written and the patient goes to triage. */
export async function sendFromReception(staff: Staff, readyCheck: ReadyCheckInput) {
  const current = await currentTicketOf(staff.id);
  if (!current || current.department.kind !== 'RECEPTION') throw new HttpError(409, 'Call a patient first');
  const next = await entryDepartment(staff.hospitalId);
  if (!next) throw new HttpError(409, 'Triage and consultation are closed');
  await updateReadyCheck(staff, current.journeyId, readyCheck);
  await prisma.checkIn.updateMany({ where: { journeyId: current.journeyId }, data: { verifiedAt: new Date() } });
  return referCurrent(staff, next.id);
}
