// Journey routes: start a journey, Ready Check, refer to another facility, "Expected referrals
// today", code lookup and arrival. Every input is validated with Zod and every route checks the role
// (COUNTER has the same rights as CLINICIAN). Rules come from @umurongo/shared.
// Privacy: no response here carries a phone number except the reception ticket entry of the
// facility's own new ticket (as on the queue board). Code lookup never returns one, not even masked.
import { Router } from 'express';
import type { DeskCheckInResult } from '@umurongo/shared';
import { mustStaff, requireStaff } from '../auth';
import { patientUrl } from '../env';
import { h, HttpError } from '../http';
import { rateLimit } from '../rate-limit';
import { completeVisit, lookupJourney, updateReadyCheck } from '../services/journeys';
import { mustCurrentTicket, referCurrent, startJourney } from '../services/queue';
import { arriveJourney, incomingReferrals, referToFacility } from '../services/referrals';
import { toQueueEntry, toReceptionEntry } from '../services/views';
import { myQueue } from './staff';
import { completeVisitBody, idParam, incomingQuery, lookupQuery, readyCheckBody, referralBody, startJourneyBody } from './schemas';

export const journeyRoutes = Router();

const RECEPTION = requireStaff('RECEPTIONIST');
const SERVING = requireStaff('CLINICIAN', 'COUNTER');

// Code lookup: 20 per minute per staff member and 60 per minute per IP. Codes have a check
// character and 32^5 combinations, and every lookup is audited, so guessing is slow and visible.
const lookupPerStaff = rateLimit(20, 60_000, (req) => `lookup-staff:${(req.res?.locals.staff as { id?: string } | undefined)?.id ?? req.ip}`);
const lookupPerIp = rateLimit(60, 60_000, (req) => `lookup-ip:${req.ip}`);

journeyRoutes.post(
  '/journeys',
  RECEPTION,
  h(async (req, res) => {
    const input = startJourneyBody.parse(req.body);
    const r = await startJourney(mustStaff(res), { ...input, checkInChannel: 'DESK' });
    const body: DeskCheckInResult = {
      visitNumber: r.visitNumber,
      arrivalPathway: r.journey.arrivalPathway,
      insurance: r.journey.insurance ?? 'NONE',
      code: r.journey.code,
      token: r.journey.token,
      ticket: toReceptionEntry(r.ticket),
      readyCheck: r.readyCheck,
      peopleAhead: r.peopleAhead,
      estimateMinutes: r.estimateMinutes,
      patientUrl: patientUrl(r.journey.token),
    };
    res.status(201).json(body);
  }),
);

journeyRoutes.put(
  '/journeys/:id/ready-check',
  RECEPTION,
  h(async (req, res) => {
    const { id } = idParam.parse(req.params);
    res.json(await updateReadyCheck(mustStaff(res), id, readyCheckBody.parse(req.body)));
  }),
);

journeyRoutes.get(
  '/journeys/lookup',
  RECEPTION,
  lookupPerIp,
  lookupPerStaff,
  h(async (req, res) => {
    const { code } = lookupQuery.parse(req.query);
    res.json(await lookupJourney(mustStaff(res), code));
  }),
);

journeyRoutes.post(
  '/journeys/:id/arrive',
  RECEPTION,
  h(async (req, res) => {
    const { id } = idParam.parse(req.params);
    res.status(201).json(await arriveJourney(mustStaff(res), id));
  }),
);

journeyRoutes.get(
  '/referrals/incoming',
  RECEPTION,
  h(async (req, res) => {
    const { date } = incomingQuery.parse(req.query);
    res.json(await incomingReferrals(mustStaff(res), date));
  }),
);

/**
 * Refer the patient being served now. To another facility: a Referral with a reason category.
 * Inside this facility: the next-step ticket (same as POST /api/me/refer).
 */
journeyRoutes.post(
  '/tickets/:id/referrals',
  SERVING,
  h(async (req, res) => {
    const staff = mustStaff(res);
    const { id } = idParam.parse(req.params);
    const body = referralBody.parse(req.body);
    if (!body.toHospitalId || body.toHospitalId === staff.hospitalId) {
      await mustCurrentTicket(staff, id);
      const child = await referCurrent(staff, body.toDepartmentId);
      return res.status(201).json({ referral: null, referredTo: toQueueEntry(child), ...(await myQueue(staff)) });
    }
    if (!body.reasonCategory) throw new HttpError(400, 'reasonCategory: choose a reason for the referral');
    const referral = await referToFacility(staff, id, { toHospitalId: body.toHospitalId, toDepartmentId: body.toDepartmentId, reasonCategory: body.reasonCategory });
    res.status(201).json({ referral, referredTo: null, ...(await myQueue(staff)) });
  }),
);

/**
 * Visit complete, closed by staff (e.g. the patient left before the pharmacy). Waiting tickets here
 * are cancelled with the reason; refused while the patient is being served or results are pending.
 */
journeyRoutes.post(
  '/journeys/:id/complete',
  requireStaff('RECEPTIONIST', 'CLINICIAN', 'COUNTER'),
  h(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const { reason } = completeVisitBody.parse(req.body);
    res.json(await completeVisit(mustStaff(res), id, reason));
  }),
);
