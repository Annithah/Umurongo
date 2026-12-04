// Journey rules: the timeline, the journey code, expiry, referrals, Ready Check and placement.
//
// The patient's visit as a four-step timeline:
//   Reception -> Consultation -> Lab / Cashier / Pharmacy -> Done
import type {
  DepartmentKind,
  JourneyStatus,
  JourneyStep,
  JourneyStepKey,
  Priority,
  ReadyCheckItemKind,
  ReadyCheckResult,
  ReferralPriority,
  ReferralStatus,
  TicketStatus,
} from './types';
import { OPEN_TICKET_STATUSES, READY_CHECK_ITEMS } from './types';
import { peopleAhead, type QueueTicket } from './queue';

export interface JourneyTicket {
  number: string;
  kind: DepartmentKind;
  nameEn: string;
  nameRw: string;
  status: TicketStatus;
  joinedAt: Date | string;
}

const KEYS: JourneyStepKey[] = ['RECEPTION', 'CONSULTATION', 'NEXT_STEPS', 'DONE'];

/**
 * Rule: reception and triage are step 1; consultation and other clinical departments step 2;
 * lab, cashier, pharmacy and imaging step 3.
 */
export function journeyGroup(kind: DepartmentKind): 0 | 1 | 2 {
  if (kind === 'RECEPTION' || kind === 'TRIAGE') return 0;
  return kind === 'CONSULTATION' || kind === 'OTHER' ? 1 : 2;
}

export function buildJourney(tickets: JourneyTicket[], visitFinished: boolean): JourneyStep[] {
  const sorted = [...tickets].sort((a, b) => new Date(a.joinedAt).getTime() - new Date(b.joinedAt).getTime());
  const active = [...sorted].reverse().find((t) => OPEN_TICKET_STATUSES.includes(t.status));
  const last = sorted[sorted.length - 1];

  let current: number;
  if (visitFinished && !active) current = 3;
  else if (active) current = journeyGroup(active.kind);
  else current = last ? journeyGroup(last.kind) : 0;

  return KEYS.map((key, index) => ({
    key,
    state: index < current ? 'done' : index === current ? 'current' : 'upcoming',
    tickets:
      index === 1 || index === 2
        ? sorted
            .filter((t) => journeyGroup(t.kind) === index)
            .map((t) => ({ number: t.number, nameEn: t.nameEn, nameRw: t.nameRw, status: t.status }))
        : [],
  }));
}

// ─── Journey code ───────────────────────────────────────────────────────────
//
// Format UMR-XXX-XXX: 6 characters from JOURNEY_CODE_ALPHABET (no 0, O, 1 or I). The first 5 are
// random, the last one is a check character. The code is NOT a lifelong ID: one journey only.
//
// Check character: each character is a value 0-31, read as an element of the field GF(32).
// Valid when  check + sum(w[i] * data[i]) = 0  (in GF(32), where + is XOR), with weights
// w = x^1 .. x^5 for the data characters and 1 for the check character. All six weights are
// different and non-zero, so one wrong character, or two different characters swapped
// (neighbours or not), always gives an invalid code.

export const JOURNEY_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const JOURNEY_CODE_PREFIX = 'UMR';
const CODE_BODY_LENGTH = 6;
const CODE_DATA_LENGTH = CODE_BODY_LENGTH - 1;

/** Multiplication in GF(32) with the primitive polynomial x^5 + x^2 + 1. */
function gfMul(a: number, b: number): number {
  let result = 0;
  for (let i = 0; i < 5; i++) {
    if (b & 1) result ^= a;
    b >>= 1;
    a <<= 1;
    if (a & 0b100000) a ^= 0b100101;
  }
  return result;
}

const WEIGHTS: number[] = (() => {
  const w: number[] = [];
  let x = 1;
  for (let i = 0; i < CODE_DATA_LENGTH; i++) w.push((x = gfMul(x, 2)));
  return w;
})();

function checkValue(data: number[]): number {
  return data.reduce((sum, d, i) => sum ^ gfMul(WEIGHTS[i], d), 0);
}

function formatCode(body: string): string {
  return `${JOURNEY_CODE_PREFIX}-${body.slice(0, 3)}-${body.slice(3)}`;
}

/** The check character for 5 data characters (exported for tests and seed tooling). */
export function journeyCheckChar(data: string): string {
  const values = [...data].map((c) => JOURNEY_CODE_ALPHABET.indexOf(c));
  if (values.length !== CODE_DATA_LENGTH || values.some((v) => v < 0)) throw new Error(`Invalid code data "${data}"`);
  return JOURNEY_CODE_ALPHABET[checkValue(values)];
}

/** A valid example code for previews, docs and tests. */
export const SAMPLE_JOURNEY_CODE = formatCode('4K792' + journeyCheckChar('4K792'));

type RandomBytes = (length: number) => Uint8Array;
const cryptoRandom: RandomBytes = (length) =>
  (globalThis as unknown as { crypto: { getRandomValues(a: Uint8Array): Uint8Array } }).crypto.getRandomValues(
    new Uint8Array(length),
  );

/** A new random code. 32 divides 256, so every character is equally likely. */
export function generateJourneyCode(randomBytes: RandomBytes = cryptoRandom): string {
  const data = [...randomBytes(CODE_DATA_LENGTH)].map((b) => JOURNEY_CODE_ALPHABET[b & 31]).join('');
  return formatCode(data + journeyCheckChar(data));
}

/**
 * What staff typed or scanned, in the standard form "UMR-XXX-XXX", or null when it cannot be a code.
 * Accepts lowercase, spaces, missing or extra dashes, and the UMR prefix left out.
 * Does not test the check character: use isValidJourneyCode for that.
 */
export function normalizeJourneyCode(input: string): string | null {
  let body = input.toUpperCase().replace(/[\s\-_.]/g, '');
  if (body.length === CODE_BODY_LENGTH + JOURNEY_CODE_PREFIX.length && body.startsWith(JOURNEY_CODE_PREFIX)) {
    body = body.slice(JOURNEY_CODE_PREFIX.length);
  }
  if (body.length !== CODE_BODY_LENGTH || [...body].some((c) => !JOURNEY_CODE_ALPHABET.includes(c))) return null;
  return formatCode(body);
}

/** True when the input normalizes to a code whose check character matches. */
export function isValidJourneyCode(input: string): boolean {
  const code = normalizeJourneyCode(input);
  if (!code) return false;
  const body = code.slice(JOURNEY_CODE_PREFIX.length + 1).replace('-', '');
  return journeyCheckChar(body.slice(0, CODE_DATA_LENGTH)) === body[CODE_DATA_LENGTH];
}

// ─── Journey expiry ─────────────────────────────────────────────────────────

/** Default code validity: 14 days after the last activity (facility setting codeValidityDays). */
export const JOURNEY_VALIDITY_DAYS = 14;

/** Rule: a journey expires `days` days after its last activity. */
export function journeyExpiry(lastActivityAt: Date | string, days: number = JOURNEY_VALIDITY_DAYS): Date {
  if (!Number.isInteger(days) || days < 1) throw new Error(`Invalid validity days ${days}`);
  return new Date(new Date(lastActivityAt).getTime() + days * 24 * 60 * 60 * 1000);
}

export function isJourneyExpired(expiresAt: Date | string, now: Date = new Date()): boolean {
  return now.getTime() >= new Date(expiresAt).getTime();
}

/** Rule: only an ACTIVE or REFERRED journey that has not expired can take new steps or referrals. */
export function isJourneyOpen(status: JourneyStatus, expiresAt: Date | string, now: Date = new Date()): boolean {
  return (status === 'ACTIVE' || status === 'REFERRED') && !isJourneyExpired(expiresAt, now);
}

// ─── Referral state machine ─────────────────────────────────────────────────

const REFERRAL_TRANSITIONS: Record<ReferralStatus, ReferralStatus[]> = {
  SENT: ['ARRIVED', 'EXPIRED', 'CANCELLED'],
  ARRIVED: [],
  EXPIRED: [],
  CANCELLED: [],
};

export class InvalidTransitionError extends Error {
  constructor(
    readonly from: string,
    readonly to: string,
  ) {
    super(`A referral cannot go from ${from} to ${to}`);
    this.name = 'InvalidTransitionError';
  }
}

export function canTransitionReferral(from: ReferralStatus, to: ReferralStatus): boolean {
  return REFERRAL_TRANSITIONS[from].includes(to);
}

/** Rule: SENT -> ARRIVED | EXPIRED | CANCELLED. Anything else throws InvalidTransitionError. */
export function referralTransition(from: ReferralStatus, to: ReferralStatus): ReferralStatus {
  if (!canTransitionReferral(from, to)) throw new InvalidTransitionError(from, to);
  return to;
}

// ─── Ready Check ────────────────────────────────────────────────────────────

export interface ReadyCheckEntry {
  item: ReadyCheckItemKind;
  result: ReadyCheckResult;
}

/**
 * Items the Ready Check expects. ID and insurance card always; the referral letter only once the
 * journey has a referral to another facility (a patient starting at a health centre has none).
 * A patient who said they have no insurance needs no insurance card.
 */
export function requiredReadyCheckItems(opts: { hasReferral?: boolean; uninsured?: boolean } = {}): ReadyCheckItemKind[] {
  return READY_CHECK_ITEMS.filter((item) => (item !== 'REFERRAL_LETTER' || !!opts.hasReferral) && (item !== 'INSURANCE_CARD_SHOWN' || !opts.uninsured));
}

/** COMPLETE when every required item is CONFIRMED. An item never ticked counts as missing. */
export function readyCheckStatus(
  items: ReadyCheckEntry[],
  opts: { hasReferral?: boolean; uninsured?: boolean } = {},
): { status: 'COMPLETE' | 'INCOMPLETE'; missing: ReadyCheckItemKind[] } {
  const latest = new Map<ReadyCheckItemKind, ReadyCheckResult>();
  for (const entry of items) latest.set(entry.item, entry.result);
  const missing = requiredReadyCheckItems(opts).filter((item) => latest.get(item) !== 'CONFIRMED');
  return { status: missing.length === 0 ? 'COMPLETE' : 'INCOMPLETE', missing };
}

/**
 * Rule: the Ready Check is done once, at the facility where the journey started (any change is
 * allowed there). A receiving facility may only change an existing item from MISSING to CONFIRMED:
 * never the reverse, never a new item. UNCHANGED means the same result was sent again.
 */
export function readyCheckChange(opts: {
  atStartFacility: boolean;
  previous: ReadyCheckResult | null;
  next: ReadyCheckResult;
}): 'ALLOWED' | 'UNCHANGED' | 'REFUSED' {
  if (opts.previous === opts.next) return 'UNCHANGED';
  if (opts.atStartFacility) return 'ALLOWED';
  return opts.previous === 'MISSING' && opts.next === 'CONFIRMED' ? 'ALLOWED' : 'REFUSED';
}

// ─── Placing a referred patient ─────────────────────────────────────────────

export interface ReferralSettings {
  referralPriority: ReferralPriority;
}

/**
 * Where a referred patient joins the receiving department's queue.
 * NONE (default): they keep their own priority and join by arrival time.
 * PRIORITY: NORMAL is raised to PRIORITY (EMERGENCY stays EMERGENCY), so they go behind the
 * PRIORITY tickets already waiting. sortKey is the arrival time in ms, like every other ticket.
 */
export function placeReferredPatient(
  queue: QueueTicket[],
  arrival: { id: string; priority: Priority; arrivedAt: Date | string },
  settings: ReferralSettings = { referralPriority: 'NONE' },
): { priority: Priority; sortKey: number; ahead: number } {
  const priority: Priority =
    settings.referralPriority === 'PRIORITY' && arrival.priority === 'NORMAL' ? 'PRIORITY' : arrival.priority;
  const sortKey = new Date(arrival.arrivedAt).getTime();
  const line: QueueTicket[] = [
    ...queue.filter((t) => t.id !== arrival.id),
    { id: arrival.id, priority, status: 'CHECKED_IN', sortKey },
  ];
  return { priority, sortKey, ahead: peopleAhead(line, arrival.id) };
}
