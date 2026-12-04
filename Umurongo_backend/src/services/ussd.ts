// USSD for basic phones. The menu is parseUssd() in packages/shared; this file does what the patient
// chose, through the same services as the QR check-in. The patient is found by the phone that calls.
// "Simulated" until RURA approves a short code: the messages and the format are the real ones.
import type { Language } from '@prisma/client';
import { OPEN_TICKET_STATUSES, USSD_MAX_LENGTH, displayNumber, en, normalizeRwandaPhone, parseUssd, roomLabel, rw, ussdScreenText, waitPhrase, type UssdStep } from '@umurongo/shared';
import { prisma } from '../db';
import { HttpError } from '../http';
import { arriveByCode, facilityByCode, requestHelp, startCheckIn } from './checkin';
import { requestPause } from './pause';
import { deptName } from './queue';
import { positionOf, ticketInclude } from './views';

export interface UssdRequest {
  sessionId: string;
  serviceCode: string;
  phoneNumber: string;
  /** Everything typed so far, separated by "*". */
  text: string;
}
export interface UssdReply {
  end: boolean;
  text: string;
}
/** Like SmsProvider: how one USSD gateway sends requests and expects answers. */
export interface UssdProvider {
  name: string;
  read(body: Record<string, unknown>): UssdRequest;
  write(reply: UssdReply): string;
}

/** Africa's Talking: form fields in, "CON ..." (menu) or "END ..." (last screen) out. */
export const africasTalkingUssd: UssdProvider = {
  name: 'africastalking',
  read: (b) => ({ sessionId: String(b.sessionId ?? ''), serviceCode: String(b.serviceCode ?? ''), phoneNumber: String(b.phoneNumber ?? ''), text: String(b.text ?? '') }),
  write: (r) => `${r.end ? 'END' : 'CON'} ${r.text}`,
};

const dict = (language: Language) => (language === 'EN' ? en : rw);

async function openVisit(phone: string) {
  const journey = await prisma.journey.findFirst({ where: { phone, status: { in: ['ACTIVE', 'REFERRED'] }, expiresAt: { gt: new Date() } }, orderBy: { lastActivityAt: 'desc' } });
  if (!journey) return null;
  const ticket = await prisma.ticket.findFirst({ where: { journeyId: journey.id, status: { in: OPEN_TICKET_STATUSES } }, include: ticketInclude, orderBy: { joinedAt: 'desc' } });
  return { journey, ticket };
}

async function checkIn(input: Extract<UssdStep, { action: 'CHECK_IN' }>, phone: string): Promise<string> {
  const { language } = input;
  const w = dict(language).ussd;
  const { facilityCode, ready, ...who } = input.checkIn;
  const hospital = await facilityByCode(facilityCode).catch(() => null);
  if (!hospital) return w.facilityNotFound;
  // A gateway may send the last screen twice: the same person within 2 minutes is the same check-in.
  const same = await prisma.journey.findFirst({
    where: { phone, displayName: who.displayName, startHospitalId: hospital.id, startedAt: { gt: new Date(Date.now() - 120_000) }, checkInChannel: 'USSD' },
    include: { tickets: { include: { department: true }, orderBy: { joinedAt: 'asc' }, take: 1 } },
  });
  if (same?.tickets[0]) return w.checkedIn(displayNumber(same.tickets[0]), same.tickets[0].aheadAtJoin, deptName(same.tickets[0].department, language));
  const c = await startCheckIn(hospital.id, { ...who, channel: 'USSD', phone, language, have: ready ? ['ID_SHOWN', 'INSURANCE_CARD_SHOWN', 'REFERRAL_LETTER'] : [] });
  if (!c.visit) {
    await requestHelp(c.token);
    return w.needHelp;
  }
  return w.checkedIn(c.visit.number, c.visit.ahead, language === 'EN' ? c.visit.nameEn : c.visit.nameRw);
}

async function referral(input: Extract<UssdStep, { action: 'REFERRAL' }>): Promise<string> {
  const w = dict(input.language).ussd;
  const hospital = await facilityByCode(input.facilityCode).catch(() => null);
  if (!hospital) return w.facilityNotFound;
  try {
    const v = await arriveByCode(hospital.id, input.code);
    return w.checkedIn(v.number, v.ahead, input.language === 'EN' ? v.nameEn : v.nameRw);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return w.codeNotFound;
    throw e;
  }
}

async function act(step: Extract<UssdStep, { type: 'ACTION' }>, phone: string): Promise<string> {
  if (step.action === 'CHECK_IN') return checkIn(step, phone);
  if (step.action === 'REFERRAL') return referral(step);

  const { language } = step;
  const w = dict(language).ussd;
  const visit = await openVisit(phone);
  if (step.action === 'NEXT' && visit && !visit.ticket) {
    // Referred to another facility and on the way there.
    const r = await prisma.referral.findFirst({ where: { journeyId: visit.journey.id, status: 'SENT' }, include: { toHospital: true, toDepartment: true } });
    if (r) return w.nextPlace(r.toHospital.name, deptName(r.toDepartment, language));
  }
  if (!visit?.ticket) return w.noVisit;
  const t = visit.ticket;

  if (step.action === 'PAUSE' || step.action === 'RESUME') {
    try {
      await requestPause(visit.journey.id, step.action);
      return step.action === 'PAUSE' ? w.pauseAsked : w.resumeAsked;
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) return w.pauseNotPossible;
      throw e;
    }
  }
  const room = t.room ?? t.staff?.room ?? null;
  const place = room ? roomLabel(room, language) : language === 'EN' ? t.department.locationEn : t.department.locationRw;
  if (step.action === 'NEXT') return w.nextPlace(deptName(t.department, language), place);
  if (t.status !== 'CHECKED_IN' && t.status !== 'WAITING') return w.status(displayNumber(t), dict(language).ticket.status[t.status], place);
  const pos = await positionOf(t);
  return w.place(displayNumber(t), pos.ahead, deptName(t.department, language), waitPhrase(language, pos.estimate));
}

export async function handleUssd(req: UssdRequest): Promise<UssdReply> {
  const step = parseUssd(req.text);
  if (step.type === 'SCREEN') return { end: false, text: ussdScreenText(step) };
  const phone = normalizeRwandaPhone(req.phoneNumber);
  if (!phone) return { end: true, text: dict(step.language).ussd.error };
  try {
    return { end: true, text: (await act(step, phone)).slice(0, USSD_MAX_LENGTH) };
  } catch (e) {
    if (e instanceof HttpError) return { end: true, text: dict(step.language).ussd.closed };
    console.error('USSD failed', e);
    return { end: true, text: dict(step.language).ussd.error };
  }
}
