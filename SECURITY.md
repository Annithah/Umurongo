# Umurongo security review (Sprint 5, 2026-11-19)

Scope: the API (`Umurongo_backend`), the web app (`Umurongo_frontend`), Socket.IO, the SMS
webhooks, configuration (`render.yaml`, `vercel.json`, env) and dependencies. Reviewed against the
OWASP Top 10 (2021). Every fix below is covered by a test in `Umurongo_backend/test/security.test.ts`,
`edge-cases.test.ts` or `live-cache.test.ts` unless noted.

Status legend: **Fixed** (changed in this sprint), **OK** (checked, already sound), **Open** (risk
accepted for pilot 1, with the reason and the plan).

## Summary

| # | Finding | Severity | Status |
| --- | --- | --- | --- |
| 1 | `/api/dev/reset` let any hospital admin wipe every hospital's data (demo mode is on in `render.yaml`) | High | Fixed |
| 2 | A clinician double-clicking "Call next" could be given 2 or 3 patients at once; "Finish" could run twice | High | Fixed |
| 3 | Manual job runs (Admin > Jobs) acted on all hospitals | Medium | Fixed |
| 4 | Patient-page rate limit was one shared bucket per IP: 100+ patients on hospital Wi-Fi (one NAT IP) would get "Too many requests" | Medium (availability) | Fixed |
| 5 | No security headers on the API (CSP, HSTS, frame options) and none on the web app | Medium | Fixed |
| 6 | JWT algorithm not pinned on verify | Low | Fixed |
| 7 | Production config could start with a short `JWT_SECRET` or a `*` / http CORS origin | Low | Fixed |
| 8 | Simulated SMS reply (dev panel) could match a visit of another hospital | Low | Fixed |
| 9 | Socket.IO accepted 1 MB messages and unlimited room joins | Low | Fixed |
| 10 | Under burst load the DB pool ran out: 500 errors and failed "Call next" (P2024, P2028) | Medium (availability) | Fixed (see PERFORMANCE.md) |
| 11 | 6 production dependency advisories (prisma CLI, react-router, zod), 12 dev-only | Low to Medium | Open, mitigated (A06) |
| 12 | Job run history (Admin > Jobs) is shared by all hospitals on the server | Low | Open |
| 13 | No MFA for staff; sessions are 8 h bearer tokens in `sessionStorage` | Low to Medium | Open |
| 14 | Rate limiter and live cache are in memory, per API process | Low | Open (one instance in pilot 1) |
| 15 | `DEMO_MODE=true` in `render.yaml` turns on the demo helpers in production | Medium | Open: set `DEMO_MODE=false` for the real pilot |

## A01 Broken access control

- **OK** Every staff route goes through `requireStaff()`, which re-reads the staff row on each
  request: a deactivated account or a role change applies at once, even with a valid token.
- **OK** Every query of a staff route is scoped to `staff.hospitalId` (tickets, departments,
  rooms, staff, audit, SMS outbox, analytics, search, referrals, status changes). Ids from another
  hospital answer 404, never 403, so they do not even confirm the id exists.
  *Test:* a second hospital is created next to District Hospital Demo; its admin, reception and
  doctor try 24 reads and writes on the demo hospital's ids (queue, ticket, cancel, priority,
  reorder, no-show, call again, staff status, department, room, staff account, invite, new account
  linked to a demo hospital department or room, referral to a demo hospital department). All are
  refused and nothing changes in the demo hospital.
- **OK** Roles: reception-only actions, serving-only actions and admin routes are checked per
  route (existing tests in `queue.test.ts` and `admin.test.ts`).
- **OK** Patients never sign in. A patient page is reached only with its 128-bit random link token;
  it shows the patient's own ticket, never a phone number or another patient's name (existing privacy tests).
- **OK** Socket.IO: `hospital:<id>` rooms need a staff token of that hospital. Public rooms
  (`department:`, `tv:`, `ticket:`) only carry "something changed" events without personal data.
- **Fixed (1)** `/api/dev/reset` truncates every table. It is mounted when `DEMO_MODE=true`, which
  `render.yaml` sets, so any hospital admin on a shared server could wipe all hospitals. It now
  refuses (403) unless the database holds only the demo hospital and the caller is its admin.
- **Fixed (3)** "Run now" on Admin > Jobs ran the daily close, retention and SMS outbox for every
  hospital. A manual run is now limited to the admin's hospital; the scheduler still runs all.
- **Fixed (8)** The dev panel's "simulate a reply" now only matches visits of the caller's hospital.
- **Open (12)** `JobRun` rows have no hospital, so every admin sees the run history (job name,
  time, counts such as "closed OPD: 3"). No personal data. Plan: add `hospitalId` to `JobRun` when a
  second hospital joins.

## A02 Cryptographic failures

- **OK** Passwords: bcrypt (cost 10), minimum 10 characters. Unknown emails are compared with a
  dummy hash, so a wrong email takes as long as a wrong password.
- **OK** Invite links: 128-bit random, stored only as a SHA-256 hash, valid 7 days, single use.
- **Fixed (6)** JWTs are signed and verified with `HS256` only (`algorithms: ['HS256']`).
  *Test:* unsigned (`alg: none`), wrong key, HS512 and expired tokens are all refused.
- **Fixed (7)** In production the API refuses to start with a `JWT_SECRET` shorter than 32
  characters (Render generates 64).
- **OK** TLS is terminated by Render and Vercel. HSTS is now sent by both (A05).
- **Open (13)** Phone numbers are stored in clear (needed to send SMS) and removed after 30 days
  by the retention job. Backups contain them (see RUNBOOK.md: encrypt and rotate backups).

## A03 Injection

- **OK** All database access goes through Prisma. The two raw queries use tagged templates
  (`$queryRaw\`...${value}\``), which are parameterised. The only `$executeRawUnsafe` is a constant
  `TRUNCATE` in the demo seed.
- **OK** Every body, query and path parameter is validated with zod (lengths, formats, enums);
  invalid input answers 400 with a readable message and no stack trace.
- **OK** React escapes all output; there is no `dangerouslySetInnerHTML`.
- **OK** CSV export (analytics) neutralises cells starting with `= + - @` (formula injection) and
  contains no names or phone numbers.
- **OK** SMS text is converted to GSM-7 and length-checked; templates are fixed.

## A04 Insecure design

- **Fixed (2)** Calling the next patient is now one database transaction that locks the
  department row (`SELECT ... FOR UPDATE`), re-checks that the caller has no patient, picks and
  claims. Two clinicians clicking at the same moment never get the same patient, and one clinician
  double-clicking never gets two. Before the fix, five fast clicks gave one doctor three patients
  (reproduced by the new test against the old code). "Finish" is now a conditional update: a double
  click finishes once (one audit row, one feedback SMS).
  *Tests:* two clinicians and one waiting patient; one clinician clicking five times at once; three
  clinicians at once; double finish; six simultaneous registrations get six different numbers.
- **OK** Daily ticket numbers come from one atomic `UPDATE ... RETURNING` with the Kigali date,
  so they restart at 001 after midnight Kigali time (22:00 UTC). *Tests added.*
- **OK** Privacy by design: names are first names or initials, the TV shows numbers and rooms
  only, only reception sees phones.

## A05 Security misconfiguration

- **Fixed (5)** API headers (helmet): `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`
  (the API only serves JSON), `Strict-Transport-Security` (180 days), `X-Content-Type-Options`,
  `X-Frame-Options`, `Referrer-Policy: no-referrer` (patient tokens never leak in Referer),
  `Cross-Origin-Resource-Policy`, and `Cache-Control: no-store` on every API answer.
  `X-Powered-By` is off. *Test:* `security.test.ts > headers`.
- **Fixed (5)** Web app headers in `vercel.json`: a CSP that allows scripts from the app's own
  origin only (no inline scripts; verified on the production build in Chromium: sign-in,
  reception, queue board, TV and patient page load with no violations), fonts from Google Fonts,
  API and sockets over https/wss; plus HSTS, `X-Frame-Options: DENY`, `nosniff`,
  `Referrer-Policy: no-referrer` and a `Permissions-Policy` that turns off camera, microphone,
  location and payment.
- **Fixed (7)** CORS: only the configured origins; in production every origin must be `https://`
  and `*` is refused at start-up. *Test:* a foreign origin gets no CORS headers.
- **OK** Errors: the error handler never sends stack traces; unknown errors answer
  "Something went wrong" and are logged on the server.
- **OK** Body size limited to 100 kB (JSON and forms). *Test:* 413 for a 200 kB body.
- **Open (15)** `render.yaml` sets `DEMO_MODE=true` (the hackathon demo). That mounts `/api/dev/*`:
  simulated SMS list (reception only), demo "advance" and reset (admin only, now guarded). For the
  real pilot set `DEMO_MODE=false` in Render.

## A06 Vulnerable and outdated components

`npm audit fix` (non-breaking) was applied. What is left (`npm audit`, 2026-11-19):

| Package | Where | Advisory | Why it is acceptable for now | Plan |
| --- | --- | --- | --- | --- |
| zod 3.25 | API, runtime | Memory use when validating huge constrained arrays (GHSA-mrhx-c7xc-m3w5) | No schema uses arrays, and bodies are capped at 100 kB before zod runs | Upgrade to zod 4 (breaking API) after the pilot starts |
| prisma 6.19 (`@prisma/config` > deepmerge-ts) | CLI and config loading | Stack exhaustion on recursive objects | Only reached by the CLI with our own config, never by request data | Prisma 7 upgrade (major) |
| react-router-dom 6.30 | Web | Open redirect via backslash in `<Link>`/`navigate`; SSR hydration issue | The app never navigates to a user-supplied URL (only to server-issued `/t/<token>`), and does not use SSR | React Router 7 upgrade |
| vite 5, vitest 2, esbuild, tinypool, @vitest/mocker | Dev and build only | Dev-server file access and test-runner issues | Never deployed; the production build is static files | Vite 6 / Vitest 3 upgrade |
| workbox-build > glob, serialize-javascript | Build only | ReDoS / DoS in build tooling | Build time only, on our own files | Follows the vite-plugin-pwa upgrade |
| autocannon > uuid, hyperid | Load test only | | Dev tool | Follow upstream |

Production-only count (`npm audit --omit=dev`): 6 (4 high, 2 moderate), all in the rows above.

## A07 Identification and authentication failures

- **OK** Sign-in is rate-limited per IP (10 per minute) and per account (5 per minute), with
  `Retry-After`. Invite pages are limited too.
- **OK** Sessions: 8-hour tokens kept in `sessionStorage` (per tab, gone when the tab closes,
  never `localStorage`), and re-validated against the staff row on every request.
- **Open (13)** No MFA and no server-side session list: a stolen token works until it expires
  unless the account is deactivated or `JWT_SECRET` is rotated (signs everyone out). Acceptable for
  pilot 1 on hospital devices; plan TOTP for admins later.

## A08 Software and data integrity failures

- **OK** SMS webhooks need `SMS_WEBHOOK_SECRET` (compared in constant time), and the API refuses to
  start in live SMS mode without it. Prefer the `x-webhook-secret` header over `?secret=` where the
  provider supports it (query strings can end up in proxy logs).
- **OK** `package-lock.json` with `npm ci`; install scripts are allow-listed in `package.json`.

## A09 Security logging and monitoring failures

- **OK** Audit log for every queue action, staff status change, sign-in, invite, settings change
  and manual job run, with who, when and why (reasons are required for cancel, reorder and priority).
- **Open** No alerting yet. Set an uptime monitor on `/api/health` (RUNBOOK.md) and review the
  audit log weekly during the pilot. Failed sign-ins are rate-limited but not written to the audit
  log (the log is per hospital and an unknown email has none).

## A10 Server-side request forgery

- **OK** The only outbound calls go to the SMS provider URL from the environment. No user input
  chooses a URL.

## Availability findings (rate limits and load)

- **Fixed (4)** Patient pages are now limited per page (60 requests per minute per ticket token)
  with a ceiling of 3,000 per minute per IP. Many patients behind one NAT IP can follow their
  pages, while one page hammered in a loop gets 429. The TV limit is 600 per minute per IP and TV.
  *Test:* 40 pages from one IP refetching 3 times all get 200; 70 requests for one page get 429.
- **Fixed (9)** Socket.IO: message size limit 16 kB (was 1 MB), at most 30 rooms per connection.
- **Fixed (10)** See PERFORMANCE.md: shared live-view cache, bigger DB pool, longer transaction wait.
- **Open (14)** The rate limiter and the live cache live in the API process. Pilot 1 runs one
  instance. Before running several instances, move both to Redis or Postgres.

## How to re-check

```sh
npm test                 # all unit and API tests, including security.test.ts
npm run test:e2e         # browser tests, including the accessibility scan
npm audit --omit=dev     # production dependencies
```
