// Referrals to another facility: the nurse or doctor refers, the receiving facility sees the patient
// in "Expected referrals today", and reception marks the arrival. Same journey, same code, no new
// registration and no new Ready Check. (Inside one facility a next-step ticket is used instead.)
import type { ReferralReason, Staff } from '@prisma/client';
import {
  displayNumber,
  estimateWaitMinutes,
  kigaliDate,
  kigaliMidnight,
  placeReferredPatient,
  referralTransition,
  type ArriveResult,
  type IncomingReferral,
  type ReferralView,
} from '@umurongo/shared';
import { prisma } from '../db';
import { patientUrl } from '../env';
import { HttpError, notFound } from '../http';
import { emit } from '../realtime';
import { sendTemplate } from '../sms/outbox';
import { audit } from './audit';
import { notify } from './notify';
import { checkExpiry, journeyInclude, mustBeOpen, readyCheckView, referralView, touchJourney, visibleJourney } from './journeys';
import { afterQueueChange, autoStatus, createTicket, deptName, emitTicket, mustCurrentTicket, nextVisitNumber } from './queue';
import { avgMinutesOf, hospitalOf, servingStaffCount, toReceptionEntry, waitingOrder } from './views';

const DAY_MS = 86_400_000;
const referralInclude = { fromHospital: true, toHospital: true, toDepartment: true } as const;

/**
 * Rule: refer the patient being served now to a department of another facility. The ticket becomes
 * REFERRED, a Referral is SENT, the journey becomes REFERRED, the patient gets the REFERRED SMS with
 * the code, and the receiving facility gets referral:new. Refused (409) if the journey is not open,
 * already has a referral on its way, or the target department is closed.
 */
export async function referToFacility(
  staff: Staff,
  ticketId: string,
  input: { toHospitalId: string; toDepartmentId: string; reasonCategory: ReferralReason },
  now = new Date(),
): Promise<ReferralView> {
  const t = await mustCurrentTicket(staff, ticketId);
  const toHospital = await prisma.hospital.findUnique({ where: { id: input.toHospitalId } });
  if (!toHospital) throw notFound('Facility not found');
  const target = await prisma.department.findFirst({ where: { id: input.toDepartmentId, hospitalId: toHospital.id } });
  if (!target) throw notFound('Department not found');
  if (!target.isOpen) throw new HttpError(409, `${target.nameEn} at ${toHospital.name} is closed`);
  const journey = await mustBeOpen(t.journey, now);
  if (await prisma.referral.count({ where: { journeyId: journey.id, status: 'SENT' } })) {
    throw new HttpError(409, 'This journey already has a referral on its way');
  }

  const referral = await prisma.$transaction(async (tx) => {
    // Conditional update: a double click refers once.
    const claimed = await tx.ticket.updateMany({
      where: { id: t.id, status: { in: ['CALLED', 'IN_CONSULTATION'] } },
      data: { status: 'REFERRED', startedAt: t.startedAt ?? now, finishedAt: now },
    });
    if (!claimed.count) throw new HttpError(409, 'You have no patient in that state right now');
    const created = await tx.referral.create({
      data: {
        journeyId: journey.id,
        fromHospitalId: staff.hospitalId,
        toHospitalId: toHospital.id,
        toDepartmentId: target.id,
        fromTicketId: t.id,
        reasonCategory: input.reasonCategory,
        status: 'SENT',
        sentAt: now,
        sentByStaffId: staff.id,
      },
      include: referralInclude,
    });
    await tx.journey.update({ where: { id: journey.id }, data: { status: 'REFERRED' } });
    return created;
  });
  await touchJourney(journey.id, now);
  await audit({
    hospitalId: staff.hospitalId,
    actorId: staff.id,
    action: 'REFERRAL_SENT',
    ticketId: t.id,
    detail: { referralId: referral.id, toHospital: toHospital.id, toDepartment: target.code, reason: input.reasonCategory },
  });
  await sendTemplate({
    hospitalId: staff.hospitalId,
    ticket: { id: t.id, journey },
    template: 'REFERRED',
    vars: { number: displayNumber(t), hospital: toHospital.name, dept: deptName(target, journey.language), code: journey.code },
  });
  await autoStatus(staff, 'AVAILABLE');
  await emitTicket({ ...t, status: 'REFERRED' });
  emit.referralNew(toHospital.id, referral.id);
  await notify({ hospitalId: toHospital.id, kind: 'REFERRAL_SENT', text: `A patient is on the way from ${referral.fromHospital.name} to ${target.nameEn}`, role: 'RECEPTIONIST' });
  await afterQueueChange(t.department);
  return referralView(referral);
}

/**
 * Reception at the receiving facility (or the patient, with their code) marks a referred patient as arrived. Needs a SENT referral
 * to this facility. The referral becomes ARRIVED, the patient joins the referred department's queue
 * (placeReferredPatient, channel REFERRAL), and the sending facility gets referral:arrived.
 */
export async function arriveJourney(staff: { id: string | null; hospitalId: string }, journeyId: string, now = new Date()): Promise<ArriveResult> {
  const found = await visibleJourney({ id: journeyId }, staff.hospitalId);
  if (!found) throw notFound('Journey not found');
  const pending = found.journey.referrals.filter((r) => r.toHospitalId === staff.hospitalId && r.status === 'SENT').at(-1);
  if (!pending) throw new HttpError(409, 'This journey has no referral on its way to this facility');
  const journey = await mustBeOpen(found.journey, now);
  const department = pending.toDepartment;
  if (!department.isOpen) throw new HttpError(409, `${department.nameEn} is closed`);

  // Claim the referral first (a double click arrives once), then create the ticket.
  const claimed = await prisma.referral.updateMany({
    where: { id: pending.id, status: 'SENT' },
    data: { status: referralTransition('SENT', 'ARRIVED'), arrivedAt: now },
  });
  if (!claimed.count) throw new HttpError(409, 'This patient has already arrived');

  const fromTicket = pending.fromTicketId ? await prisma.ticket.findUnique({ where: { id: pending.fromTicketId } }) : null;
  const hospital = await hospitalOf(staff.hospitalId);
  const placed = placeReferredPatient(
    await waitingOrder(department.id),
    { id: 'arriving', priority: fromTicket?.priority ?? 'NORMAL', arrivedAt: now },
    { referralPriority: hospital.referralPriority },
  );
  let ticket;
  try {
    ticket = await createTicket({
      department,
      journeyId: journey.id,
      displayName: journey.displayName,
      language: journey.language,
      priority: placed.priority,
      // A priority given because of the referral setting has no personal reason; the "Referred" chip explains it.
      priorityReason: placed.priority === fromTicket?.priority ? fromTicket.priorityReason : 'NONE',
      channel: 'REFERRAL',
      referralId: pending.id,
      // A new visit at this facility: its own visit number here (no new registration, same code).
      visitNumber: await nextVisitNumber(staff.hospitalId),
      actorId: staff.id,
      auditAction: 'REFERRAL_ARRIVED',
      auditDetail: { referralId: pending.id, fromHospital: pending.fromHospitalId, journeyCode: journey.code },
      now,
    });
  } catch (e) {
    await prisma.referral.update({ where: { id: pending.id }, data: { status: 'SENT', arrivedAt: null } });
    throw e;
  }
  await touchJourney(journey.id, now, { status: 'ACTIVE' });

  const available = await servingStaffCount(department.id);
  const estimate = estimateWaitMinutes(ticket.aheadAtJoin, avgMinutesOf(department, hospital), available);
  await emitTicket(ticket);
  emit.referralArrived(pending.fromHospitalId, pending.id);
  await notify({ hospitalId: pending.fromHospitalId, kind: 'REFERRAL_ARRIVED', text: `A patient you referred has arrived at ${pending.toHospital.name}`, staffId: pending.sentByStaffId });
  await afterQueueChange(department);
  const referral = await prisma.referral.findUniqueOrThrow({ where: { id: pending.id }, include: referralInclude });
  return { referral: referralView(referral), patientUrl: patientUrl(journey.token), ticket: toReceptionEntry(ticket), peopleAhead: ticket.aheadAtJoin, estimateMinutes: estimate };
}

/**
 * "Expected referrals today" at the receiving facility, for one Kigali day: referrals still on their
 * way (SENT up to that day, journey not expired) and referrals that ARRIVED that day. No phone number.
 */
export async function incomingReferrals(staff: Staff, date: string, now = new Date()): Promise<IncomingReferral[]> {
  const day = date === 'today' ? kigaliDate(now) : date;
  const start = kigaliMidnight(day);
  const end = new Date(start.getTime() + DAY_MS);
  const rows = await prisma.referral.findMany({
    where: {
      toHospitalId: staff.hospitalId,
      OR: [
        { status: 'SENT', sentAt: { lt: end } },
        { status: 'ARRIVED', arrivedAt: { gte: start, lt: end } },
      ],
    },
    include: { ...referralInclude, journey: { include: journeyInclude }, tickets: { select: { number: true, hospitalId: true } } },
    orderBy: [{ sentAt: 'asc' }, { id: 'asc' }],
  });
  const result: IncomingReferral[] = [];
  for (const r of rows) {
    let { journey } = r;
    if (r.status === 'SENT') {
      journey = await checkExpiry(journey, now); // an expired journey is marked and left out
      if (journey.status === 'EXPIRED') continue;
    }
    result.push({
      referral: referralView(r),
      journeyId: journey.id,
      code: journey.code,
      displayName: journey.displayName,
      journeyStatus: journey.status,
      readyCheck: readyCheckView(journey),
      arrivalTicketNumber: r.tickets.find((t) => t.hospitalId === staff.hospitalId)?.number ?? null,
    });
  }
  // On their way first, then the ones already here.
  return result.sort((a, b) => Number(a.referral.status === 'ARRIVED') - Number(b.referral.status === 'ARRIVED'));
}
