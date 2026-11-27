// Public, read-only routes: the patient page (by secret journey token) and the TV.
// Neither ever returns a phone number, a full name or another patient's name.
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db';
import { h, notFound } from '../http';
import { rateLimit } from '../rate-limit';
import { buildPublicJourneyView } from '../services/journeys';
import { buildTvView } from '../services/views';
import { PUBLIC_TOKEN } from '../tokens';
import { idParam, tokenParam } from './schemas';

export const publicRoutes = Router();

// Many patients share one IP (hospital Wi-Fi behind NAT, a mobile carrier's gateway), and every
// open page refetches when its line moves. So the limit is per page (per ticket token), with a
// much higher ceiling per IP. Tokens are 128-bit random, so the ceiling is not what stops guessing.
const perTicketPage = rateLimit(60, 60_000, (req) => `ticket:${req.params.token}`);
const perJourneyPage = rateLimit(60, 60_000, (req) => `journey:${req.params.token}`);
const perIpPatientPages = rateLimit(3000, 60_000, (req) => `tickets-ip:${req.ip}`);
// A waiting room has up to a few TVs behind one IP, each refetching on every call.
const perIpTv = rateLimit(600, 60_000, (req) => `tv:${req.ip}:${req.params.id}`);

const focusQuery = z.object({ ticket: z.string().regex(PUBLIC_TOKEN, 'Invalid link').optional() });

/** The patient page: the journey's current ticket plus the journey across facilities. */
publicRoutes.get(
  '/public/journeys/:token',
  perIpPatientPages,
  perJourneyPage,
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { token } = tokenParam.parse(req.params);
    const { ticket } = focusQuery.parse(req.query);
    res.json(await buildPublicJourneyView(token, ticket));
  }),
);

/**
 * Old ticket links (printed tickets, earlier SMS) keep working: 308 to the journey route, showing
 * that ticket. 308 keeps the method, and the token in the URL stays the only secret.
 */
publicRoutes.get(
  '/public/tickets/:token',
  perIpPatientPages,
  perTicketPage,
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { token } = tokenParam.parse(req.params);
    const t = await prisma.ticket.findUnique({ where: { publicToken: token }, select: { journey: { select: { token: true } } } });
    if (!t) throw notFound('Ticket not found');
    res.redirect(308, `/api/public/journeys/${t.journey.token}?ticket=${token}`);
  }),
);

publicRoutes.get(
  '/public/tv/:id',
  perIpTv,
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await buildTvView(idParam.parse(req.params).id));
  }),
);

/** Lets /tv find the hospital when there is only one (pilot 1). */
publicRoutes.get(
  '/public/hospitals',
  h(async (_req, res) => res.json(await prisma.hospital.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }))),
);
