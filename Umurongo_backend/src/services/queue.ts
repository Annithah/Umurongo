// All queue state changes live here. Every change:
//   1. updates the ticket,
//   2. writes an audit-log row,
//   3. queues an SMS when it matters (journeys with a phone number),
//   4. moves the journey's last activity (and so its expiry),
//   5. emits Socket.IO events so every screen refetches (staff, TV, patient page).
// The ordering, estimate and grace rules themselves are in packages/shared.
import type { Department, Hospital, Language, Priority, PriorityReason, Staff, StaffStatus, Ticket } from '@prisma/client';
import type { ReadyCheckView } from '@umurongo/shared';
import {
  canCancel,
  estimateWaitMinutes,
  formatTicketNumber,
  isPastGrace,
  isServingStatus,
  kigaliDate,
  nextOpening,
  pickNextTicket,
  shouldSendGetReady,
  waitPhrase,
  en,
  rw,
} from '@umurongo/shared';
import { prisma } from '../db';
import { patientUrl } from '../env';
import { HttpError, notFound } from '../http';
import { emit } from '../realtime';
import { sendTemplate } from '../sms/outbox';
import { kigaliToday } from '../time';
import { randomToken } from '../tokens';
import { audit } from './audit';
import { closeJourneyIfDone, createJourney, mustBeOpen, readyCheckView, touchJourney, updateReadyCheck, type ReadyCheckInput } from './journeys';
import { avgMinutesOf, hospitalOf, servingStaffCount, ticketInclude, waitingLine, waitingOrder, type FullTicket } from './views';

type StaffWithRoom = Staff & { room?: { name: string } | null };

// ─── Helpers ────────────────────────────────────────────────────────────────

async function loadTicket(id: string): Promise<FullTicket> {
  const t = await prisma.ticket.findUnique({ where: { id }, include: ticketInclude });
  if (!t) throw notFound('Ticket not found');
  return t;
}

/** Staff may only act on tickets of their own hospital. */
async function loadTicketFor(id: string, staff: Staff): Promise<FullTicket> {
  const t = await loadTicket(id);
  if (t.hospitalId !== staff.hospitalId) throw notFound('Ticket not found');
  return t;
}

/** Tells staff screens, the ticket page and the journey's patient page that a ticket changed. */
export async function emitTicket(t: Ticket) {
  emit.ticketUpdated(t);
  const journey = await prisma.journey.findUnique({ where: { id: t.journeyId }, select: { token: true, status: true } });
  if (journey) emit.journeyUpdated(journey.token, journey.status);
}

/**
 * Rule: ticket number = prefix + daily counter (3 digits), reset each day.
 * One SQL UPDATE, so two receptionists registering at the same moment never get the same number.
 * (Same logic as nextDailyCounter() in packages/shared.)
 */
async function nextTicketNumber(departmentId: string): Promise<string> {
  const today = kigaliToday().toISOString().slice(0, 10);
  const rows = await prisma.$queryRaw<{ prefix: string; dailyCounter: number }[]>`
    UPDATE "Department"
    SET "dailyCounter" = CASE WHEN "counterDate" = ${today}::date THEN "dailyCounter" + 1 ELSE 1 END,
        "counterDate" = ${today}::date,
        "updatedAt" = now()
    WHERE id = ${departmentId}
    RETURNING prefix, "dailyCounter"`;
  if (!rows[0]) throw notFound('Department not found');
  return formatTicketNumber(rows[0].prefix, rows[0].dailyCounter);
}

export const deptName = (d: Pick<Department, 'nameEn' | 'nameRw'>, lang: Language) => (lang === 'EN' ? d.nameEn : d.nameRw);

async function staffWithRoom(id: string): Promise<StaffWithRoom> {
  return prisma.staff.findUniqueOrThrow({ where: { id }, include: { room: true } });
}

// ─── After every change to a line ───────────────────────────────────────────

/**
 * Rule: send "Get ready" once when the ticket reaches the get-ready threshold (default 3 ahead).
 * A ticket that already started at or below the threshold got that information in its first SMS.
 */
export async function afterQueueChange(department: Pick<Department, 'id' | 'hospitalId'>) {
  const [line, hospital] = await Promise.all([waitingLine(department.id), hospitalOf(department.hospitalId)]);
  const candidates = line.slice(0, hospital.getReadyAhead + 1).filter((t) => t.journey.phone);
  if (candidates.length) {
    const sent = await prisma.smsMessage.findMany({
      where: { ticketId: { in: candidates.map((t) => t.id) }, template: 'GET_READY' },
      select: { ticketId: true },
    });
    const already = new Set(sent.map((s) => s.ticketId));
    for (const t of candidates) {
      const ahead = line.indexOf(t);
      if (t.aheadAtJoin <= hospital.getReadyAhead) continue;
      if (!shouldSendGetReady(ahead, already.has(t.id), hospital.getReadyAhead)) continue;
      await sendTemplate({ hospitalId: t.hospitalId, ticket: t, template: 'GET_READY', vars: { number: t.number, ahead, dept: deptName(t.department, t.language) } });
    }
  }
  emit.queueUpdated(department.hospitalId, department.id);
}

// ─── Creating tickets ───────────────────────────────────────────────────────

interface NewTicket {
  department: Department;
  journeyId: string;
  displayName: string;
  language: Language;
  priority: Priority;
  priorityReason: PriorityReason;
  channel: 'WALK_IN' | 'NEXT_STEP' | 'REFERRAL';
  parentTicketId?: string | null;
  /** Set on the ticket created when a referred patient arrives. */
  referralId?: string | null;
  actorId: string;
  auditAction: string;
  auditDetail?: Record<string, string | number | null>;
  now?: Date;
}

/** Creates a checked-in ticket in a department (the phone number stays on the journey). */
export async function createTicket(input: NewTicket): Promise<FullTicket> {
  if (!input.department.isOpen) throw new HttpError(409, `${input.department.nameEn} is closed`);
  const now = input.now ?? new Date();
  const created = await prisma.ticket.create({
    data: {
      hospitalId: input.department.hospitalId,
      departmentId: input.department.id,
      journeyId: input.journeyId,
      publicToken: randomToken(),
      number: await nextTicketNumber(input.department.id),
      displayName: input.displayName,
      language: input.language,
      priority: input.priority,
      priorityReason: input.priorityReason,
      channel: input.channel,
      status: 'CHECKED_IN',
      parentTicketId: input.parentTicketId ?? null,
      referralId: input.referralId ?? null,
      sortKey: now.getTime(),
      joinedAt: now,
      checkedInAt: now,
    },
  });
  const line = await waitingOrder(input.department.id);
  const ahead = Math.max(0, line.findIndex((x) => x.id === created.id));
  const ticket = await prisma.ticket.update({ where: { id: created.id }, data: { aheadAtJoin: ahead }, include: ticketInclude });
  await audit({
    hospitalId: ticket.hospitalId,
    actorId: input.actorId,
    action: input.auditAction,
    ticketId: ticket.id,
    detail: { department: input.department.code, priority: input.priority, reason: input.priorityReason, ...input.auditDetail },
  });
  await touchJourney(input.journeyId, now);
  return ticket;
}

/**
 * Reception starts a journey (POST /api/journeys, and the older POST /api/walk-ins): a journey with
 * a code at the staff member's facility, its first ticket (checked in, can be called), an optional
 * first Ready Check, and the JOURNEY_STARTED SMS with the code and the patient-page link.
 */
export async function startJourney(
  staff: Staff,
  input: {
    departmentId: string;
    displayName: string;
    phone: string | null;
    language: Language;
    priority: Priority;
    priorityReason: PriorityReason;
    readyCheck?: ReadyCheckInput;
  },
) {
  const department = await prisma.department.findFirst({ where: { id: input.departmentId, hospitalId: staff.hospitalId } });
  if (!department) throw notFound('Department not found');
  // Checked before the journey exists, so a closed department leaves no empty journey behind.
  if (!department.isOpen) throw new HttpError(409, `${department.nameEn} is closed`);
  const journey = await createJourney({ startHospitalId: staff.hospitalId, displayName: input.displayName, phone: input.phone, language: input.language });
  const ticket = await createTicket({ ...input, department, journeyId: journey.id, channel: 'WALK_IN', actorId: staff.id, auditAction: 'REGISTERED', auditDetail: { journeyCode: journey.code } });

  let readyCheck: ReadyCheckView = readyCheckView({ startHospitalId: journey.startHospitalId, readyCheckItems: [], referrals: [] });
  if (input.readyCheck && Object.keys(input.readyCheck).length) readyCheck = (await updateReadyCheck(staff, journey.id, input.readyCheck)).readyCheck;

  const hospital = await hospitalOf(staff.hospitalId);
  const available = await servingStaffCount(department.id);
  const estimate = estimateWaitMinutes(ticket.aheadAtJoin, avgMinutesOf(department, hospital), available);
  await sendTemplate({
    hospitalId: ticket.hospitalId,
    ticket,
    template: 'JOURNEY_STARTED',
    vars: { code: journey.code, number: ticket.number, ahead: ticket.aheadAtJoin, wait: waitPhrase(journey.language, estimate), link: patientUrl(journey.token) },
  });
  await emitTicket(ticket);
  await afterQueueChange(department);
  return { journey, ticket, readyCheck, peopleAhead: ticket.aheadAtJoin, estimateMinutes: estimate };
}

/** The older name, kept for the walk-in route and the demo "advance" button. */
export const registerWalkIn = startJourney;

// ─── Serving: the staff member's current patient ────────────────────────────

/** The patient a staff member is serving now (called or in consultation). */
export async function currentTicketOf(staffId: string): Promise<FullTicket | null> {
  return prisma.ticket.findFirst({
    where: { staffId, status: { in: ['CALLED', 'IN_CONSULTATION'] } },
    orderBy: { calledAt: 'desc' },
    include: ticketInclude,
  });
}

async function mustCurrent(staff: Staff, allowed: Ticket['status'][] = ['CALLED', 'IN_CONSULTATION']) {
  const t = await currentTicketOf(staff.id);
  if (!t || !allowed.includes(t.status)) throw new HttpError(409, 'You have no patient in that state right now');
  return t;
}

/** A referral is made from the ticket the staff member is serving now, and only from that one. */
export async function mustCurrentTicket(staff: Staff, ticketId: string) {
  const t = await currentTicketOf(staff.id);
  if (!t || t.id !== ticketId) throw new HttpError(409, 'You can only refer the patient you are serving now');
  return t;
}

/** Staff status follows the work: start -> In consultation, finish -> Available (only from those two). */
export async function autoStatus(staff: Staff, to: 'AVAILABLE' | 'IN_CONSULTATION') {
  const fresh = await prisma.staff.findUniqueOrThrow({ where: { id: staff.id } });
  const from = to === 'IN_CONSULTATION' ? 'AVAILABLE' : 'IN_CONSULTATION';
  if (fresh.status !== from) return;
  await prisma.staff.update({ where: { id: staff.id }, data: { status: to } });
  emit.staffStatus(staff.hospitalId, staff.id, to);
}

/** Puts the call on the TV and sends the "your turn" SMS. */
async function announceCall(t: FullTicket, staff: StaffWithRoom) {
  const room = staff.room?.name;
  if (!room) throw new HttpError(400, 'You have no room assigned. Ask an admin to assign one.');
  const at = new Date();
  await prisma.callLog.create({ data: { hospitalId: t.hospitalId, ticketNumber: t.number, room, staffName: staff.fullName, at } });
  emit.callNew(t.hospitalId, { ticketNumber: t.number, room, staffName: staff.fullName, at: at.toISOString() });
  await sendTemplate({ hospitalId: t.hospitalId, ticket: t, template: 'CALLED', vars: { number: t.number, room } });
}

/**
 * Rule: "Call next" picks the first checked-in ticket of the staff member's department whose
 * preferred staff is empty or this person. A patient still in consultation is finished first.
 */
export async function callNext(staff: Staff) {
  if (!staff.departmentId) throw new HttpError(400, 'You are not assigned to a department');
  const me = await staffWithRoom(staff.id);
  if (!me.room) throw new HttpError(400, 'You have no room assigned. Ask an admin to assign one.');
  const current = await currentTicketOf(staff.id);
  if (current?.status === 'CALLED') {
    throw new HttpError(409, `${current.number} is already called. Start, mark no-show or finish first.`);
  }
  if (current?.status === 'IN_CONSULTATION') await finishTicket(staff);

  // Two staff (or one person double-clicking) may call at the same moment. The pick and the claim
  // run in one transaction holding a row lock on the department (SELECT ... FOR UPDATE), so calls
  // in one department happen one after another: never the same patient twice, never two patients
  // for one person. The lock is held for a few milliseconds; SMS and live events run after commit.
  const departmentId = staff.departmentId;
  const nextId = await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Department" WHERE id = ${departmentId} FOR UPDATE`;
      const mine = await tx.ticket.findFirst({ where: { staffId: staff.id, status: { in: ['CALLED', 'IN_CONSULTATION'] } }, select: { number: true } });
      if (mine) throw new HttpError(409, `${mine.number} is already called. Start, mark no-show or finish first.`);
      const checkedIn = await tx.ticket.findMany({ where: { departmentId, status: 'CHECKED_IN' } });
      const next = pickNextTicket(checkedIn, staff.id);
      if (!next) throw new HttpError(404, 'No one is waiting');
      await tx.ticket.update({ where: { id: next.id }, data: { status: 'CALLED', staffId: staff.id, calledAt: new Date() } });
      return next.id;
    },
    // Wait longer than Prisma's 2 s default for a connection at a busy moment, rather than fail the click.
    { maxWait: 10_000, timeout: 10_000 },
  );
  const t = await loadTicket(nextId);
  await audit({ hospitalId: t.hospitalId, actorId: staff.id, action: 'CALLED', ticketId: t.id });
  await touchJourney(t.journeyId);
  await announceCall(t, me);
  await emitTicket(t);
  await afterQueueChange(t.department);
  return t;
}

export async function startTicket(staff: Staff) {
  const t = await mustCurrent(staff, ['CALLED']);
  const updated = await prisma.ticket.update({ where: { id: t.id }, data: { status: 'IN_CONSULTATION', startedAt: new Date() }, include: ticketInclude });
  await audit({ hospitalId: t.hospitalId, actorId: staff.id, action: 'STARTED', ticketId: t.id });
  await touchJourney(t.journeyId);
  await autoStatus(staff, 'IN_CONSULTATION');
  await emitTicket(updated);
  await afterQueueChange(t.department);
  return updated;
}

export async function finishTicket(staff: Staff) {
  const t = await mustCurrent(staff);
  const now = new Date();
  // Conditional update: a double click finishes the ticket once (one audit row, one feedback SMS).
  const claimed = await prisma.ticket.updateMany({
    where: { id: t.id, status: { in: ['CALLED', 'IN_CONSULTATION'] } },
    data: { status: 'DONE', startedAt: t.startedAt ?? now, finishedAt: now },
  });
  if (!claimed.count) throw new HttpError(409, 'You have no patient in that state right now');
  const updated = await loadTicket(t.id);
  await audit({ hospitalId: t.hospitalId, actorId: staff.id, action: 'FINISHED', ticketId: t.id });
  await autoStatus(staff, 'AVAILABLE');
  await closeJourneyIfDone(updated, true, now);
  await emitTicket(updated);
  await afterQueueChange(t.department);
  return updated;
}

/**
 * Rule (next step): the current ticket becomes REFERRED and a new ticket is created in the target
 * department in the same journey, same priority, already checked in, linked by parentTicketId.
 * The patient's page shows the new ticket; an SMS gives its link.
 */
export async function referCurrent(staff: Staff, targetDepartmentId: string) {
  const t = await mustCurrent(staff);
  const target = await prisma.department.findFirst({ where: { id: targetDepartmentId, hospitalId: t.hospitalId } });
  if (!target) throw notFound('Department not found');
  if (target.id === t.departmentId) throw new HttpError(400, 'Choose another department');
  if (!target.isOpen) throw new HttpError(409, `${target.nameEn} is closed`);
  const journey = await mustBeOpen(t.journey);

  const now = new Date();
  const referred = await prisma.ticket.update({
    where: { id: t.id },
    data: { status: 'REFERRED', startedAt: t.startedAt ?? now, finishedAt: now },
    include: ticketInclude,
  });
  await audit({ hospitalId: t.hospitalId, actorId: staff.id, action: 'REFERRED', ticketId: t.id, detail: { to: target.code } });

  const child = await createTicket({
    department: target,
    journeyId: t.journeyId,
    displayName: t.displayName,
    language: t.language,
    priority: t.priority,
    priorityReason: t.priorityReason,
    channel: 'NEXT_STEP',
    parentTicketId: t.id,
    actorId: staff.id,
    auditAction: 'NEXT_STEP_CREATED',
  });
  await sendTemplate({
    hospitalId: child.hospitalId,
    ticket: child,
    template: 'NEXT_STEP',
    vars: { number: child.number, dept: deptName(target, journey.language), link: patientUrl(journey.token) },
  });
  await autoStatus(staff, 'AVAILABLE');
  await emitTicket(referred);
  await emitTicket(child);
  await afterQueueChange(t.department);
  await afterQueueChange(target);
  return child;
}

/**
 * Marks a called patient who did not come as NO_SHOW.
 * Rule: only after the grace period (Hospital.graceMinutes, default 10) since the call.
 */
export async function markNoShow(ticketId: string, staff: Staff, now = new Date()) {
  const t = await loadTicketFor(ticketId, staff);
  if (t.status !== 'CALLED' || !t.calledAt) throw new HttpError(409, 'Only a called ticket can be marked no-show');
  const hospital = await hospitalOf(t.hospitalId);
  if (!isPastGrace(t.calledAt, now, hospital.graceMinutes)) {
    throw new HttpError(409, `No-show is possible ${hospital.graceMinutes} minutes after the call`);
  }
  const updated = await prisma.ticket.update({ where: { id: t.id }, data: { status: 'NO_SHOW', finishedAt: now }, include: ticketInclude });
  await audit({ hospitalId: t.hospitalId, actorId: staff.id, action: 'NO_SHOW', ticketId: t.id });
  if (t.staffId) await autoStatus(await prisma.staff.findUniqueOrThrow({ where: { id: t.staffId } }), 'AVAILABLE');
  await closeJourneyIfDone(updated, false);
  await emitTicket(updated);
  await afterQueueChange(t.department);
  return updated;
}

/** Calls the same patient again: the TV chimes again and the SMS is repeated. */
export async function callAgain(ticketId: string, staff: Staff) {
  const t = await loadTicketFor(ticketId, staff);
  if (t.status !== 'CALLED' || !t.staffId) throw new HttpError(409, 'Only a called ticket can be called again');
  await audit({ hospitalId: t.hospitalId, actorId: staff.id, action: 'CALLED_AGAIN', ticketId: t.id });
  await announceCall(t, await staffWithRoom(t.staffId));
  return t;
}

// ─── Reception: cancel, priority and order ──────────────────────────────────

/** Rule: only WAITING or CHECKED_IN tickets can be cancelled. A reason is required. */
export async function cancelTicket(ticketId: string, staff: Staff, reason: string) {
  const t = await loadTicketFor(ticketId, staff);
  if (!canCancel(t.status)) throw new HttpError(409, `Ticket ${t.number} can no longer be cancelled`);
  const updated = await prisma.ticket.update({ where: { id: t.id }, data: { status: 'CANCELLED', finishedAt: new Date() }, include: ticketInclude });
  await audit({ hospitalId: t.hospitalId, actorId: staff.id, action: 'CANCELLED', ticketId: t.id, reason });
  await closeJourneyIfDone(updated, false);
  await emitTicket(updated);
  await afterQueueChange(t.department);
  return updated;
}

export async function setPriority(ticketId: string, staff: Staff, priority: Priority, priorityReason: PriorityReason, reason: string) {
  const t = await loadTicketFor(ticketId, staff);
  if (!['WAITING', 'CHECKED_IN'].includes(t.status)) throw new HttpError(409, 'Only waiting tickets can change priority');
  const updated = await prisma.ticket.update({ where: { id: t.id }, data: { priority, priorityReason }, include: ticketInclude });
  await audit({ hospitalId: t.hospitalId, actorId: staff.id, action: 'PRIORITY_CHANGED', ticketId: t.id, reason, detail: { from: t.priority, to: priority, priorityReason } });
  await emitTicket(updated);
  await afterQueueChange(t.department);
  return updated;
}

/** Rule: reorder swaps sortKey with the neighbour of the same priority, and needs a reason. */
export async function reorder(ticketId: string, direction: 'UP' | 'DOWN', reason: string, staff: Staff) {
  const t = await loadTicketFor(ticketId, staff);
  const line = await waitingLine(t.departmentId);
  const index = line.findIndex((x) => x.id === t.id);
  if (index < 0) throw new HttpError(409, 'Only waiting tickets can be moved');
  const neighbour = line[direction === 'UP' ? index - 1 : index + 1];
  if (!neighbour || neighbour.priority !== t.priority) {
    throw new HttpError(409, `${t.number} is already ${direction === 'UP' ? 'first' : 'last'} in its priority group`);
  }
  await prisma.$transaction([
    prisma.ticket.update({ where: { id: t.id }, data: { sortKey: neighbour.sortKey } }),
    prisma.ticket.update({ where: { id: neighbour.id }, data: { sortKey: t.sortKey } }),
  ]);
  await audit({ hospitalId: t.hospitalId, actorId: staff.id, action: `MOVED_${direction}`, ticketId: t.id, reason, detail: { swappedWith: neighbour.number } });
  await afterQueueChange(t.department);
}

// ─── Staff status ───────────────────────────────────────────────────────────

/**
 * Sets a staff member's status (by themselves or by reception).
 * Rule: when a department goes from "someone serving" to "no one serving" (or back), every waiting
 * patient with a phone gets one SMS with the new estimate. Smaller changes do not send SMS:
 * the patient page always shows the live estimate.
 */
export async function setStaffStatus(target: Staff, status: StaffStatus, backAt: Date | null, actor: Staff) {
  const before = target.departmentId ? await servingStaffCount(target.departmentId) : 0;
  const updated = await prisma.staff.update({ where: { id: target.id }, data: { status, backAt: status === 'AVAILABLE' ? null : backAt } });
  await audit({
    hospitalId: target.hospitalId,
    actorId: actor.id,
    action: 'STAFF_STATUS',
    entityType: 'Staff',
    entityId: target.id,
    detail: { staff: target.fullName, from: target.status, to: status },
  });
  emit.staffStatus(updated.hospitalId, updated.id, status);
  if (!updated.departmentId || target.status === status) return updated;

  const department = await prisma.department.findUniqueOrThrow({ where: { id: updated.departmentId } });
  const after = await servingStaffCount(department.id);
  if ((before > 0) !== (after > 0) && isServingStatus(target.status) !== isServingStatus(status)) {
    const [line, hospital] = await Promise.all([waitingLine(department.id), hospitalOf(department.hospitalId)]);
    for (const [ahead, t] of line.entries()) {
      const est = estimateWaitMinutes(ahead, avgMinutesOf(department, hospital), after);
      await sendTemplate({ hospitalId: t.hospitalId, ticket: t, template: 'WAIT_CHANGED', vars: { number: t.number, wait: waitPhrase(t.language, est) } });
    }
  }
  await afterQueueChange(department);
  return updated;
}

// ─── Daily close ────────────────────────────────────────────────────────────

/**
 * At closing time: tickets still waiting or called are closed (status CLOSED) and patients with a
 * phone get the next opening time. Patients already in consultation are left alone.
 */
export async function closeDepartmentDay(department: Department, hospital: Hospital, now = new Date(), actorId: string | null = null) {
  const open = await prisma.ticket.findMany({
    where: { departmentId: department.id, status: { in: ['WAITING', 'CHECKED_IN', 'CALLED'] } },
    include: ticketInclude,
  });
  const opening = nextOpening(department.opensAt, now);
  for (const t of open) {
    const updated = await prisma.ticket.update({ where: { id: t.id }, data: { status: 'CLOSED', finishedAt: now }, include: ticketInclude });
    await audit({ hospitalId: hospital.id, actorId, action: 'DAY_CLOSED', ticketId: t.id });
    const day = (t.language === 'EN' ? en : rw).days[opening.day];
    await sendTemplate({ hospitalId: hospital.id, ticket: t, template: 'DAY_CLOSED', vars: { number: t.number, dept: deptName(department, t.language), day, time: opening.time } });
    await closeJourneyIfDone(updated, false, now);
    await emitTicket(updated);
  }
  await prisma.department.update({ where: { id: department.id }, data: { lastClosedOn: kigaliDate(now) } });
  emit.queueUpdated(hospital.id, department.id);
  return open.length;
}
