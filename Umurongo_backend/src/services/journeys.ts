// Journeys: one patient's path from the facility where it started, across referrals.
// The rules (code format, check character, expiry, Ready Check, referral states) are in
// packages/shared journey.ts; this file applies them to the database.
//
// Visibility (hard rule 5): a facility sees a journey only if the journey started there or was
// referred there. Everywhere else it is "not found".
import { Prisma, type ArrivalPathway, type CheckInChannel, type InsuranceType, type Journey, type Language, type ReadyCheckItemKind, type ReadyCheckResult, type Staff } from '@prisma/client';
import {
  OPEN_TICKET_STATUSES,
  displayNumber,
  generateJourneyCode,
  isJourneyOpen,
  isValidJourneyCode,
  journeyExpiry,
  normalizeJourneyCode,
  readyCheckChange,
  readyCheckStatus,
  referralTransition,
  type FacilityRef,
  type JourneyLookupView,
  type PublicJourneyView,
  type JourneyTimelineEntry,
  type ReadyCheckUpdateResult,
  type ReadyCheckView,
  type ReferralView,
} from '@umurongo/shared';
import { prisma } from '../db';
import { HttpError, notFound } from '../http';
import { emit } from '../realtime';
import { sendTemplate } from '../sms/outbox';
import { randomToken } from '../tokens';
import { audit } from './audit';
import { buildPublicTicketView, hospitalOf } from './views';

const CODE_ATTEMPTS = 5;
// Tickets that keep a visit open: in a line, being served, or lab results being processed.
const ACTIVE_TICKETS = OPEN_TICKET_STATUSES;

const isUniqueViolation = (e: unknown, field: string) =>
  e instanceof Prisma.PrismaClientKnownRequestError &&
  e.code === 'P2002' &&
  JSON.stringify(e.meta?.target ?? '').includes(field);

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/**
 * Starts a journey at a facility: a fresh journey code (retried on the rare collision), an
 * unguessable patient-page token, and an expiry from the facility's codeValidityDays.
 */
export async function createJourney(input: {
  startHospitalId: string;
  displayName: string;
  phone?: string | null;
  language: Language;
  arrivalPathway?: ArrivalPathway;
  insurance?: InsuranceType | null;
  checkInChannel?: CheckInChannel;
  now?: Date;
}): Promise<Journey> {
  const now = input.now ?? new Date();
  const hospital = await hospitalOf(input.startHospitalId);
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.journey.create({
        data: {
          code: generateJourneyCode(),
          token: randomToken(),
          displayName: input.displayName,
          phone: input.phone ?? null,
          language: input.language,
          arrivalPathway: input.arrivalPathway ?? 'DIRECT',
          insurance: input.insurance ?? null,
          checkInChannel: input.checkInChannel ?? 'DESK',
          status: 'ACTIVE',
          startHospitalId: input.startHospitalId,
          startedAt: now,
          lastActivityAt: now,
          expiresAt: journeyExpiry(now, hospital.codeValidityDays),
        },
      });
    } catch (e) {
      if (attempt < CODE_ATTEMPTS && isUniqueViolation(e, 'code')) continue;
      throw e;
    }
  }
}

/** Rule: every action on a journey moves its last activity, and so its expiry (codeValidityDays). */
export async function touchJourney(journeyId: string, now = new Date(), data: Prisma.JourneyUpdateInput = {}) {
  const j = await prisma.journey.findUnique({ where: { id: journeyId }, select: { startHospital: { select: { codeValidityDays: true } } } });
  if (!j) return null;
  return prisma.journey.update({
    where: { id: journeyId },
    data: { ...data, lastActivityAt: now, expiresAt: journeyExpiry(now, j.startHospital.codeValidityDays) },
  });
}

/**
 * Rule: an ACTIVE or REFERRED journey past its expiry becomes EXPIRED, and its SENT referrals too.
 * Checked where it matters (lookup, referral, arrival); the scheduled expiry job comes in Sprint 4.
 */
export async function checkExpiry<J extends Journey>(journey: J, now = new Date()): Promise<J> {
  if (isJourneyOpen(journey.status, journey.expiresAt, now)) return journey;
  if (journey.status !== 'ACTIVE' && journey.status !== 'REFERRED') return journey;
  const expired = referralTransition('SENT', 'EXPIRED');
  await prisma.$transaction([
    prisma.journey.update({ where: { id: journey.id }, data: { status: 'EXPIRED' } }),
    prisma.referral.updateMany({ where: { journeyId: journey.id, status: 'SENT' }, data: { status: expired } }),
  ]);
  await audit({ hospitalId: journey.startHospitalId, action: 'JOURNEY_EXPIRED', entityType: 'Journey', entityId: journey.id });
  emit.journeyUpdated(journey.token, 'EXPIRED');
  return { ...journey, status: 'EXPIRED' };
}

/** The journey must be ACTIVE or REFERRED and not expired, or the action is refused (409). */
export async function mustBeOpen<J extends Journey>(journey: J, now = new Date()): Promise<J> {
  const j = await checkExpiry(journey, now);
  if (!isJourneyOpen(j.status, j.expiresAt, now)) {
    throw new HttpError(409, j.status === 'EXPIRED' ? 'This journey code has expired. Start a new journey.' : 'This journey is already closed.');
  }
  return j;
}

/**
 * Closing rule: when the last active ticket of a journey ends and the journey has no SENT referral,
 * the journey is CLOSED and feedback is asked once by SMS. With a SENT referral it stays REFERRED
 * until the patient arrives (or the referral expires).
 */
export async function closeJourneyIfDone(t: { id: string; number: string; hospitalId: string; journeyId: string }, askFeedback: boolean, now = new Date()) {
  const [stillActive, onTheWay] = await Promise.all([
    prisma.ticket.count({ where: { journeyId: t.journeyId, status: { in: ACTIVE_TICKETS } } }),
    prisma.referral.count({ where: { journeyId: t.journeyId, status: 'SENT' } }),
  ]);
  const current = await prisma.journey.findUniqueOrThrow({ where: { id: t.journeyId } });
  if (stillActive > 0 || onTheWay > 0 || (current.status !== 'ACTIVE' && current.status !== 'REFERRED')) {
    await touchJourney(t.journeyId, now);
    return;
  }
  const journey = await touchJourney(t.journeyId, now, { finishedAt: now, status: 'CLOSED' });
  if (!journey) return;
  emit.journeyUpdated(journey.token, 'CLOSED');
  if (!askFeedback || !journey.phone || journey.feedbackRequestedAt) return;
  const hospital = await hospitalOf(t.hospitalId);
  if (!hospital.feedbackSmsEnabled) return;
  const sms = await sendTemplate({ hospitalId: t.hospitalId, ticket: { id: t.id, journey }, template: 'FEEDBACK', vars: { number: t.number, hospital: hospital.name } });
  if (sms) await prisma.journey.update({ where: { id: journey.id }, data: { feedbackRequestedAt: now } });
}

// ─── Loading a journey with everything the views need ───────────────────────

export const journeyInclude = {
  startHospital: true,
  tickets: { include: { department: true, hospital: true, room: true, staff: { include: { room: true } } }, orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }] },
  referrals: { include: { fromHospital: true, toHospital: true, toDepartment: true }, orderBy: [{ sentAt: 'asc' }, { id: 'asc' }] },
  readyCheckItems: true,
} satisfies Prisma.JourneyInclude;

export type FullJourney = Prisma.JourneyGetPayload<{ include: typeof journeyInclude }>;
type FullReferral = FullJourney['referrals'][number];

/** Referrals that count: a cancelled referral gives no access and needs no letter. */
const liveReferrals = (j: FullJourney) => j.referrals.filter((r) => r.status !== 'CANCELLED');

/** Hard rule 5: the journey, if this facility may see it; otherwise null ("not found"). */
export async function visibleJourney(where: { id: string } | { code: string }, hospitalId: string) {
  const journey = await prisma.journey.findUnique({ where, include: journeyInclude });
  if (!journey) return null;
  const atStart = journey.startHospitalId === hospitalId;
  const referredHere = liveReferrals(journey).some((r) => r.toHospitalId === hospitalId);
  if (!atStart && !referredHere) return null;
  return { journey, atStart };
}

// ─── Views ──────────────────────────────────────────────────────────────────

const facilityRef = (h: { id: string; name: string; type: FacilityRef['type'] }): FacilityRef => ({ id: h.id, name: h.name, type: h.type });

export function referralView(r: FullReferral): ReferralView {
  return {
    id: r.id,
    status: r.status,
    reasonCategory: r.reasonCategory,
    from: facilityRef(r.fromHospital),
    to: facilityRef(r.toHospital),
    toDepartment: {
      id: r.toDepartment.id,
      code: r.toDepartment.code,
      nameEn: r.toDepartment.nameEn,
      nameRw: r.toDepartment.nameRw,
      locationEn: r.toDepartment.locationEn,
      locationRw: r.toDepartment.locationRw,
    },
    sentAt: r.sentAt.toISOString(),
    arrivedAt: iso(r.arrivedAt),
  };
}

export function readyCheckView(j: Pick<FullJourney, 'startHospitalId' | 'readyCheckItems' | 'referrals' | 'insurance'>): ReadyCheckView {
  const hasReferral = j.referrals.some((r) => r.status !== 'CANCELLED');
  const { status, missing } = readyCheckStatus(j.readyCheckItems, { hasReferral, uninsured: j.insurance === 'NONE' });
  return {
    status,
    missing,
    items: j.readyCheckItems
      .map((i) => ({ item: i.item, result: i.result, checkedAt: i.checkedAt.toISOString(), atStartFacility: i.hospitalId === j.startHospitalId }))
      .sort((a, b) => a.item.localeCompare(b.item)),
  };
}

export function timelineOf(j: Pick<FullJourney, 'tickets'>): JourneyTimelineEntry[] {
  return j.tickets.map((t) => ({
    hospitalId: t.hospitalId,
    hospitalName: t.hospital.name,
    number: t.number,
    displayNumber: displayNumber(t),
    roomName: t.room?.name ?? t.staff?.room?.name ?? null,
    departmentCode: t.department.code,
    kind: t.department.kind,
    nameEn: t.department.nameEn,
    nameRw: t.department.nameRw,
    channel: t.channel,
    status: t.status,
    joinedAt: t.joinedAt.toISOString(),
    finishedAt: iso(t.finishedAt),
  }));
}

/** Facilities in the order the journey visited them. */
export function facilitiesOf(j: Pick<FullJourney, 'tickets' | 'startHospital'>): FacilityRef[] {
  const seen = new Map<string, FacilityRef>([[j.startHospital.id, facilityRef(j.startHospital)]]);
  for (const t of j.tickets) if (!seen.has(t.hospitalId)) seen.set(t.hospitalId, facilityRef(t.hospital));
  return [...seen.values()];
}

/** The latest live referral (the "Referred" card on the patient page). */
export const latestReferral = (j: FullJourney) => liveReferrals(j).at(-1) ?? null;

/** The latest live referral to one facility. */
const latestReferralTo = (j: FullJourney, hospitalId: string) => liveReferrals(j).filter((r) => r.toHospitalId === hospitalId).at(-1) ?? null;

/** What reception sees for a code. No phone number at all, not even masked. */
export function lookupView(j: FullJourney, hospitalId: string, now = new Date()): JourneyLookupView {
  const referral = latestReferralTo(j, hospitalId);
  return {
    id: j.id,
    code: j.code,
    displayName: j.displayName,
    language: j.language,
    status: j.status,
    startedAt: j.startedAt.toISOString(),
    expiresAt: j.expiresAt.toISOString(),
    startFacility: facilityRef(j.startHospital),
    atStartFacility: j.startHospitalId === hospitalId,
    arrivalPathway: j.arrivalPathway,
    insurance: j.insurance ?? 'NONE',
    referral: referral ? referralView(referral) : null,
    canArrive: referral?.status === 'SENT' && isJourneyOpen(j.status, j.expiresAt, now),
    readyCheck: readyCheckView(j),
    timeline: timelineOf(j),
  };
}

// ─── Code lookup ────────────────────────────────────────────────────────────

/**
 * Reception types or scans a code. The code is normalized first (lowercase, spaces, missing dashes);
 * a wrong check character is 400 "check the code". Found only at the facility where the journey
 * started or was referred to. Every lookup is audited, found or not.
 */
export async function lookupJourney(staff: Staff, input: string, now = new Date()): Promise<JourneyLookupView> {
  const code = normalizeJourneyCode(input);
  const lookupAudit = (detail: Prisma.InputJsonValue, entityId?: string) =>
    audit({ hospitalId: staff.hospitalId, actorId: staff.id, action: 'JOURNEY_LOOKUP', entityType: 'Journey', entityId, detail });
  if (!code || !isValidJourneyCode(code)) {
    // The raw input is not stored: it is not a code, and could be anything someone typed.
    await lookupAudit({ found: false, reason: 'INVALID_CODE' });
    throw new HttpError(400, 'Please check the code. One character looks wrong.');
  }
  const found = await visibleJourney({ code }, staff.hospitalId);
  if (!found) {
    await lookupAudit({ code, found: false, reason: 'NOT_FOUND' });
    throw notFound('No journey with this code here');
  }
  await lookupAudit({ code, found: true }, found.journey.id);
  const checked = await checkExpiry(found.journey, now);
  // Just marked EXPIRED: reload, so the referral shows its new status too.
  const journey = checked === found.journey ? checked : await prisma.journey.findUniqueOrThrow({ where: { id: checked.id }, include: journeyInclude });
  return lookupView(journey, staff.hospitalId, now);
}

// ─── Ready Check ────────────────────────────────────────────────────────────

export type ReadyCheckInput = Partial<Record<ReadyCheckItemKind, ReadyCheckResult>>;

/**
 * Writes Ready Check items. At the facility where the journey started any change is allowed. At a
 * facility it was referred to, only an existing item from MISSING to CONFIRMED (readyCheckChange);
 * anything else is refused (409) and nothing is written. Sending the same result again is UNCHANGED.
 */
export async function updateReadyCheck(staff: Staff, journeyId: string, input: ReadyCheckInput, now = new Date()): Promise<ReadyCheckUpdateResult> {
  const found = await visibleJourney({ id: journeyId }, staff.hospitalId);
  if (!found) throw notFound('Journey not found');
  await mustBeOpen(found.journey, now);
  const { journey, atStart } = found;

  const previous = new Map(journey.readyCheckItems.map((i) => [i.item, i.result]));
  const decisions = (Object.entries(input) as [ReadyCheckItemKind, ReadyCheckResult][]).map(([item, result]) => ({
    item,
    result,
    from: previous.get(item) ?? null,
    decision: readyCheckChange({ atStartFacility: atStart, previous: previous.get(item) ?? null, next: result }),
  }));

  const refused = decisions.filter((d) => d.decision === 'REFUSED');
  if (refused.length) {
    await audit({
      hospitalId: staff.hospitalId,
      actorId: staff.id,
      action: 'READY_CHECK_REFUSED',
      entityType: 'Journey',
      entityId: journey.id,
      detail: { items: refused.map((d) => ({ item: d.item, from: d.from, to: d.result })) },
    });
    throw new HttpError(409, `The Ready Check was done at ${journey.startHospital.name}. Here you can only change a missing item to confirmed.`);
  }

  const changed = decisions.filter((d) => d.decision === 'ALLOWED');
  for (const d of changed) {
    await prisma.readyCheckItem.upsert({
      where: { journeyId_item: { journeyId: journey.id, item: d.item } },
      create: { journeyId: journey.id, item: d.item, result: d.result, hospitalId: staff.hospitalId, staffId: staff.id, checkedAt: now },
      update: { result: d.result, hospitalId: staff.hospitalId, staffId: staff.id, checkedAt: now },
    });
    await audit({
      hospitalId: staff.hospitalId,
      actorId: staff.id,
      action: 'READY_CHECK_UPDATED',
      entityType: 'Journey',
      entityId: journey.id,
      detail: { item: d.item, from: d.from, to: d.result, atStartFacility: atStart },
    });
  }
  if (changed.length) {
    await touchJourney(journey.id, now);
    emit.journeyUpdated(journey.token, journey.status);
  }
  const fresh = await prisma.journey.findUniqueOrThrow({ where: { id: journey.id }, include: journeyInclude });
  return {
    changes: decisions.map((d) => ({ item: d.item, result: d.result, outcome: d.decision === 'ALLOWED' ? 'UPDATED' : 'UNCHANGED' })),
    readyCheck: readyCheckView(fresh),
  };
}

// ─── Patient page ───────────────────────────────────────────────────────────

/**
 * The patient page, by journey token: the ticket view of the journey's current ticket (the latest
 * active one, else the latest one), plus code, facilities, the timeline across facilities, the
 * Referred card and the Ready Check status. `focusTicketToken` (from an old ticket link) shows that
 * ticket instead, if it belongs to this journey. Never a phone number or a full name.
 */
export async function buildPublicJourneyView(token: string, focusTicketToken?: string): Promise<PublicJourneyView> {
  const journey = await prisma.journey.findUnique({ where: { token }, include: journeyInclude });
  if (!journey || !journey.tickets.length) throw notFound('Journey not found');
  const focus = focusTicketToken ? journey.tickets.find((t) => t.publicToken === focusTicketToken) : undefined;
  const current = focus ?? [...journey.tickets].reverse().find((t) => ACTIVE_TICKETS.includes(t.status)) ?? journey.tickets.at(-1)!;
  const ticketView = await buildPublicTicketView(current.publicToken);
  const referral = latestReferral(journey);
  return {
    ...ticketView,
    journeyToken: journey.token,
    code: journey.code,
    journeyStatus: journey.status,
    facilities: facilitiesOf(journey),
    timeline: timelineOf(journey),
    referral: referral ? referralView(referral) : null,
    readyCheck: readyCheckView(journey),
    expiresAt: journey.expiresAt.toISOString(),
  };
}

// ─── Visit complete ─────────────────────────────────────────────────────────

/**
 * "Visit complete" by staff. Service complete is different: that is finishing one ticket, and the
 * visit then closes by itself when the last service ends with nothing pending.
 * Staff close a visit early (e.g. the patient left before the pharmacy): waiting tickets at this
 * facility are cancelled with the reason (audited). Refused (409) while someone is serving the
 * patient, lab results are being processed, the patient waits at another facility, or a referral
 * is on its way. Then the journey is CLOSED, the patient page updates, feedback is asked once.
 */
export async function completeVisit(staff: Staff, journeyId: string, reason: string, now = new Date()) {
  const found = await visibleJourney({ id: journeyId }, staff.hospitalId);
  if (!found) throw notFound('Journey not found');
  const { journey } = found;
  if (journey.status === 'CLOSED') throw new HttpError(409, 'This visit is already complete');
  await mustBeOpen(journey, now);
  const busy = journey.tickets.find((t) => ['CALLED', 'IN_CONSULTATION', 'RESULTS_PROCESSING'].includes(t.status));
  if (busy) {
    throw new HttpError(409, busy.status === 'RESULTS_PROCESSING' ? `Lab results are still being processed (${busy.department.nameEn}).` : `${busy.department.nameEn} is serving this patient now. Finish there first.`);
  }
  const elsewhere = journey.tickets.find((t) => ACTIVE_TICKETS.includes(t.status) && t.hospitalId !== staff.hospitalId);
  if (elsewhere) throw new HttpError(409, `The patient is in line at ${elsewhere.hospital.name}.`);
  if (journey.referrals.some((r) => r.status === 'SENT')) throw new HttpError(409, 'A referral is on its way. The visit continues at the other facility.');

  const waiting = journey.tickets.filter((t) => ['WAITING', 'CHECKED_IN', 'PAUSED', 'MISSED'].includes(t.status));
  for (const t of waiting) {
    await prisma.ticket.update({ where: { id: t.id }, data: { status: 'CANCELLED', finishedAt: now } });
    await audit({ hospitalId: staff.hospitalId, actorId: staff.id, action: 'CANCELLED', ticketId: t.id, reason, detail: { by: 'VISIT_COMPLETED' } });
  }
  const last = journey.tickets.filter((t) => t.hospitalId === staff.hospitalId).at(-1) ?? journey.tickets.at(-1);
  if (!last) throw new HttpError(409, 'This visit has no ticket yet');
  await audit({ hospitalId: staff.hospitalId, actorId: staff.id, action: 'VISIT_COMPLETED', entityType: 'Journey', entityId: journey.id, ticketId: last.id, reason, detail: { cancelled: waiting.map((t) => t.number) } });
  await closeJourneyIfDone(last, true, now);
  for (const t of waiting) emit.ticketUpdated({ ...t, status: 'CANCELLED' });
  for (const departmentId of new Set(waiting.map((t) => t.departmentId))) emit.queueUpdated(staff.hospitalId, departmentId);
  return prisma.journey.findUniqueOrThrow({ where: { id: journey.id }, select: { id: true, status: true, finishedAt: true } });
}
