// Visit flow rules (V3): one visit number per visit at a facility, triage room assignment by
// doctor load, the lab results loop and returning to the same room.
// Pure functions only: the API applies them to the database, the web app shows the same reasons.
//
// Arrival pathway and insurance drive the administrative route only, NEVER clinical priority.
import type { Priority, StaffStatus, TicketStatus } from './types';
import { compareTickets, sortQueue, type QueueTicket } from './queue';

// ─── Visit number ───────────────────────────────────────────────────────────

/**
 * Rule: one visit number (e.g. 21) per visit at a facility, from a daily counter per facility.
 * Every ticket of that visit at that facility carries it: reception, triage, the room, lab,
 * pharmacy. Patients see only this number (TV, phone, SMS, USSD); the internal department number
 * (e.g. OPD-024) stays on staff screens. Older tickets without one fall back to their number.
 */
export function displayNumber(t: { visitNumber?: number | null; number: string }): string {
  return t.visitNumber == null ? t.number : String(t.visitNumber);
}

// ─── Room assignment (triage) ───────────────────────────────────────────────

/** Doctors in these statuses can take new patients. Never Off duty, Away, In surgery or On break. */
export const ASSIGNABLE_STATUSES: StaffStatus[] = ['AVAILABLE', 'IN_CONSULTATION'];

export interface RoomLoad {
  roomId: string;
  name: string;
  /** Room number for the last tie-break; read from the name when not set ("Room 8" -> 8). */
  number?: number | null;
  /** Status of the doctor in the room; null when no doctor is assigned to it. */
  doctorStatus: StaffStatus | null;
  doctorName?: string | null;
  /** Patients waiting for this room. */
  waiting: number;
  /** Patients this room finished today (tie-break: fewest first). */
  servedToday: number;
}

export interface RoomSuggestion {
  roomId: string;
  name: string;
  score: number;
  waiting: number;
  doctorStatus: StaffStatus;
  /** Plain English reason for staff screens and the audit log, e.g. "Room 8: doctor available, 1 waiting". */
  reason: string;
}

/** "Room 8" -> 8; rooms without a number sort last. */
export function roomNumberOf(room: Pick<RoomLoad, 'name' | 'number'>): number {
  if (room.number != null) return room.number;
  const m = /(\d+)/.exec(room.name);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

/** Rule: score = patients waiting + 1 if the doctor is in consultation right now. Lower is better. */
export function roomScore(room: Pick<RoomLoad, 'waiting' | 'doctorStatus'>): number {
  return room.waiting + (room.doctorStatus === 'IN_CONSULTATION' ? 1 : 0);
}

export function roomReason(room: Pick<RoomLoad, 'name' | 'waiting' | 'doctorStatus'>): string {
  const doctor = room.doctorStatus === 'IN_CONSULTATION' ? 'doctor in consultation' : room.doctorStatus === 'AVAILABLE' ? 'doctor available' : 'no doctor available';
  return `${room.name}: ${doctor}, ${room.waiting} waiting`;
}

/** Rooms that may receive a patient: a doctor who is Available or In consultation. */
export function assignableRooms(rooms: RoomLoad[]): RoomLoad[] {
  return rooms.filter((r) => r.doctorStatus !== null && ASSIGNABLE_STATUSES.includes(r.doctorStatus));
}

/**
 * Rule (assignRoom): among rooms whose doctor is Available or In consultation, the lowest score
 * (waiting + 1 if in consultation); ties go to the room that served fewest patients today, then to
 * the lowest room number. Returns null when no room can take a patient.
 */
export function assignRoom(rooms: RoomLoad[]): RoomSuggestion | null {
  const ranked = rankRooms(rooms);
  return ranked[0] ?? null;
}

/** Every assignable room in suggestion order, each with its score and reason (for the triage screen). */
export function rankRooms(rooms: RoomLoad[]): RoomSuggestion[] {
  return assignableRooms(rooms)
    .map((r) => ({ r, score: roomScore(r) }))
    .sort((a, b) => a.score - b.score || a.r.servedToday - b.r.servedToday || roomNumberOf(a.r) - roomNumberOf(b.r))
    .map(({ r, score }) => ({ roomId: r.roomId, name: r.name, score, waiting: r.waiting, doctorStatus: r.doctorStatus!, reason: roomReason(r) }));
}

/** Rule: choosing a room other than the suggestion needs a reason (at least 3 characters). */
export function needsOverrideReason(suggestedRoomId: string | null, chosenRoomId: string): boolean {
  return suggestedRoomId !== null && suggestedRoomId !== chosenRoomId;
}

// ─── Call order with rooms ──────────────────────────────────────────────────

export interface RoomQueueTicket extends QueueTicket {
  roomId?: string | null;
}

const RANK: Record<Priority, number> = { EMERGENCY: 0, PRIORITY: 1, NORMAL: 2 };

/**
 * Rule: a ticket with a room waits for that room only. A doctor calls from their department the
 * tickets for their room or for no room (and whose preferred staff is empty or them), in this order:
 * clinical priority first (an emergency is never overtaken), then patients triaged to their room,
 * then the department's general line, each by place in line.
 */
export function pickNextForRoom<T extends RoomQueueTicket>(tickets: T[], staffId: string, roomId: string | null): T | undefined {
  const mine = (t: T) => (roomId !== null && t.roomId === roomId ? 0 : 1);
  return tickets
    .filter((t) => t.status === 'CHECKED_IN' && (!t.roomId || t.roomId === roomId) && (!t.preferredStaffId || t.preferredStaffId === staffId))
    .sort((a, b) => RANK[a.priority] - RANK[b.priority] || mine(a) - mine(b) || a.sortKey - b.sortKey)[0];
}

/** The same order for a doctor's "Waiting" list: what pickNextForRoom would call, one after another. */
export function roomCallOrder<T extends RoomQueueTicket>(tickets: T[], staffId: string, roomId: string | null): T[] {
  const rest = [...tickets];
  const out: T[] = [];
  for (let next = pickNextForRoom(rest, staffId, roomId); next; next = pickNextForRoom(rest, staffId, roomId)) {
    out.push(next);
    rest.splice(rest.indexOf(next), 1);
  }
  return out;
}

/** The line a ticket is in: same department and same room (no room = the department's general line). */
export function lineOf<T extends RoomQueueTicket>(tickets: T[], roomId: string | null | undefined): T[] {
  return sortQueue(tickets.filter((t) => (t.roomId ?? null) === (roomId ?? null)));
}

// ─── Lab results loop ───────────────────────────────────────────────────────

/** What staff and patients see for a lab ticket. Status words only, never result content. */
export const LAB_STATES = ['WAITING', 'CALLED', 'IN_SERVICE', 'SERVICE_DONE', 'RESULTS_PROCESSING', 'RESULTS_READY'] as const;
export type LabState = (typeof LAB_STATES)[number];

/**
 * Lab states over ticket statuses: WAITING (checked in) -> CALLED -> IN_SERVICE (in consultation)
 * -> SERVICE_DONE + RESULTS_PROCESSING (one step: the sample is taken, the patient may sit down)
 * -> RESULTS_READY (the patient returns to the room they came from).
 */
export function labStateOf(status: TicketStatus): LabState | null {
  switch (status) {
    case 'WAITING':
    case 'CHECKED_IN':
      return 'WAITING';
    case 'CALLED':
      return 'CALLED';
    case 'IN_CONSULTATION':
      return 'IN_SERVICE';
    case 'RESULTS_PROCESSING':
      return 'RESULTS_PROCESSING';
    case 'RESULTS_READY':
      return 'RESULTS_READY';
    default:
      return null;
  }
}

/** Rule: "Service done" (sample taken) only for the patient being served; "Results ready" only while processing. */
export function labTransition(from: TicketStatus, action: 'SERVICE_DONE' | 'RESULTS_READY'): TicketStatus {
  if (action === 'SERVICE_DONE' && (from === 'CALLED' || from === 'IN_CONSULTATION')) return 'RESULTS_PROCESSING';
  if (action === 'RESULTS_READY' && from === 'RESULTS_PROCESSING') return 'RESULTS_READY';
  throw new Error(`Lab: ${action} is not allowed from ${from}`);
}

// ─── Returning with results ─────────────────────────────────────────────────

export const RETURN_PLACEMENTS = ['AFTER_CURRENT', 'END'] as const;
export type ReturnPlacement = (typeof RETURN_PLACEMENTS)[number];

/**
 * Rule: a patient returning with results goes back to the SAME room. AFTER_CURRENT (default): right
 * after the patient being seen now, ahead of every new patient of the same priority. END: at the
 * end of the line like a new patient. Clinical priority is kept: an emergency is never overtaken.
 * Returns the sortKey for the returning ticket.
 */
export function placeReturning(roomLine: QueueTicket[], priority: Priority, placement: ReturnPlacement, now: Date | string = new Date()): number {
  const nowMs = new Date(now).getTime();
  if (placement === 'END') return nowMs;
  const sameBand = sortQueue(roomLine).filter((t) => t.priority === priority);
  if (!sameBand.length) return nowMs;
  return Math.min(sameBand[0].sortKey, nowMs) - 1;
}

/** Where the returning ticket lands: number of patients ahead of it in the room's line. */
export function aheadOfReturning(roomLine: QueueTicket[], returning: QueueTicket): number {
  return sortQueue(roomLine).filter((t) => compareTickets(t, returning) < 0).length;
}

// ─── Check-in details (administrative only) ─────────────────────────────────

export const ARRIVAL_PATHWAYS = ['DIRECT', 'REFERRED'] as const;
export type ArrivalPathway = (typeof ARRIVAL_PATHWAYS)[number];

/** Insurance type only: never an insurance number. */
export const INSURANCE_TYPES = ['MUTUELLE', 'RAMA', 'MMI', 'PRIVATE', 'NONE'] as const;
export type InsuranceType = (typeof INSURANCE_TYPES)[number];

export const CHECK_IN_CHANNELS = ['DESK', 'QR', 'USSD'] as const;
export type CheckInChannel = (typeof CHECK_IN_CHANNELS)[number];
