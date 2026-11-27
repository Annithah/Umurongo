# Development phases

What is built, what is tested and what is ready for the demo (16 Dec 2026, code freeze 14 Dec).
Updated at each checkpoint. Source of truth for rules: `CLAUDE.md`.

Status words:
- **Done**: built and covered by automated tests.
- **Demo-ready**: done, and checked by hand in the browser against the demo script.
- **In progress** / **Not started**.

Last update: 27 Nov 2026, Sprint 1 checkpoint B.

## Phase 1: one hospital (pilot 1, built 18-19 Nov)

Everything here works for a single facility and is covered by tests (shared, API and web unit tests,
Playwright end-to-end and accessibility tests run by hand).

| Workflow | Status | Notes |
| --- | --- | --- |
| Staff login, roles, 8 h sessions, rate-limited login | Done | RECEPTIONIST, CLINICIAN, COUNTER, HOSPITAL_ADMIN |
| Walk-in registration and queue ticket | Done | Free-text note removed (checkpoint B). Every walk-in now starts a journey with a code |
| Queue board, reorder with a required reason | Done | Audited |
| Staff status (Available, Busy, In surgery, Away, Off duty) | Done | Live over Socket.IO |
| My queue: call next (row lock), start, finish, no-show after grace | Done | |
| Next step inside the facility (lab, cashier, pharmacy) | Done | Free-text note removed (checkpoint B) |
| Patient page `/t/:token` (place in line, doctor status, timeline) | Done | Kinyarwanda default, EN switch |
| TV `/tv/:facilityId` | Done | Bilingual |
| Printed ticket with QR | Done | Shows the ticket number; journey code comes in Sprint 2 |
| SMS: simulate mode, outbox, retries, feedback replies, Africa's Talking provider | Done | Every template tested at 160 characters |
| Admin: departments, rooms, staff, hours, SMS previews, queue settings | Done | |
| Analytics and CSV export | Done | Time per stage inside one facility |
| Jobs: phone deletion, daily close | Done | Daily-close test now uses a fixed clock (checkpoint A) |
| Security: helmet/CSP, rate limits, audit log | Done | See SECURITY.md |

## Phase 2: journeys across facilities (Sprints 1-5, from 26 Nov)

### Sprint 1: journey foundation (due 1 Dec)

| Item | Status | Notes |
| --- | --- | --- |
| A. Daily-close test on a fixed clock | Done | `seedDemo` takes `closeCheckAt`; tests pass 10:00 Kigali |
| A. `packages/shared` tsconfig in `npm run typecheck` | Done | |
| A. CI workflow (`.github/workflows/ci.yml`) | Done, not yet run on GitHub | Install, prisma generate, migrate, typecheck, all tests, Postgres 16 service. No lint step yet (no linter in the repo) |
| A. Journey code: generate, validate, normalize | Done | Check character catches every single wrong character and every swap of two characters |
| A. Journey expiry (14 days after last activity) | Done | `journeyExpiry`, `isJourneyExpired`, `isJourneyOpen` |
| A. Referral state machine | Done | SENT -> ARRIVED, EXPIRED or CANCELLED; anything else throws |
| A. Ready Check rules | Done | `readyCheckStatus`, `readyCheckChange` (receiving facility: MISSING -> CONFIRMED only) |
| A. Placing a referred patient (`referralPriority` NONE or PRIORITY) | Done | Built on `queue.ts` |
| A. SMS templates JOURNEY_STARTED and REFERRED | Done | Tested at 160 characters, rw and en, with real-style facility names. Not sent by the API yet |
| B. Prisma migration (Visit -> Journey, Referral, ReadyCheckItem, Hospital.type, drop notes) | Done | `20261127090000_journeys`: rows kept, codes from `umr_journey_code()` (tested against the TypeScript rule) |
| B. Seed: Centre de Sante Demo + District Hospital Demo, 12 health centre journeys incl. 3 referred today | Done | Old demo name removed from seed, tests, e2e, docs, login screen and load test. Phone still on Ticket (moves to Journey in C) |
| B. Journey created for every walk-in, closed when its last ticket ends | Done | Expiry and last activity are set at creation; kept up to date from checkpoint C |
| C. API: journeys, Ready Check, referrals, incoming, lookup, arrive, public journey | Not started | |
| C. Socket events `referral:new`, `referral:arrived`, `journey:update` | Not started | |
| C. Minimal SYSTEM_ADMIN (facilities only, every request logged) | Not started | |
| C. Supertest tests for the full cross-facility journey | Not started | |

### Checkpoint C: next

Plan agreed on 27 Nov 2026 (Sprint 1 plan plus the team's changes). Nothing below is built yet.
All routes are under `/api`, validated with Zod, role-checked (COUNTER has the same rights as
CLINICIAN) and audited where marked. Rules come from `@umurongo/shared`; no rule logic is copied.

#### C1. Phone moves from Ticket to Journey (new migration `journey_phone`)
- Add `Journey.phone` and `Journey.phoneRemovedAt`. Copy the most recent non-empty ticket phone of each
  journey (and the latest `phoneRemovedAt`), then drop `Ticket.phone` and `Ticket.phoneRemovedAt`.
  Row counts before and after are compared, as in checkpoint B, and the dev database is backed up first.
- Retention rule (hard rule 8): phone numbers are deleted 30 days (`Hospital.retentionDays`) after the
  journey closes (`finishedAt`) or expires (`expiresAt`), never counted from the ticket join time.
  The job also keeps blanking `SmsMessage.to` and `InboundSms.from` on the same rule.
- SMS outbox (`sms/outbox.ts`): `sendTemplate` reads the phone and language from the journey, so every
  ticket of the journey, at any facility, sends to the same number. Feedback replies are matched on
  `Journey.phone`.
- Reception views and search (`toReceptionEntry`, `GET /api/search`) read the phone from the journey.
  Clinician, counter, TV, patient page and code lookup responses never include it.
- Existing tests that read `ticket.phone` from the database are pointed at `journey.phone`; the
  retention test is rewritten for the new rule (it gets stricter, not weaker).

#### C2. Journey service and closing rule (`services/journeys.ts`)
- Every change on a journey (ticket created, called, finished, referral sent or arrived, Ready Check)
  updates `lastActivityAt` and `expiresAt` (`journeyExpiry` with the start facility's `codeValidityDays`).
- Expiry is checked where it matters (referral, lookup, arrive) with `isJourneyOpen`; an expired journey
  is marked EXPIRED and its SENT referrals become EXPIRED. The scheduled expiry job is Sprint 4.
- Closing rule: when the last active ticket of a journey ends and the journey has no SENT referral,
  the journey becomes CLOSED (`finishedAt` set) and feedback is asked once. With a SENT referral it
  stays REFERRED until the patient arrives, or the referral is cancelled or expires.

#### C3. Routes
| Route | Who | What |
| --- | --- | --- |
| `POST /api/journeys` | RECEPTIONIST | Starts a journey at the staff member's facility: journey, first ticket, optional first Ready Check, JOURNEY_STARTED SMS. Returns `{ code, token, ticket }`. `POST /api/walk-ins` calls the same function. |
| `PUT /api/journeys/:id/ready-check` | RECEPTIONIST | At the start facility any change is allowed. At a facility the journey was referred to, only an existing item from MISSING to CONFIRMED (`readyCheckChange`), audited; anything else is 409. Re-sending the same result is a no-op. Elsewhere 404. |
| `POST /api/tickets/:id/referrals` | CLINICIAN, COUNTER (own current ticket) | Body `{ toHospitalId?, toDepartmentId, reasonCategory }`. Same facility: the existing next-step ticket. Other facility: `reasonCategory` required, the ticket becomes REFERRED, a Referral is SENT, the journey becomes REFERRED, the REFERRED SMS goes out, `referral:new` is emitted. Refused (409) if the journey is not open or the target department is closed. Audited. `POST /api/me/refer` keeps working. |
| `GET /api/referrals/incoming?date=today` | RECEPTIONIST | "Expected referrals today" for the staff member's facility: SENT and ARRIVED referrals with display name, code, from facility, department, reason and Ready Check status. No phone. |
| `GET /api/journeys/lookup?code=` | RECEPTIONIST | Code normalized first; a bad check character is 400 "check the code". Found only if the journey started at this facility or has a referral to it, otherwise 404. No phone at all, not even masked. Rate-limited (20 per minute per staff member, 60 per IP). Every lookup audited, found or not. |
| `POST /api/journeys/:id/arrive` | RECEPTIONIST | Needs a SENT referral to this facility (else 404 / 409). Referral becomes ARRIVED (`referralTransition`), the ticket is placed with `placeReferredPatient` (channel REFERRAL, `referralId` set, `referralPriority` setting), no new Ready Check. Emits `referral:arrived` to the sending facility and `journey:update`. Audited. |
| `GET /api/public/journeys/:token` | public | The patient page data across facilities: everything the ticket view has today, plus code, facilities, timeline, Referred card and Ready Check status. Never a phone number or full name. |
| `GET /api/public/tickets/:token` | public | 308 redirect to `/api/public/journeys/<journey token>`, so old printed links keep working. |
| `GET/POST/PUT /api/system/facilities` | SYSTEM_ADMIN | List, create and edit facilities (name, type, district, address). Every request audited. |

- SYSTEM_ADMIN has no queue access: the "any staff" guard in `routes/staff.ts` becomes the four
  facility roles, and SYSTEM_ADMIN gets 403 on every queue, ticket, admin and dev route (tested).
- A SYSTEM_ADMIN account is seeded (`system@umurongo.demo`, attached to the health centre only
  because every staff row needs a facility). Passwords stay as `demo1234`, noted in README only.

#### C4. SMS
- The API sends JOURNEY_STARTED (code, ticket, people ahead, link) instead of JOINED, and REFERRED on a
  referral to another facility. JOINED is removed from `messages.ts`, both translation files and the
  admin preview (the preview test goes from 18 to 16 entries). NEXT_STEP stays for steps inside a facility.

#### C5. Socket events
- `referral:new` to the receiving facility's room, `referral:arrived` to the sending facility's room.
- `journey:update` to the room `journey:<token>`. `canJoin` accepts `journey:<22-character token>`
  for anyone (the token is the secret, like today's ticket rooms). Events never carry names or phones.

#### C6. Minimal frontend fixes only
- Only what is needed to compile and keep the current screens working: the patient page follows the
  308 (or calls the journey route), types updated, the Refer dialog unchanged. New screens are Sprint 2.

#### C7. Supertest tests (new file `test/journeys.test.ts`)
- Full cross-facility journey: start at the health centre, Ready Check, consult, refer to the hospital,
  "Expected referrals today", lookup by code, arrive, hospital ticket, call next, finish, refer to
  pharmacy, finish, journey CLOSED.
- A facility the journey never visited gets 404 for lookup, arrive and Ready Check.
- Lookup rate limit gives 429; every lookup (found or not) is in the audit log.
- No phone number in clinician, counter, lookup, incoming, TV or public responses (`PHONE_LIKE`).
- Referral on an expired journey fails; arrive without a SENT referral fails.
- Ready Check at the receiving facility: MISSING -> CONFIRMED works and is audited; CONFIRMED -> MISSING,
  a new item, and any change elsewhere get 409 / 404.
- Old ticket link gives 308 to the journey route.
- `referralPriority` PRIORITY places the arrival behind waiting PRIORITY tickets.
- Socket events arrive in the right rooms (`hospital:<id>` and `journey:<token>`), and nowhere else.
- SYSTEM_ADMIN: facilities routes work and are audited; queue routes are refused.
- Phone retention: deleted 30 days after the journey closes, kept while it is open.
- JOURNEY_STARTED and REFERRED are sent; JOINED is never sent.

**Done when:** all workspaces pass `npm test` and typecheck, the build passes, this file is updated, and
there is a list of things to check by hand in the browser.

### Sprint 2: staff screens (due 6 Dec)
Start journey and Ready Check panel, "Expected referrals today", code entry and scan, cross-facility Refer dialog. Not started.

### Sprint 3: patient page, TV and e2e:demo (due 10 Dec)
Journey timeline across facilities, Referred card, `e2e:demo` Playwright run of the demo script. Not started.

### Sprint 4: SMS wiring, referral analytics, seed:demo (due 11 Dec)
Not started. Early deploy to free tiers (Render/Railway + Vercel) with invented data.

### Sprint 5: hardening and rehearsal (due 13 Dec)
Not started.

## Demo-ready checklist (demo script from CLAUDE.md)

| Step | Status |
| --- | --- |
| Health centre reception starts a journey and ticks the Ready Check | Not started |
| Nurse refers to the hospital | Not started |
| Hospital reception sees it in "Expected referrals today" and enters the code | Not started |
| Patient joins the hospital queue | Not started |
| Doctor calls next; patient phone, TV and SMS update | Works for one facility |
| Refer to pharmacy | Works for one facility |
| Journey closed | Not started |
| Analytics shows time per stage and between facilities | Per stage only |
