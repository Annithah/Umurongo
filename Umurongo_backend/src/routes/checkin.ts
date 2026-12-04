// Self check-in (QR poster and USSD), pause / resume, the reception desk, and alerts between staff.
// Public routes: no login. They return the caller's own check-in or visit only, by secret token.
import { Router, type Request } from 'express';
import { z } from 'zod';
import { staffMessageText, type CheckInFacilityView } from '@umurongo/shared';
import { mustStaff, requireStaff } from '../auth';
import { prisma } from '../db';
import { devRoutesEnabled, env } from '../env';
import { h, HttpError, notFound } from '../http';
import { rateLimit } from '../rate-limit';
import { audit } from '../services/audit';
import { arriveByCode, checkInByToken, checkInDepartment, facilityByCode, overrideCheckIn, receptionDesk, requestHelp, sendFromReception, startCheckIn, updateCheckIn } from '../services/checkin';
import { listNotifications, markRead, notify } from '../services/notify';
import { answerPause, reenter, requestPause } from '../services/pause';
import { callNext } from '../services/queue';
import { africasTalkingUssd, handleUssd } from '../services/ussd';
import { toQueueEntry } from '../services/views';
import { safeEqual } from '../tokens';
import { checkInBody, facilityCodeParam, idParam, readyCheckBody, readyItems, reason, staffMessageBody, tokenParam } from './schemas';

export const checkInRoutes = Router();

const ANY_STAFF = requireStaff();
const RECEPTION = requireStaff('RECEPTIONIST');

// ─── Patients: QR check-in ──────────────────────────────────────────────────

// A whole waiting room can share one Wi-Fi address, so the limits are per address and generous.
// Referral codes are guessable by trying, so that one is strict.
const perIp = rateLimit(300, 60_000, (req) => `checkin:${req.ip}`);
const newPerIp = rateLimit(60, 60_000, (req) => `checkin-new:${req.ip}`);
const codePerIp = rateLimit(15, 60_000, (req) => `checkin-code:${req.ip}`);

checkInRoutes.get(
  '/public/check-in/:code',
  perIp,
  h(async (req, res) => {
    const hospital = await facilityByCode(facilityCodeParam.parse(req.params).code);
    const body: CheckInFacilityView = { name: hospital.name, shortCode: hospital.shortCode!, open: !!(await checkInDepartment(hospital.id)) };
    res.json(body);
  }),
);

checkInRoutes.post(
  '/public/check-in/:code',
  newPerIp,
  h(async (req, res) => {
    const hospital = await facilityByCode(facilityCodeParam.parse(req.params).code);
    res.status(201).json(await startCheckIn(hospital.id, { ...checkInBody.parse(req.body), channel: 'QR' }));
  }),
);

/** "I have a referral code": the same journey continues at this facility. */
checkInRoutes.post(
  '/public/check-in/:code/referral',
  codePerIp,
  h(async (req, res) => {
    const hospital = await facilityByCode(facilityCodeParam.parse(req.params).code);
    const { journeyCode } = z.object({ journeyCode: z.string().trim().min(6).max(30) }).parse(req.body);
    res.status(201).json(await arriveByCode(hospital.id, journeyCode));
  }),
);

checkInRoutes.get('/public/check-ins/:token', perIp, h(async (req, res) => res.json(await checkInByToken(tokenParam.parse(req.params).token))));

checkInRoutes.post(
  '/public/check-ins/:token/ready',
  perIp,
  h(async (req, res) => res.json(await updateCheckIn(tokenParam.parse(req.params).token, z.object({ have: readyItems }).parse(req.body).have))),
);

checkInRoutes.post('/public/check-ins/:token/help', perIp, h(async (req, res) => res.json(await requestHelp(tokenParam.parse(req.params).token))));

/** "Gusohoka akanya gato" / "Nagarutse" from the patient page. */
checkInRoutes.post(
  '/public/journeys/:token/pause',
  perIp,
  h(async (req, res) => {
    const { token } = tokenParam.parse(req.params);
    const { request } = z.object({ request: z.enum(['PAUSE', 'RESUME']) }).parse(req.body);
    const journey = await prisma.journey.findUnique({ where: { token }, select: { id: true } });
    if (!journey) throw notFound('Journey not found');
    await requestPause(journey.id, request);
    res.json({ ok: true });
  }),
);

// ─── USSD gateway ───────────────────────────────────────────────────────────

/** The caller's phone number is in the request, so only the gateway (or the simulator) may call this. */
function checkUssdCaller(req: Request) {
  if (env.USSD_MODE === 'live') {
    const given = String(req.query.secret ?? '');
    if (!env.USSD_WEBHOOK_SECRET || !safeEqual(given, env.USSD_WEBHOOK_SECRET)) throw new HttpError(401, 'Bad webhook secret');
  } else if (!devRoutesEnabled) throw notFound('Not found');
}

checkInRoutes.post(
  '/ussd',
  rateLimit(300, 60_000, (req) => `ussd:${req.ip}`),
  h(async (req, res) => {
    checkUssdCaller(req);
    const request = africasTalkingUssd.read(req.body ?? {});
    if (!request.sessionId || request.text.length > 400) throw new HttpError(400, 'Not a USSD request');
    res.type('text/plain').send(africasTalkingUssd.write(await handleUssd(request)));
  }),
);

/** What the /dev/ussd phone dials. */
checkInRoutes.get(
  '/ussd/info',
  h(async (_req, res) => {
    if (env.USSD_MODE !== 'simulate' || !devRoutesEnabled) throw notFound('Not found');
    res.json({ code: env.USSD_CODE });
  }),
);

// ─── Reception desk ─────────────────────────────────────────────────────────

checkInRoutes.get('/reception/desk', RECEPTION, h(async (_req, res) => res.json(await receptionDesk(mustStaff(res)))));

checkInRoutes.post(
  '/reception/call-next',
  RECEPTION,
  h(async (_req, res) => {
    const staff = mustStaff(res);
    const department = staff.departmentId ? await prisma.department.findUnique({ where: { id: staff.departmentId } }) : null;
    if (department?.kind !== 'RECEPTION') throw new HttpError(400, 'You have no reception desk. Ask an admin to assign one.');
    await callNext(staff);
    res.json(await receptionDesk(staff));
  }),
);

checkInRoutes.post(
  '/reception/send',
  RECEPTION,
  h(async (req, res) => {
    const staff = mustStaff(res);
    await sendFromReception(staff, readyCheckBody.parse(req.body));
    res.json(await receptionDesk(staff));
  }),
);

checkInRoutes.post(
  '/check-ins/:id/override',
  RECEPTION,
  h(async (req, res) => {
    const staff = mustStaff(res);
    await overrideCheckIn(staff, idParam.parse(req.params).id, z.object({ reason }).parse(req.body).reason);
    res.json(await receptionDesk(staff));
  }),
);

// ─── Pause and missed calls (reception, or the department serving the patient) ─

checkInRoutes.post(
  '/tickets/:id/pause',
  ANY_STAFF,
  h(async (req, res) => {
    const { confirm } = z.object({ confirm: z.boolean() }).parse(req.body);
    res.json(toQueueEntry(await answerPause(mustStaff(res), idParam.parse(req.params).id, confirm)));
  }),
);

checkInRoutes.post('/tickets/:id/reenter', RECEPTION, h(async (req, res) => res.json(toQueueEntry(await reenter(mustStaff(res), idParam.parse(req.params).id)))));

// ─── Alerts and quick messages ──────────────────────────────────────────────

checkInRoutes.get('/notifications', ANY_STAFF, h(async (_req, res) => res.json(await listNotifications(mustStaff(res)))));

checkInRoutes.post(
  '/notifications/read',
  ANY_STAFF,
  h(async (req, res) => {
    const staff = mustStaff(res);
    const { id } = z.object({ id: idParam.shape.id.optional() }).parse(req.body ?? {});
    await markRead(staff, id);
    res.json(await listNotifications(staff));
  }),
);

checkInRoutes.post(
  '/staff-messages',
  ANY_STAFF,
  h(async (req, res) => {
    const staff = mustStaff(res);
    const m = staffMessageBody.parse(req.body);
    const { hospitalId } = staff;
    if (m.toDepartmentId && !(await prisma.department.count({ where: { id: m.toDepartmentId, hospitalId } }))) throw notFound('Department not found');
    if (m.toStaffId && !(await prisma.staff.count({ where: { id: m.toStaffId, hospitalId, active: true } }))) throw notFound('Staff member not found');
    const room = staff.roomId ? await prisma.room.findUnique({ where: { id: staff.roomId } }) : null;
    if (m.kind === 'ROOM_PAUSE' && !room) throw new HttpError(400, 'You have no room assigned');
    const text = staffMessageText(m.kind, { number: m.visitNumber, room: room?.name });
    const n = await notify({ hospitalId, kind: 'STAFF_MESSAGE', text, departmentId: m.toDepartmentId, staffId: m.toStaffId, senderId: staff.id });
    await audit({ hospitalId, actorId: staff.id, action: 'STAFF_MESSAGE', entityType: 'Notification', entityId: n.id, detail: { text } });
    res.status(201).json({ ok: true, text });
  }),
);
