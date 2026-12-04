// Alerts between roles. Stored, so they survive a reload; read state is per person.
// Privacy: visit numbers, rooms and departments only. Never a patient's name or phone number.
import type { NotificationKind, Prisma, Staff, StaffRole } from '@prisma/client';
import { displayNumber, type NotificationsView } from '@umurongo/shared';
import { prisma } from '../db';
import { emit } from '../realtime';
import type { FullTicket } from './views';

const KEEP_HOURS = 24;

/** For one person (staffId), and/or everyone in a department, and/or everyone with a role. */
export async function notify(n: {
  hospitalId: string;
  kind: NotificationKind;
  text: string;
  staffId?: string | null;
  departmentId?: string | null;
  role?: StaffRole | null;
  ticketId?: string | null;
  senderId?: string | null;
}) {
  const row = await prisma.notification.create({ data: n });
  emit.notificationNew(n.hospitalId, row.id);
  return row;
}

/**
 * Every handoff ends with a new ticket in a line, so this one place tells the receiving role:
 * reception -> triage, triage -> the room's doctor, doctor -> lab / pharmacy / another room,
 * lab -> the doctor (patient returning with results), self check-in -> reception.
 */
export async function notifyHandoff(t: FullTicket, senderId: string | null) {
  const number = displayNumber(t);
  const base = { hospitalId: t.hospitalId, ticketId: t.id, senderId };
  if (t.room) {
    const doctors = await prisma.staff.findMany({ where: { roomId: t.room.id, active: true, departmentId: t.departmentId }, select: { id: true } });
    const text = t.returning ? `${number} returns to ${t.room.name}: results ready` : `${number} assigned to ${t.room.name}`;
    for (const d of doctors) await notify({ ...base, kind: t.returning ? 'RESULTS_READY' : 'ROOM_ASSIGNED', text, staffId: d.id });
    return;
  }
  if (t.department.kind === 'RECEPTION') {
    await notify({ ...base, kind: 'CHECK_IN', text: `${number} checked in (${t.journey.checkInChannel})`, role: 'RECEPTIONIST' });
    return;
  }
  await notify({
    ...base,
    kind: t.parentTicketId ? 'PATIENT_SENT' : 'PATIENT_WAITING',
    text: t.parentTicketId ? `${number} was sent to ${t.department.nameEn}` : `${number} is waiting at ${t.department.nameEn}`,
    departmentId: t.departmentId,
  });
}

/** What a person sees: alerts to them, their department or their role. Admins see the facility's alerts. */
function visibleTo(s: Staff, now: Date): Prisma.NotificationWhereInput {
  const to: Prisma.NotificationWhereInput[] = [{ staffId: s.id }, { role: s.role }];
  if (s.departmentId) to.push({ departmentId: s.departmentId });
  if (s.role === 'HOSPITAL_ADMIN') to.push({ staffId: null });
  return {
    hospitalId: s.hospitalId,
    createdAt: { gte: new Date(now.getTime() - KEEP_HOURS * 3_600_000) },
    AND: [{ OR: [{ senderId: null }, { senderId: { not: s.id } }] }, { OR: to }],
  };
}

export async function listNotifications(s: Staff, now = new Date()): Promise<NotificationsView> {
  const where = visibleTo(s, now);
  const [items, unread] = await Promise.all([
    prisma.notification.findMany({ where, include: { reads: { where: { staffId: s.id } }, sender: { select: { fullName: true } } }, orderBy: { createdAt: 'desc' }, take: 40 }),
    prisma.notification.count({ where: { ...where, reads: { none: { staffId: s.id } } } }),
  ]);
  return { unread, items: items.map((n) => ({ id: n.id, kind: n.kind, text: n.text, from: n.sender?.fullName ?? null, at: n.createdAt.toISOString(), read: n.reads.length > 0 })) };
}

/** Marks one alert, or all of them, as read for this person only. */
export async function markRead(s: Staff, id?: string, now = new Date()) {
  const rows = await prisma.notification.findMany({ where: { ...visibleTo(s, now), ...(id ? { id } : {}), reads: { none: { staffId: s.id } } }, select: { id: true } });
  await prisma.notificationRead.createMany({ data: rows.map((r) => ({ notificationId: r.id, staffId: s.id })), skipDuplicates: true });
  return rows.length;
}
