// Turns database rows into the API shapes in packages/shared/src/types.ts.
// Privacy: toQueueEntry never includes the phone; only toReceptionEntry does (from the journey).
import type { Department, Hospital, Prisma, Staff } from '@prisma/client';
import {
  ACTIVE_TICKET_STATUSES,
  SERVING_ROLES,
  buildJourney,
  displayNumber,
  canRequest,
  pauseStateOf,
  roomLabel,
  estimateWaitMinutes,
  queueProgress,
  sortQueue,
  type DepartmentSummary,
  type PublicTicketView,
  type QueueEntry,
  type ReceptionEntry,
  type StaffMe,
  type StaffPublic,
  type TvView,
} from '@umurongo/shared';
import { prisma } from '../db';
import { notFound } from '../http';
import { shared } from './live-cache';

export const ticketInclude = {
  department: true,
  staff: { include: { room: true } },
  parentTicket: { select: { number: true } },
  // The consultation room chosen at triage (or the room a patient returns to with results).
  room: true,
  // The journey carries the phone number (SMS) and the patient-page token. Views pick fields
  // explicitly, so the phone only ever reaches toReceptionEntry.
  journey: true,
} satisfies Prisma.TicketInclude;

export type FullTicket = Prisma.TicketGetPayload<{ include: typeof ticketInclude }>;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const lines = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

/** Who serves a line. Receptionists only count for the reception line (the one they are assigned to). */
const LINE_ROLES: Staff['role'][] = [...SERVING_ROLES, 'RECEPTIONIST'];

/** Statuses that count as "serving the queue" (see isServingStatus in packages/shared). */
export const SERVING_STATUSES = ['AVAILABLE', 'IN_CONSULTATION'] as const;

export async function servingStaffCount(departmentId: string) {
  return prisma.staff.count({ where: { departmentId, active: true, role: { in: LINE_ROLES }, status: { in: [...SERVING_STATUSES] } } });
}

export async function onDutyStaffCount(departmentId: string) {
  return prisma.staff.count({ where: { departmentId, active: true, role: { in: LINE_ROLES }, status: { not: 'OFF_DUTY' } } });
}

export const avgMinutesOf = (d: Pick<Department, 'avgMinutes'>, h: Pick<Hospital, 'defaultConsultMinutes'>) =>
  d.avgMinutes ?? h.defaultConsultMinutes;

export async function hospitalOf(id: string) {
  const h = await prisma.hospital.findUnique({ where: { id } });
  if (!h) throw notFound('Hospital not found');
  return h;
}

/**
 * Which line: `undefined` = the whole department (queue board, reorder); `null` = the department's
 * general line (no room); a room id = the line of that consultation room.
 */
export type LineScope = string | null | undefined;
const roomWhere = (roomId: LineScope) => (roomId === undefined ? {} : { roomId });

/** The waiting line of a department (or one of its lines) in call order (EMERGENCY, PRIORITY, then place in line). */
export async function waitingLine(departmentId: string, roomId?: LineScope) {
  const tickets = await prisma.ticket.findMany({
    where: { departmentId, status: { in: ['WAITING', 'CHECKED_IN'] }, ...roomWhere(roomId) },
    include: ticketInclude,
  });
  return sortQueue(tickets);
}

/**
 * The same line, but only the columns the order needs. Patient pages and the TV use this: they
 * are asked for on every change of a line, so loading every waiting ticket with its joins made
 * one event cost (pages x tickets) joined rows. See PERFORMANCE.md.
 */
export async function waitingOrder(departmentId: string, roomId?: LineScope) {
  const tickets = await prisma.ticket.findMany({
    where: { departmentId, status: { in: ['WAITING', 'CHECKED_IN'] }, ...roomWhere(roomId) },
    select: { id: true, number: true, visitNumber: true, roomId: true, priority: true, status: true, sortKey: true },
  });
  return sortQueue(tickets);
}

/** Staff serving one consultation room (Available or In consultation). */
export async function servingInRoom(roomId: string) {
  return prisma.staff.count({ where: { roomId, active: true, role: { in: LINE_ROLES }, status: { in: [...SERVING_STATUSES] } } });
}

/** A ticket as clinicians, counters and the queue board see it. No phone number. */
export function toQueueEntry(t: FullTicket): QueueEntry {
  return {
    id: t.id,
    number: t.number,
    visitNumber: t.visitNumber,
    displayNumber: displayNumber(t),
    status: t.status,
    priority: t.priority,
    priorityReason: t.priorityReason,
    channel: t.channel,
    displayName: t.displayName,
    language: t.language,
    departmentId: t.departmentId,
    departmentCode: t.department.code,
    sortKey: t.sortKey,
    joinedAt: t.joinedAt.toISOString(),
    calledAt: iso(t.calledAt),
    startedAt: iso(t.startedAt),
    staffId: t.staffId,
    staffName: t.staff?.fullName ?? null,
    roomName: t.room?.name ?? t.staff?.room?.name ?? null,
    fromNumber: t.parentTicket?.number ?? null,
    assignedRoomId: t.roomId,
    assignedRoomName: t.room?.name ?? null,
    returning: t.returning,
    pauseState: pauseStateOf(t),
    pausedAt: iso(t.pausedAt),
    missCount: t.missCount,
  };
}

/** Reception only: adds the phone number (from the journey), the ticket link token and the journey code. */
export function toReceptionEntry(t: FullTicket): ReceptionEntry {
  return { ...toQueueEntry(t), phone: t.journey.phone, publicToken: t.publicToken, journeyCode: t.journey.code };
}

type StaffWithRefs = Staff & { department?: Department | null; room?: { name: string } | null };

export function toStaffPublic(s: StaffWithRefs, currentTicketNumber: string | null = null): StaffPublic {
  return {
    id: s.id,
    fullName: s.fullName,
    title: s.title,
    role: s.role,
    status: s.status,
    backAt: iso(s.backAt),
    departmentId: s.departmentId,
    departmentCode: s.department?.code ?? null,
    departmentNameEn: s.department?.nameEn ?? null,
    roomName: s.room?.name ?? null,
    currentTicketNumber,
  };
}

/** Staff of a hospital (or one department) with the ticket each one is serving now. */
export async function listStaff(where: Prisma.StaffWhereInput): Promise<StaffPublic[]> {
  const staff = await prisma.staff.findMany({
    where: { active: true, ...where },
    include: { department: true, room: true },
    orderBy: [{ department: { sortOrder: 'asc' } }, { fullName: 'asc' }],
  });
  const serving = await prisma.ticket.findMany({
    where: { staffId: { in: staff.map((s) => s.id) }, status: { in: ['CALLED', 'IN_CONSULTATION'] } },
    select: { staffId: true, number: true },
  });
  const current = new Map(serving.map((t) => [t.staffId, t.number]));
  return staff.map((s) => toStaffPublic(s, current.get(s.id) ?? null));
}

export async function staffMe(staffId: string): Promise<StaffMe> {
  const s = await prisma.staff.findUniqueOrThrow({ where: { id: staffId }, include: { department: true, room: true, hospital: true } });
  const current = await prisma.ticket.findFirst({ where: { staffId, status: { in: ['CALLED', 'IN_CONSULTATION'] } }, select: { number: true } });
  return { ...toStaffPublic(s, current?.number ?? null), email: s.email, hospital: { id: s.hospital.id, name: s.hospital.name } };
}

// ─── Read-only live views, shared between screens asking at the same moment (live-cache.ts) ──
// Only read routes use these. Queue changes (services/queue.ts) always read the database.
const liveHospital = (id: string) => shared(`hospital:${id}`, () => hospitalOf(id));
export const waitingLineLive = (departmentId: string) => shared(`line:${departmentId}`, () => waitingLine(departmentId));

/** Every department with live numbers: waiting count, serving staff, estimate, now serving. */
export function departmentSummaries(hospitalId: string): Promise<DepartmentSummary[]> {
  return shared(`departments:${hospitalId}`, () => computeDepartmentSummaries(hospitalId));
}

async function computeDepartmentSummaries(hospitalId: string): Promise<DepartmentSummary[]> {
  const [hospital, depts, counts, serving, nowServing] = await Promise.all([
    hospitalOf(hospitalId),
    prisma.department.findMany({ where: { hospitalId }, orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }] }),
    prisma.ticket.groupBy({
      by: ['departmentId', 'status'],
      where: { hospitalId, status: { in: ACTIVE_TICKET_STATUSES } },
      _count: { _all: true },
    }),
    prisma.staff.groupBy({
      by: ['departmentId'],
      where: { hospitalId, active: true, role: { in: LINE_ROLES }, status: { in: [...SERVING_STATUSES] } },
      _count: { _all: true },
    }),
    prisma.ticket.findMany({
      where: { hospitalId, status: { in: ['CALLED', 'IN_CONSULTATION'] } },
      orderBy: { calledAt: 'desc' },
      select: { departmentId: true, number: true },
    }),
  ]);
  const count = (deptId: string, statuses: string[]) =>
    counts.filter((c) => c.departmentId === deptId && statuses.includes(c.status)).reduce((n, c) => n + c._count._all, 0);

  return depts.map((d) => {
    const waitingCount = count(d.id, ['WAITING', 'CHECKED_IN']);
    const availableStaff = serving.find((a) => a.departmentId === d.id)?._count._all ?? 0;
    const avg = avgMinutesOf(d, hospital);
    return {
      id: d.id,
      code: d.code,
      kind: d.kind,
      nameEn: d.nameEn,
      nameRw: d.nameRw,
      prefix: d.prefix,
      avgMinutes: avg,
      isOpen: d.isOpen,
      opensAt: d.opensAt,
      closesAt: d.closesAt,
      locationEn: d.locationEn,
      locationRw: d.locationRw,
      waitingCount,
      servingCount: count(d.id, ['CALLED', 'IN_CONSULTATION']),
      availableStaff,
      estimateMinutes: d.isOpen ? estimateWaitMinutes(waitingCount, avg, availableStaff) : null,
      nowServing: nowServing.find((s) => s.departmentId === d.id)?.number ?? null,
    };
  });
}

/**
 * Position and estimate of one waiting ticket, in its own line: the room's line for a patient
 * triaged to a room (served by that room's doctor), else the department's general line.
 */
export async function positionOf(t: { id: string; departmentId: string; department: Department; hospitalId: string; roomId?: string | null }) {
  const roomId = t.roomId ?? null;
  const [line, hospital, available] = await Promise.all([
    shared(`order:${t.departmentId}:${roomId}`, () => waitingOrder(t.departmentId, roomId)),
    liveHospital(t.hospitalId),
    roomId ? shared(`servingRoom:${roomId}`, () => servingInRoom(roomId)) : shared(`serving:${t.departmentId}`, () => servingStaffCount(t.departmentId)),
  ]);
  const index = line.findIndex((x) => x.id === t.id);
  const ahead = index < 0 ? 0 : index;
  return {
    inLine: index >= 0,
    ahead,
    estimate: index < 0 ? null : estimateWaitMinutes(ahead, avgMinutesOf(t.department, hospital), available),
    available,
    line,
  };
}

/** How much of a long line a patient page shows. */
const LINE_SHOWN = 30;

/** Who is being served in one line now (a room's line, or the department's general line). */
const servingNow = (departmentId: string, roomId: string | null) =>
  shared(`servingNow:${departmentId}:${roomId}`, () =>
    prisma.ticket.findMany({
      where: { departmentId, status: { in: ['CALLED', 'IN_CONSULTATION'] }, ...(roomId ? { OR: [{ roomId }, { staff: { roomId } }] } : {}) },
      orderBy: { calledAt: 'desc' },
      select: { number: true, visitNumber: true },
    }),
  );

/** The patient's live ticket, looked up by link token. No phone number, no other patients' names. */
export async function buildPublicTicketView(token: string): Promise<PublicTicketView> {
  const t = await prisma.ticket.findUnique({
    where: { publicToken: token },
    include: {
      ...ticketInclude,
      hospital: true,
      childTickets: { orderBy: { joinedAt: 'desc' }, take: 1, include: { department: true } },
      journey: { include: { tickets: { include: { department: true }, orderBy: { joinedAt: 'asc' } } } },
    },
  });
  if (!t) throw notFound('Ticket not found');

  const [pos, serving, onDuty] = await Promise.all([positionOf(t), servingNow(t.departmentId, t.roomId), shared(`onDuty:${t.departmentId}`, () => onDutyStaffCount(t.departmentId))]);
  const next = t.status === 'REFERRED' ? t.childTickets[0] : undefined;
  const room = t.room ?? t.staff?.room ?? null;
  const shown = pos.line.filter((x, i) => i < LINE_SHOWN || x.id === t.id);

  return {
    token: t.publicToken,
    // Patients see the visit number only (the internal department number stays on staff screens).
    number: displayNumber(t),
    status: t.status,
    displayName: t.displayName,
    language: t.language,
    hospital: { id: t.hospital.id, name: t.hospital.name },
    department: {
      id: t.department.id,
      code: t.department.code,
      kind: t.department.kind,
      nameEn: t.department.nameEn,
      nameRw: t.department.nameRw,
      locationEn: t.department.locationEn,
      locationRw: t.department.locationRw,
      requirementsEn: lines(t.department.requirementsEn),
      requirementsRw: lines(t.department.requirementsRw),
    },
    peopleAhead: pos.ahead,
    estimateMinutes: pos.estimate,
    progress: ['CALLED', 'IN_CONSULTATION', 'DONE', 'REFERRED', 'RESULTS_PROCESSING', 'RESULTS_READY'].includes(t.status) ? 1 : queueProgress(pos.ahead, t.aheadAtJoin),
    staff: { available: pos.available, onDuty },
    room: room?.name ?? null,
    roomRw: room ? roomLabel(room, 'RW') : null,
    line: shown.map((x) => ({ number: displayNumber(x), me: x.id === t.id })),
    nowServing: serving.map(displayNumber),
    pause: { state: pauseStateOf(t), canPause: canRequest(t, 'PAUSE', t.department.pauseAllowed), maxMinutes: t.department.maxPauseMinutes },
    missCount: t.missCount,
    returning: t.returning,
    staffName: t.staff?.fullName ?? null,
    calledAt: iso(t.calledAt),
    nextTicket: next
      ? {
          token: next.publicToken,
          number: displayNumber(next),
          nameEn: next.department.nameEn,
          nameRw: next.department.nameRw,
          locationEn: next.department.locationEn,
          locationRw: next.department.locationRw,
        }
      : null,
    journey: buildJourney(
      t.journey.tickets.map((x) => ({ number: displayNumber(x), kind: x.department.kind, nameEn: x.department.nameEn, nameRw: x.department.nameRw, status: x.status, joinedAt: x.joinedAt })),
      !!t.journey.finishedAt,
    ),
    smsEnabled: !!t.journey.phone,
    visitFinishedAt: iso(t.journey.finishedAt),
    serverTime: new Date().toISOString(),
  };
}

/** Waiting-room TV: ticket numbers, rooms and staff names only. */
export async function buildTvView(hospitalId: string): Promise<TvView> {
  const view = await shared(`tv:${hospitalId}`, () => computeTvView(hospitalId));
  return { ...view, serverTime: new Date().toISOString() };
}

async function computeTvView(hospitalId: string): Promise<TvView> {
  const hospital = await hospitalOf(hospitalId);
  const [calls, departments, staff] = await Promise.all([
    prisma.callLog.findMany({ where: { hospitalId }, orderBy: { at: 'desc' }, take: 6 }),
    prisma.department.findMany({ where: { hospitalId, OR: [{ showOnTv: true }, { kind: 'RECEPTION' }] }, orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }] }),
    listStaff({ hospitalId, role: { in: SERVING_ROLES }, status: { not: 'OFF_DUTY' } }),
  ]);
  const boards = await Promise.all(
    departments.map(async (d) => {
      const [line, serving] = await Promise.all([
        waitingOrder(d.id),
        prisma.ticket.findMany({ where: { departmentId: d.id, status: { in: ['CALLED', 'IN_CONSULTATION'] } }, orderBy: { calledAt: 'desc' }, select: { number: true, visitNumber: true, calledAt: true, staff: { select: { room: true } } } }),
      ]);
      return {
        code: d.code,
        kind: d.kind,
        nameEn: d.nameEn,
        nameRw: d.nameRw,
        nowServing: serving[0] ? displayNumber(serving[0]) : null,
        next: line.slice(0, 8).map(displayNumber),
        waitingCount: line.length,
        showOnTv: d.showOnTv,
        serving: serving.map((s) => ({ number: displayNumber(s), room: s.staff?.room?.name ?? '', roomRw: s.staff?.room ? roomLabel(s.staff.room, 'RW') : '', calledAt: iso(s.calledAt) ?? '' })),
      };
    }),
  );
  return {
    hospital: { id: hospital.id, name: hospital.name },
    calls: calls.map((c) => ({ ticketNumber: c.ticketNumber, room: c.room, roomRw: c.roomRw || roomLabel({ name: c.room }, 'RW'), staffName: c.staffName, at: c.at.toISOString() })),
    departments: boards,
    staff: staff.map((s) => ({ id: s.id, fullName: s.fullName, status: s.status, roomName: s.roomName, departmentCode: s.departmentCode })),
    serverTime: new Date().toISOString(),
  };
}
