// All queue state changes live here. Every change:
//   1. updates the ticket,
//   2. writes an audit-log row,
//   3. queues an SMS when it matters (journeys with a phone number),
//   4. moves the journey's last activity (and so its expiry),
//   5. emits Socket.IO events so every screen refetches (staff, TV, patient page).
// The ordering, estimate and grace rules themselves are in packages/shared.
import type { ArrivalPathway, CheckInChannel, Department, Hospital, InsuranceType, Language, Priority, PriorityReason, Staff, StaffStatus, Ticket } from '@prisma/client';
import type { ReadyCheckView, RoomChoiceView, RoomLoad } from '@umurongo/shared';
import {
  ASSIGNABLE_STATUSES,
  assignRoom,
  assignableRooms,
  canCancel,
  kigaliMidnight,
  labTransition,
  needsOverrideReason,
  placeReturning,
  roomNumberOf,
  roomReason,
  displayNumber,
  roomLabel,
  pickNextForRoom,
  estimateWaitMinutes,
  formatTicketNumber,
  isPastGrace,
  isServingStatus,
  kigaliDate,
  nextOpening,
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
import { notifyHandoff } from './notify';
import { closeJourneyIfDone, createJourney, mustBeOpen, readyCheckView, touchJourney, updateReadyCheck, type ReadyCheckInput } from './journeys';
import { avgMinutesOf, hospitalOf, servingInRoom, servingStaffCount, ticketInclude, waitingLine, waitingOrder, type FullTicket } from './views';

type StaffWithRoom = Staff & { room?: { name: string; nameRw: string } | null };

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

/**
 * Rule: one visit number per visit at a facility (e.g. 21), from a daily counter per facility, reset
 * each day. One SQL UPDATE, so two receptionists never give out the same number.
 */
export async function nextVisitNumber(hospitalId: string): Promise<number> {
  const today = kigaliToday().toISOString().slice(0, 10);
  const rows = await prisma.$queryRaw<{ visitCounter: number }[]>`
    UPDATE "Hospital"
    SET "visitCounter" = CASE WHEN "visitCounterDate" = ${today}::date THEN "visitCounter" + 1 ELSE 1 END,
        "visitCounterDate" = ${today}::date,
        "updatedAt" = now()
    WHERE id = ${hospitalId}
    RETURNING "visitCounter"`;
  if (!rows[0]) throw notFound('Facility not found');
  return rows[0].visitCounter;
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
  const [all, hospital] = await Promise.all([waitingLine(department.id), hospitalOf(department.hospitalId)]);
  // Each consultation room has its own line; everyone else is in the department's general line.
  const lines = new Map<string | null, typeof all>();
  for (const t of all) lines.set(t.roomId, [...(lines.get(t.roomId) ?? []), t]);
  for (const line of lines.values()) await sendGetReady(line, hospital.getReadyAhead);
  emit.queueUpdated(department.hospitalId, department.id);
}

async function sendGetReady(line: FullTicket[], getReadyAhead: number) {
  const candidates = line.slice(0, getReadyAhead + 1).filter((t) => t.journey.phone);
  if (candidates.length) {
    const hospital = { getReadyAhead };
    const sent = await prisma.smsMessage.findMany({
      where: { ticketId: { in: candidates.map((t) => t.id) }, template: 'GET_READY' },
      select: { ticketId: true },
    });
    const already = new Set(sent.map((s) => s.ticketId));
    for (const t of candidates) {
      const ahead = line.indexOf(t);
      if (t.aheadAtJoin <= hospital.getReadyAhead) continue;
      if (!shouldSendGetReady(ahead, already.has(t.id), hospital.getReadyAhead)) continue;
      await sendTemplate({ hospitalId: t.hospitalId, ticket: t, template: 'GET_READY', vars: { number: displayNumber(t), ahead, dept: t.room ? roomLabel(t.room, t.language) : deptName(t.department, t.language) } });
    }
  }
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
  /** The visit number at this facility (copied to every ticket of the visit here). */
  visitNumber?: number | null;
  /** Consultation room (triage assignment, or the room a patient returns to with results). */
  roomId?: string | null;
  returning?: boolean;
  /** Place in line; defaults to the join time (a returning patient gets an earlier one). */
  sortKey?: number;
  /** Null when the patient did it (self check-in). */
  actorId: string | null;
  auditAction: string;
  auditDetail?: Record<string, string | number | boolean | null>;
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
      visitNumber: input.visitNumber ?? null,
      roomId: input.roomId ?? null,
      returning: input.returning ?? false,
      sortKey: input.sortKey ?? now.getTime(),
      joinedAt: now,
      checkedInAt: now,
    },
  });
  const line = await waitingOrder(input.department.id, input.roomId ?? null);
  const ahead = Math.max(0, line.findIndex((x) => x.id === created.id));
  const ticket = await prisma.ticket.update({ where: { id: created.id }, data: { aheadAtJoin: ahead }, include: ticketInclude });
  await audit({
    hospitalId: ticket.hospitalId,
    actorId: input.actorId,
    action: input.auditAction,
    ticketId: ticket.id,
    detail: { department: input.department.code, visitNumber: input.visitNumber ?? null, room: ticket.room?.name ?? null, priority: input.priority, reason: input.priorityReason, ...input.auditDetail },
  });
  await touchJourney(input.journeyId, now);
  await notifyHandoff(ticket, input.actorId);
  return ticket;
}

/**
 * Reception starts a journey (POST /api/journeys, and the older POST /api/walk-ins): a journey with
 * a code at the staff member's facility, its first ticket (checked in, can be called), an optional
 * first Ready Check, and the JOURNEY_STARTED SMS with the code and the patient-page link.
 */
export async function startJourney(
  staff: Staff,
  input: NewVisit & {
    /** Without one: triage when the facility has an open triage, else the first open consultation. */
    departmentId?: string;
    readyCheck?: ReadyCheckInput;
  },
) {
  const department = input.departmentId
    ? await prisma.department.findFirst({ where: { id: input.departmentId, hospitalId: staff.hospitalId } })
    : await entryDepartment(staff.hospitalId);
  if (!department) throw notFound('Department not found');
  const { readyCheck, ...visit } = input;
  return startVisit(staff.hospitalId, staff.id, department, visit, readyCheck && Object.keys(readyCheck).length ? (id) => updateReadyCheck(staff, id, readyCheck) : undefined);
}

export interface NewVisit {
  displayName: string;
  phone: string | null;
  language: Language;
  priority: Priority;
  priorityReason: PriorityReason;
  /** Administrative route only: never changes the priority above. Insurance TYPE only. */
  arrivalPathway?: ArrivalPathway;
  insurance?: InsuranceType | null;
  checkInChannel?: CheckInChannel;
}

/** A new visit at a facility, from reception (actorId) or from the patient's own phone (actorId null). */
export async function startVisit(hospitalId: string, actorId: string | null, department: Department, input: NewVisit, checkDocuments?: (journeyId: string) => Promise<{ readyCheck: ReadyCheckView }>) {
  // Checked before the journey exists, so a closed department leaves no empty journey behind.
  if (!department.isOpen) throw new HttpError(409, `${department.nameEn} is closed`);
  const journey = await createJourney({
    startHospitalId: hospitalId,
    displayName: input.displayName,
    phone: input.phone,
    language: input.language,
    arrivalPathway: input.arrivalPathway,
    insurance: input.insurance,
    checkInChannel: input.checkInChannel,
  });
  const visitNumber = await nextVisitNumber(hospitalId);
  const ticket = await createTicket({
    displayName: input.displayName,
    language: input.language,
    priority: input.priority,
    priorityReason: input.priorityReason,
    department,
    journeyId: journey.id,
    channel: 'WALK_IN',
    visitNumber,
    actorId,
    auditAction: 'REGISTERED',
    auditDetail: { journeyCode: journey.code, pathway: journey.arrivalPathway, insurance: journey.insurance, channel: journey.checkInChannel },
  });

  let readyCheck: ReadyCheckView = readyCheckView({ ...journey, readyCheckItems: [], referrals: [] });
  if (checkDocuments) readyCheck = (await checkDocuments(journey.id)).readyCheck;

  const hospital = await hospitalOf(hospitalId);
  const available = await servingStaffCount(department.id);
  const estimate = estimateWaitMinutes(ticket.aheadAtJoin, avgMinutesOf(department, hospital), available);
  await sendTemplate({
    hospitalId: ticket.hospitalId,
    ticket,
    template: 'JOURNEY_STARTED',
    vars: { code: journey.code, number: displayNumber(ticket), ahead: ticket.aheadAtJoin, wait: waitPhrase(journey.language, estimate), link: patientUrl(journey.token) },
  });
  await emitTicket(ticket);
  await afterQueueChange(department);
  return { journey, ticket, visitNumber, readyCheck, peopleAhead: ticket.aheadAtJoin, estimateMinutes: estimate };
}

/** Where a checked-in patient goes first: triage when the facility has one open, else the first open consultation. */
export async function entryDepartment(hospitalId: string) {
  const open = await prisma.department.findMany({ where: { hospitalId, isOpen: true, kind: { in: ['TRIAGE', 'CONSULTATION'] } }, orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }] });
  return open.find((d) => d.kind === 'TRIAGE') ?? open[0] ?? null;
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
  const roomRw = roomLabel(staff.room!, 'RW');
  // The TV and the SMS show the visit number patients know (e.g. 21), never the internal number.
  const number = displayNumber(t);
  await prisma.callLog.create({ data: { hospitalId: t.hospitalId, ticketNumber: number, room, roomRw, staffName: staff.fullName, at } });
  emit.callNew(t.hospitalId, { ticketNumber: number, room, roomRw, staffName: staff.fullName, at: at.toISOString() });
  await sendTemplate({ hospitalId: t.hospitalId, ticket: t, template: 'CALLED', vars: { number, room: roomLabel(staff.room!, t.journey.language) } });
}

/**
 * Rule: "Call next" picks from the staff member's department the first checked-in ticket for their
 * room or for no room, whose preferred staff is empty or this person (pickNextForRoom: clinical
 * priority, then their room's patients, then the general line). A patient still in consultation is
 * finished first.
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
      const next = pickNextForRoom(checkedIn, staff.id, me.roomId);
      if (!next) throw new HttpError(404, 'No one is waiting');
      // Conditional: staff may be confirming a pause for this patient at the same moment.
      const claimed = await tx.ticket.updateMany({ where: { id: next.id, status: 'CHECKED_IN' }, data: { status: 'CALLED', staffId: staff.id, calledAt: new Date(), pauseRequest: null, pauseRequestedAt: null } });
      if (!claimed.count) throw new HttpError(409, 'The line just changed. Please call again.');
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
  // Conditional: the call may have been marked as missed at this very moment.
  const claimed = await prisma.ticket.updateMany({ where: { id: t.id, status: 'CALLED', staffId: staff.id }, data: { status: 'IN_CONSULTATION', startedAt: new Date() } });
  if (!claimed.count) throw new HttpError(409, 'You have no patient in that state right now');
  const updated = await loadTicket(t.id);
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
    visitNumber: t.visitNumber,
    actorId: staff.id,
    auditAction: 'NEXT_STEP_CREATED',
  });
  await sendTemplate({
    hospitalId: child.hospitalId,
    ticket: child,
    template: 'NEXT_STEP',
    vars: { number: displayNumber(child), dept: deptName(target, journey.language), link: patientUrl(journey.token) },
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
  // A patient who already missed all their calls can be closed straight away.
  if (t.status !== 'MISSED' && (t.status !== 'CALLED' || !t.calledAt)) throw new HttpError(409, 'Only a called ticket can be marked no-show');
  const hospital = await hospitalOf(t.hospitalId);
  if (t.calledAt && !isPastGrace(t.calledAt, now, hospital.graceMinutes)) {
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
      await sendTemplate({ hospitalId: t.hospitalId, ticket: t, template: 'WAIT_CHANGED', vars: { number: displayNumber(t), wait: waitPhrase(t.language, est) } });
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
    where: { departmentId: department.id, status: { in: ['WAITING', 'CHECKED_IN', 'CALLED', 'PAUSED', 'MISSED'] } },
    include: ticketInclude,
  });
  const opening = nextOpening(department.opensAt, now);
  for (const t of open) {
    const updated = await prisma.ticket.update({ where: { id: t.id }, data: { status: 'CLOSED', finishedAt: now }, include: ticketInclude });
    await audit({ hospitalId: hospital.id, actorId, action: 'DAY_CLOSED', ticketId: t.id });
    const day = (t.language === 'EN' ? en : rw).days[opening.day];
    await sendTemplate({ hospitalId: hospital.id, ticket: t, template: 'DAY_CLOSED', vars: { number: displayNumber(t), dept: deptName(department, t.language), day, time: opening.time } });
    await closeJourneyIfDone(updated, false, now);
    await emitTicket(updated);
  }
  await prisma.department.update({ where: { id: department.id }, data: { lastClosedOn: kigaliDate(now) } });
  emit.queueUpdated(hospital.id, department.id);
  return open.length;
}

// ─── Triage: consultation room assignment ───────────────────────────────────

/**
 * The load of every active room of a consultation department, for assignRoom (packages/shared):
 * the doctor in the room and their status, patients waiting for the room, patients served today.
 */
export async function roomLoads(departmentId: string, now = new Date()): Promise<RoomLoad[]> {
  const since = kigaliMidnight(kigaliDate(now));
  const rooms = await prisma.room.findMany({
    where: { departmentId, active: true },
    include: { staff: { where: { active: true, role: { in: ['CLINICIAN', 'COUNTER'] } }, orderBy: { fullName: 'asc' } } },
    orderBy: { name: 'asc' },
  });
  const ids = rooms.map((r) => r.id);
  const [waiting, served] = await Promise.all([
    prisma.ticket.groupBy({ by: ['roomId'], where: { roomId: { in: ids }, status: { in: ['WAITING', 'CHECKED_IN'] } }, _count: { _all: true } }),
    prisma.ticket.groupBy({ by: ['staffId'], where: { staff: { roomId: { in: ids } }, status: { in: ['DONE', 'REFERRED', 'RESULTS_PROCESSING', 'RESULTS_READY'] }, finishedAt: { gte: since } }, _count: { _all: true } }),
  ]);
  return rooms.map((r) => {
    // A room's doctor: the one able to serve now, else whoever is assigned to the room.
    const doctor = r.staff.find((s) => ASSIGNABLE_STATUSES.includes(s.status)) ?? r.staff[0] ?? null;
    return {
      roomId: r.id,
      name: r.name,
      number: r.number,
      doctorStatus: doctor?.status ?? null,
      doctorName: doctor?.fullName ?? null,
      waiting: waiting.find((w) => w.roomId === r.id)?._count._all ?? 0,
      servedToday: r.staff.reduce((n, s) => n + (served.find((x) => x.staffId === s.id)?._count._all ?? 0), 0),
    };
  });
}

/** Consultation departments of a facility (triage sends patients to one of their rooms). */
export async function consultationDepartments(hospitalId: string) {
  return prisma.department.findMany({ where: { hospitalId, kind: 'CONSULTATION', rooms: { some: { active: true } } }, orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }] });
}

/** Triage screen: the suggestion with its reason, and every room with its load. */
export async function roomChoices(staff: Staff, departmentId?: string): Promise<RoomChoiceView> {
  const departments = await consultationDepartments(staff.hospitalId);
  const department = departmentId ? departments.find((d) => d.id === departmentId) : departments.find((d) => d.isOpen) ?? departments[0];
  if (!department) throw notFound('No consultation department with rooms here. Ask an admin to add rooms.');
  const loads = await roomLoads(department.id);
  const suggestion = assignRoom(loads);
  return {
    department: { id: department.id, code: department.code, nameEn: department.nameEn },
    departments: departments.map((d) => ({ id: d.id, code: d.code, nameEn: d.nameEn, isOpen: d.isOpen })),
    suggestion,
    rooms: loads
      .map((r) => ({ roomId: r.roomId, name: r.name, doctorName: r.doctorName ?? null, doctorStatus: r.doctorStatus, waiting: r.waiting, servedToday: r.servedToday, assignable: assignableRooms([r]).length > 0, reason: roomReason(r) }))
      .sort((a, b) => roomNumberOf(a) - roomNumberOf(b)),
  };
}

/**
 * Moves the patient being served to a consultation room's line: the current ticket ends (REFERRED)
 * and a ticket for that room is created (same visit number, same priority). Shared by triage
 * assignment and "send to another room". The room must have a doctor who is Available or In
 * consultation. Sends ROOM_ASSIGNED by SMS and updates every screen.
 */
async function moveToRoom(staff: Staff, current: FullTicket, room: { roomId: string; name: string }, department: Department, audited: { action: string; reason: string | null; detail: Record<string, string | number | boolean | null> }) {
  const journey = await mustBeOpen(current.journey);
  const now = new Date();
  const claimed = await prisma.ticket.updateMany({ where: { id: current.id, status: { in: ['CALLED', 'IN_CONSULTATION'] } }, data: { status: 'REFERRED', startedAt: current.startedAt ?? now, finishedAt: now } });
  if (!claimed.count) throw new HttpError(409, 'You have no patient in that state right now');
  const child = await createTicket({
    department,
    journeyId: current.journeyId,
    displayName: current.displayName,
    language: current.language,
    priority: current.priority,
    priorityReason: current.priorityReason,
    channel: 'NEXT_STEP',
    parentTicketId: current.id,
    visitNumber: current.visitNumber,
    roomId: room.roomId,
    actorId: staff.id,
    auditAction: 'NEXT_STEP_CREATED',
    now,
  });
  await audit({ hospitalId: staff.hospitalId, actorId: staff.id, action: audited.action, ticketId: child.id, reason: audited.reason, detail: { from: current.number, room: room.name, ...audited.detail } });
  await sendTemplate({ hospitalId: child.hospitalId, ticket: child, template: 'ROOM_ASSIGNED', vars: { number: displayNumber(child), room: roomLabel(child.room!, journey.language), ahead: child.aheadAtJoin } });
  await autoStatus(staff, 'AVAILABLE');
  await emitTicket({ ...current, status: 'REFERRED' });
  await emitTicket(child);
  emit.journeyUpdated(journey.token, journey.status);
  await afterQueueChange(current.department);
  await afterQueueChange(department);
  return child;
}

/**
 * Triage assigns the patient being served to a consultation room. Rule (assignRoom): the suggestion
 * is the room with the lowest load; choosing another room needs a reason. Every assignment is
 * audited with the suggestion, the choice and the reason.
 */
export async function assignFromTriage(staff: Staff, input: { departmentId: string; roomId: string; reason?: string | null }) {
  const current = await mustCurrent(staff);
  if (current.department.kind !== 'TRIAGE') throw new HttpError(409, 'Room assignment is done at triage');
  const choices = await roomChoices(staff, input.departmentId);
  const chosen = choices.rooms.find((r) => r.roomId === input.roomId);
  if (!chosen) throw notFound('Room not found');
  if (!chosen.assignable) throw new HttpError(409, `${chosen.name}: the doctor is not available. Choose another room.`);
  const overridden = needsOverrideReason(choices.suggestion?.roomId ?? null, chosen.roomId);
  const reason = input.reason?.trim() || null;
  if (overridden && (!reason || reason.length < 3)) throw new HttpError(400, `reason: You chose ${chosen.name} instead of ${choices.suggestion!.name}. Please give a reason.`);
  const department = await prisma.department.findUniqueOrThrow({ where: { id: choices.department.id } });
  if (!department.isOpen) throw new HttpError(409, `${department.nameEn} is closed`);
  return moveToRoom(staff, current, chosen, department, {
    action: 'ROOM_ASSIGNED',
    reason: overridden ? reason : choices.suggestion?.reason ?? null,
    detail: { suggested: choices.suggestion?.name ?? null, suggestion: choices.suggestion?.reason ?? null, chosen: chosen.name, overridden, why: chosen.reason },
  });
}

/** A doctor sends the patient to another room of the same consultation department (reason required, audited). */
export async function transferRoom(staff: Staff, input: { roomId: string; reason: string }) {
  const current = await mustCurrent(staff);
  if (current.department.kind !== 'CONSULTATION') throw new HttpError(409, 'Only consultation rooms can send a patient to another room');
  const loads = await roomLoads(current.departmentId);
  const room = loads.find((r) => r.roomId === input.roomId);
  if (!room) throw notFound('Room not found');
  const me = await staffWithRoom(staff.id);
  if (room.roomId === me.roomId) throw new HttpError(400, 'Choose another room');
  if (!assignableRooms([room]).length) throw new HttpError(409, `${room.name}: the doctor is not available. Choose another room.`);
  return moveToRoom(staff, current, room, current.department, { action: 'ROOM_TRANSFER', reason: input.reason, detail: { why: roomReason(room) } });
}

// ─── Lab results loop ───────────────────────────────────────────────────────

/** The lab rule (labTransition in packages/shared) as an API answer: a step out of order is 409, not a crash. */
function labStep(from: Ticket['status'], action: 'SERVICE_DONE' | 'RESULTS_READY') {
  try {
    return labTransition(from, action);
  } catch {
    throw new HttpError(409, action === 'RESULTS_READY' ? (from === 'RESULTS_READY' ? 'These results are already marked ready' : 'Only results being processed can be marked ready') : 'Only the patient being served can be marked done');
  }
}

/**
 * Lab: "Service done" for the patient being served (sample taken). The ticket becomes
 * RESULTS_PROCESSING (status only, never results): the patient leaves the line, the visit stays
 * open, the lab counter is free for the next patient.
 */
export async function labServiceDone(staff: Staff) {
  const t = await mustCurrent(staff);
  if (t.department.kind !== 'LAB') throw new HttpError(409, 'Service done with results to come is for the lab');
  const to = labStep(t.status, 'SERVICE_DONE');
  const now = new Date();
  const claimed = await prisma.ticket.updateMany({ where: { id: t.id, status: t.status }, data: { status: to, startedAt: t.startedAt ?? now, finishedAt: now } });
  if (!claimed.count) throw new HttpError(409, 'You have no patient in that state right now');
  const updated = await loadTicket(t.id);
  await audit({ hospitalId: t.hospitalId, actorId: staff.id, action: 'LAB_SERVICE_DONE', ticketId: t.id });
  await touchJourney(t.journeyId, now);
  await autoStatus(staff, 'AVAILABLE');
  await emitTicket(updated);
  await afterQueueChange(t.department);
  return updated;
}

/** The room a patient returns to with results: the consultation room they came from at this facility. */
async function originRoom(t: FullTicket) {
  const consults = await prisma.ticket.findMany({
    where: { journeyId: t.journeyId, hospitalId: t.hospitalId, department: { kind: 'CONSULTATION' }, joinedAt: { lte: t.joinedAt } },
    include: { department: true, staff: true },
    orderBy: { joinedAt: 'desc' },
  });
  for (const c of consults) {
    const roomId = c.roomId ?? c.staff?.roomId ?? null;
    if (roomId) return { roomId, department: c.department };
  }
  return null;
}

/**
 * Lab: "Results ready" (status only). The lab ticket becomes RESULTS_READY and the patient gets a
 * RETURNING ticket in the SAME consultation room they came from, placed by the department's
 * returnPlacement (default right after the patient being seen now, ahead of new patients). If that
 * room's doctor is not available, assignRoom picks another room of the department (audited).
 */
export async function labResultsReady(staff: Staff, ticketId: string, now = new Date()) {
  const t = await loadTicketFor(ticketId, staff);
  if (t.departmentId !== staff.departmentId) throw notFound('Ticket not found');
  const to = labStep(t.status, 'RESULTS_READY');
  const journey = await mustBeOpen(t.journey, now);
  const origin = await originRoom(t);
  if (!origin) throw new HttpError(409, 'No consultation room to return to for this visit. Send the patient with "Next step" instead.');
  const loads = await roomLoads(origin.department.id, now);
  const same = loads.find((r) => r.roomId === origin.roomId);
  const room = same && assignableRooms([same]).length ? same : assignRoom(loads);
  if (!room) throw new HttpError(409, `No doctor is available in ${origin.department.nameEn} right now`);
  const fallback = room.roomId !== origin.roomId;

  const claimed = await prisma.ticket.updateMany({ where: { id: t.id, status: 'RESULTS_PROCESSING' }, data: { status: to } });
  if (!claimed.count) throw new HttpError(409, 'These results are already marked ready');
  const line = await waitingOrder(origin.department.id, room.roomId);
  const sortKey = placeReturning(line, t.priority, origin.department.returnPlacement, now);
  const back = await createTicket({
    department: origin.department,
    journeyId: t.journeyId,
    displayName: t.displayName,
    language: t.language,
    priority: t.priority,
    priorityReason: t.priorityReason,
    channel: 'NEXT_STEP',
    parentTicketId: t.id,
    visitNumber: t.visitNumber,
    roomId: room.roomId,
    returning: true,
    sortKey,
    actorId: staff.id,
    auditAction: 'RETURNING_WITH_RESULTS',
    auditDetail: { placement: origin.department.returnPlacement, fallback },
    now,
  });
  await audit({ hospitalId: t.hospitalId, actorId: staff.id, action: 'RESULTS_READY', ticketId: t.id, detail: { room: room.name, fallback, why: fallback ? `Doctor of the first room not available. ${roomReason(room)}` : null } });
  if (fallback) await audit({ hospitalId: t.hospitalId, actorId: staff.id, action: 'ROOM_ASSIGNED', ticketId: back.id, reason: 'Returning with results: the doctor of the first room is not available', detail: { chosen: room.name, overridden: false } });
  await sendTemplate({ hospitalId: t.hospitalId, ticket: back, template: 'RESULTS_READY', vars: { number: displayNumber(back), room: roomLabel(back.room!, journey.language) } });
  await emitTicket({ ...t, status: to });
  await emitTicket(back);
  emit.journeyUpdated(journey.token, journey.status);
  await afterQueueChange(t.department);
  await afterQueueChange(origin.department);
  return back;
}
