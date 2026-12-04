# Development phases

What is built, what is tested and what is ready for the demo (16 Dec 2026). Code freeze is Monday 7 Dec;
8 to 14 Dec is testing in hospitals.
Updated at each checkpoint. Source of truth for rules: `CLAUDE.md`.

Status words:
- **Done**: built and covered by automated tests.
- **Demo-ready**: done, and checked by hand in the browser against the demo script.
- **In progress** / **Not started**.

Last update: 2 Dec 2026, V3 stop point after (a) checkpoint C and (b) core visit flow.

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
| Printed ticket with QR | Done | Shows the visit number (e.g. 21) and the journey code (V3) |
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
| C. API: journeys, Ready Check, referrals, incoming, lookup, arrive, public journey | Done | `test/journeys.test.ts` (13 tests) |
| C. Phone on Journey, retention 30 days after the journey closes or expires | Done | Migration `20261127150000_journey_phone`; `test/jobs.test.ts` |
| C. SMS JOURNEY_STARTED and REFERRED sent; JOINED removed | Done | Admin preview: 10 templates x 2 languages |
| C. Socket events `referral:new`, `referral:arrived`, `journey:update` | Done | `test/realtime.test.ts`: each reaches only its room, no names, codes or phones |
| C. Minimal SYSTEM_ADMIN (facilities only, every request logged) | Postponed | After Demo Day (team decision, 2 Dec) |
| C. Supertest tests for the full cross-facility journey | Done | Plus a no-phone sweep over clinician, counter, TV, incoming and lookup |
| C. Flaky first run of `realtime.test.ts` | Fixed | API tests wait up to 30 s for the database (`waitForDatabase` in `test/helpers.ts`) |

## Phase 3: V3 visit flow (from 2 Dec, freeze 7 Dec)

Order agreed with the team: (a) checkpoint C, (b) core visit flow, (c) QR self check-in + simulated USSD,
(d) pause / resume + missed call, (e) department displays, all notifications, referral screens, (f) Figma designs,
(g) seed:demo, Playwright e2e of the full flow, DEPLOY.md. If time runs short, cut from the end (f first), never a or b.

### (b) Core visit flow: done 2 Dec

| Workflow | Status | Proof |
| --- | --- | --- |
| Visit number: one per visit at a facility (daily counter), on every ticket of the visit; patients see only it (TV, phone, SMS) | Done | `test/visit-flow.test.ts`, `visit.test.ts` |
| Reception desk check-in: arrival pathway, insurance TYPE, Ready Check tick boxes, first stop (triage by default), issue and print the visit ticket with the journey code | Done | `visit-flow.test.ts`, `Reception.test.tsx`, e2e `visit-flow.spec.ts` |
| "Expected referrals today" (live) and journey code entry with the journey card (origin, referral time, reason, departments visited with rooms and times, Ready Check, "Clinical summary: in e-Ubuzima (Simulated)", Arrived, Close visit) | Done | `journeys.test.ts`, e2e |
| Triage department with `assignRoom` suggestion and reason; another room needs a reason; off-duty / away / in-surgery rooms refused; every assignment audited; SMS ROOM_ASSIGNED | Done | `visit.test.ts`, `visit-flow.test.ts`, `MyQueue.test.tsx`, e2e |
| Doctor room view: call (own room first after clinical priority), start, finish, next step (LAB, PHA, other), another room (reason), refer to another facility | Done | `visit-flow.test.ts`, e2e |
| Lab: sample taken -> RESULTS_PROCESSING (visit stays open) -> RESULTS_READY -> RETURNING ticket in the SAME room, right after the patient being seen (setting per department); fallback assignRoom if that doctor is not available | Done | `visit.test.ts`, `visit-flow.test.ts`, `MyQueue.test.tsx`, e2e |
| Pharmacy, service complete vs visit complete (closes by itself; staff close with a reason, waiting tickets cancelled, refused while being served or results pending) | Done | `visit-flow.test.ts`, e2e |
| Seed: facility codes 101 / 201, triage, Rooms 4 / 6 / 8 with doctors (Room 3 off duty, Room 5 in surgery), 32 patients today at different stages incl. results processing and 3 referrals; next hospital visit is 21 | Done | Pause / missed-call patients come with (d) |

### Next
- (c) Self check-in by facility QR (`/c/:facilityCode`) and simulated USSD (`/api/ussd`, `/dev/ussd`).
- (d) Pause / resume, missed-call requeue (per department settings).

## Demo-ready checklist (demo script from CLAUDE.md)

| Step | Status |
| --- | --- |
| Health centre reception starts a journey and ticks the Ready Check | Done (desk check-in), check by hand |
| Nurse refers to the hospital | Done (Refer to another facility dialog), check by hand |
| Hospital reception sees it in "Expected referrals today" and enters the code | Done, check by hand |
| Patient joins the hospital queue | Done |
| Doctor calls next; patient phone, TV and SMS update | Works for one facility |
| Refer to pharmacy | Works for one facility |
| Journey closed | Done |
| Analytics shows time per stage and between facilities | Per stage only |
