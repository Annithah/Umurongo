# Umurongo performance (Sprint 5, 2026-11-19)

Target for pilot 1: **300 tickets a day, 20 staff screens, 3 waiting-room TVs, 200 patient pages
open at the same time**, with live updates over Socket.IO.

## How it is measured

`npm run load:test` (script: `scripts/load/load-test.mjs`). It re-seeds the **test** database,
starts its own API on port 4100 and opens real Socket.IO clients that behave like the web app:
they refetch over HTTP when an event arrives (coalesced 150 ms) and every 30 s.

- 9 "My queue" screens (4 OPD doctors, paediatrics, maternity, lab, cashier, pharmacy) that call,
  start, refer and finish patients; 9 reception queue boards; 2 admin dashboards; 3 TVs.
- 200 patients already waiting with their page open (OPD 60%, PED 25%, MAT 15%), plus a new page
  for every walk-in during the run. Next steps follow OPD -> LAB -> CSH -> PHA.
- The day runs at `SPEED` x real time. The measured run used `SPEED=5` for 240 s:
  **17.4 writes per minute, 9.3 times the average write rate of a 300-ticket day** (about 900
  writes over 8 busy hours), so roughly 3 times a peak hour.
- Then the API is killed (a crash), restarted after 3 s, and the reconnect is measured.
- Then autocannon stresses the two public endpoints (patient page with 50 connections, TV with 20).

Environment: everything on one development laptop (4 cores, about 1 GB of free RAM): the API,
PostgreSQL, the 230 simulated clients and autocannon. Numbers on a Render instance with its own
database will be better; treat these as a pessimistic floor.

## Results

### Before Sprint 5 fixes (same test)

| Route | Requests | Errors | p50 ms | p95 ms |
| --- | ---: | ---: | ---: | ---: |
| GET patient page | 4,622 | 145 | 1,129 | 9,035 |
| GET /departments | 638 | 11 | 451 | 9,580 |
| GET /me/queue | 522 | 9 | 568 | 10,095 |
| GET /queues/:id | 522 | 9 | 899 | 12,928 |
| GET TV | 174 | 3 | 980 | 12,929 |
| POST call-next | 23 | 2 (500) | 1,335 | 29,346 |
| POST walk-ins | 7 | 1 | 2,139 | 26,469 |

Errors were database pool timeouts (Prisma P2024) and an expired call transaction (P2028): a doctor's
"Call next" failing with 500 at a busy moment.

**Cause:** when a line moves, every open page of that department refetches within 150 ms. With
128 OPD pages, each page computed the same OPD line and staff counts (about 13 queries each) on a
pool of 9 connections.

### After the fixes

| Route | Requests | Errors | p50 ms | p95 ms | p99 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| GET patient page | 4,443 | 0 | 427 | 1,459 | 1,636 |
| GET /departments | 550 | 0 | 123 | 563 | 1,729 |
| GET /me/queue | 450 | 0 | 163 | 759 | 1,775 |
| GET /queues/:id | 450 | 0 | 247 | 1,006 | 1,801 |
| GET TV | 150 | 0 | 267 | 909 | 1,346 |
| GET /staff | 100 | 0 | 176 | 829 | 1,765 |
| POST call-next | 29 | 0 | 79 | 2,324 | 5,192 |
| POST start | 20 | 0 | 589 | 6,440 | 6,444 |
| POST walk-ins | 9 | 0 | 74 | 6,684 | 6,684 |
| POST refer | 9 | 0 | 162 | 4,836 | 4,836 |
| POST finish | 4 | 0 | 43 | 157 | 157 |

Zero errors. Reads stay under 1.5 s at p95 at 9 times the average load. Writes are fast in the
middle (p50 under 0.6 s) but their p95 is several seconds: a write that lands in the middle of a
refetch burst waits for the Node event loop and the database, which on this laptop also run the 230
simulated clients. At real speed (one ninth of this write rate) bursts do not overlap.

At real speed the 200 patient pages make about **220 requests per minute** in total (3.7 per
second), far under what the API serves.

**Headroom (autocannon, after the fixes):**

| Endpoint | Connections | Requests/s | p50 ms | p97.5 ms | p99 ms | Errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Patient page (200 different tokens) | 50 | 271 | 175 | 289 | 336 | 0 |
| TV | 20 | 2,944 | 5 | 19 | 30 | 0 |

(autocannon reports p97.5 rather than p95; p95 is lower.) The patient page serves about 70 times the
pilot's real-speed demand on this laptop.

### Socket reconnect after a crash

The API process was killed, restarted after 3 s, and 234 clients were watched:

- 232 of 234 reported a reconnect within the 30 s window. The 2 others were pages opened in the
  last second before the crash whose first connection had not finished; the script now counts any
  connect after the crash (fixed after this run).
- Time from "API healthy again" to reconnected: **p50 2.0 s, p95 4.6 s, max 9.6 s.** This is the
  Socket.IO client backoff (1 s, doubling, capped at 10 s, with jitter), which spreads the
  reconnect so 230 clients do not arrive at once.
- Total outage seen by a client (crash to reconnected, including the 3 s down and the API start):
  p50 7.3 s, p95 9.9 s, max 14.8 s. Screens show "Reconnecting..." meanwhile.
- After reconnecting, every client rejoins its rooms and refetches: the refetch burst of 209
  patient pages had **p95 735 ms, 0 errors**.
- Events work again: one OPD call after the restart reached **120 of 120** OPD patient pages,
  p95 65 ms after the call.

## What changed for performance

1. **Shared live-view cache** (`src/services/live-cache.ts`). Screens asking for the same view at
   the same moment (a department's line and staff counts, the TV, department summaries) share one
   computation for up to 2 s. Every live event clears the cache before clients are told, so a
   refetch caused by an event never sees data from before it. Only read routes use it; queue
   changes always read the database. Off in tests.
2. **Lighter line query** for patient pages and TVs: only the columns the order needs, no joins.
3. **Two indexes** on tickets: `(staffId, status)` (a staff member's current patient, on every
   "My queue" refresh) and `(hospitalId, status)` (live counts). Both used to scan a table that
   grows by about 300 rows a day. Migration `20261119113009_perf_indexes`.
4. **Database pool** of 20 connections by default (`DB_POOL_SIZE`), was 9.
5. **Call-next transaction** waits up to 10 s for a connection instead of failing after 2 s.
6. **HTTP keep-alive** 65 s on the server, so busy clients do not reuse a socket being closed.
7. **Rate limits per patient page** rather than per IP (see SECURITY.md), so 200 patients behind
   the hospital Wi-Fi are not refused.

## Not measured yet

- On the real hosting (Render web service plus Render PostgreSQL, Vercel). Run the script against a
  staging copy, never production, and over a real phone network.
- A full 8-hour day at real speed (memory leaks, long-lived sockets). The final 5x confirmation run
  with the corrected reconnect metric was stopped by the machine running low on memory; the
  numbers above come from the previous complete run with all fixes in place.
- More than one API instance: the cache and rate limiter are per process (see SECURITY.md, item 14).

## Re-run

```sh
npm run db:start                  # local database
npm run load:test                 # defaults: 180 s at 30x (heavy stress)
DURATION_S=240 SPEED=5 npm run load:test   # the run reported above
```

Results are printed and written to `scripts/load/results.json` (not committed); the API's log is
in `scripts/load/api.log`. Close other heavy programs first: the test runs about 230 clients.
