# CLAUDE.md - Umurongo

Read this file fully before any work. It is the project context for every Claude Code session.
Plan source: "Umurongo: Development, Testing and Operations Plan" (26 Nov 2026) and Master Documentation v2.0.

## What Umurongo is
A patient-flow and journey layer for Rwanda's public health facilities.
Tagline: "Know your place. Know your next step." / "Menya umwanya wawe. Menya aho ukurikira." (needs native check)

A patient's journey starts at a **centre de sante (health centre)**: they get a **journey code** and a queue ticket,
reception does the **Ready Check** once (ID shown, Mutuelle or RAMA/RSSB card shown, referral letter), and they follow
the queue (live place in line, doctor status, SMS, TV). If the nurse or doctor refers them, the referral is attached to
the journey. At the **district hospital**, reception types or scans the same code: no new registration, no new Ready
Check. The patient joins the right queue and the journey continues (consultation, lab, cashier, pharmacy, done).

Umurongo works BESIDE the Ministry of Health's e-Ubuzima. e-Ubuzima keeps the medical record; Umurongo carries the journey.

## Hard rules (never break)
1. NO medical data: no diagnoses, vitals, prescriptions, test results, free-text clinical notes.
2. NO National ID numbers, NO insurance numbers, NO card photos. The Ready Check is tick boxes only (shown / missing); insurance is a TYPE only (MUTUELLE, RAMA, MMI, PRIVATE, NONE).
3. Referral reason is a fixed category list (e.g. SPECIALIST_CONSULTATION, LAB_TEST, IMAGING, MATERNITY, OTHER), never free text.
4. The journey code is NOT a lifelong ID. One journey, expires 14 days after last activity (configurable).
5. A facility sees a journey only if the journey started there or was referred there. Otherwise "not found".
6. Patients never log in. Patient page uses an unguessable token. Display name = first name or initials.
7. Clinicians never see phone numbers. Patient page and TV never show phone numbers or full names.
8. Phone numbers are deleted 30 days after the journey closes.
9. Demo and test data must be invented. No real patient data until pilot hosting in Rwanda (Law No. 058/2021).
10. Never run `git commit`, `git push` or any git write command. The team commits.
11. No em dashes in code, UI copy or docs. Use hyphens or rephrase.
12. All Kinyarwanda strings live in the translation files and are marked "needs native check".
13. No new frameworks, libraries or paid services without asking.

## Stack (do not change without asking)
- npm workspaces monorepo
- `packages/shared`: queue rules (`queue.ts`), journey rules (`journey.ts`), SMS templates (`messages.ts`), types. Source of truth for all rules. API and UI import from `@umurongo/shared`; never duplicate rule logic.
- `Umurongo_backend` (API, workspace `@umurongo/api`; do not rename the folder): Node 20 + Express + TypeScript + Zod + Prisma + PostgreSQL 16 + Socket.IO; JWT auth (8 h), bcrypt, role check on every staff route, rate-limited login and code lookup, audit log. All routes live under the `/api` prefix.
- `Umurongo_frontend` (web, workspace `@umurongo/web`; do not rename the folder): React 18 + TypeScript + Vite + React Router + Tailwind + TanStack Query + lucide-react, PWA. Three surfaces in one build: staff dashboard, patient page `/t/:token`, TV `/tv/:facilityId`.
- Tests: Vitest (+ Testing Library) for units/components, Supertest for API, Playwright for end-to-end.
- CI: GitHub Actions runs lint, typecheck and all tests on every push.
- SMS: `SmsProvider` interface. `SMS_MODE=simulate` (default, shows messages in a dev panel) or `live` (Africa's Talking or a generic HTTP aggregator). Every message must fit 160 characters (tested).
- Hosting for demo: free tiers (Render/Railway + Vercel) with invented data only.

## Data model (target)
- `Hospital` (facility) has `type`: HEALTH_CENTRE | DISTRICT_HOSPITAL | REFERRAL_HOSPITAL. Keep the table name and every `hospitalId`; do not rename.
  `shortCode` (poster number for QR check-in and USSD, e.g. 101, 201) and a daily `visitCounter`.
- `Journey` (the old `Visit` model, migrated with its rows kept): id, `code` (unique), `token` (unguessable, for patient page), displayName, phone?, language (rw|en), status (ACTIVE | REFERRED | CLOSED | EXPIRED), startHospitalId, createdAt, lastActivityAt, expiresAt, feedbackScore?
- `Ticket`: existing fields + `journeyId` (no free-text `note` column). Old `/t/:ticketToken` links redirect to the journey page. One journey has many tickets across facilities and departments. Stage timestamps stay on Ticket.
  V3: `visitNumber` (one per visit at a facility, e.g. 21, on every ticket of that visit there; patients see only this
  number on TV, phone, SMS and USSD; the internal department number like OPD-024 stays on staff screens), `roomId`
  (consultation room chosen at triage), `returning` (back to the same room with lab results). Statuses add
  RESULTS_PROCESSING and RESULTS_READY (status words only, never result content).
- `Journey` V3: `arrivalPathway` (DIRECT | REFERRED), `insurance` (type only), `checkInChannel` (DESK | QR | USSD).
  Pathway and insurance drive the administrative route only, NEVER clinical priority.
- `Department.kind` adds RECEPTION and TRIAGE. `Department.returnPlacement` (AFTER_CURRENT default | END). `Room.number`.
- `Referral` (referrals to another facility; within a facility a next-step ticket is created): id, journeyId, fromHospitalId, toHospitalId, toDepartmentId, reasonCategory (enum), status (SENT | ARRIVED | EXPIRED | CANCELLED), sentAt, arrivedAt?, sentByStaffId.
- `ReadyCheckItem`: id, journeyId, item (enum: ID_SHOWN, INSURANCE_CARD_SHOWN, REFERRAL_LETTER), result (CONFIRMED | MISSING), hospitalId, staffId, checkedAt.
- `AuditLog`: every code lookup, referral, reorder, status change, data export.

## Journey code
- Format `UMR-XXX-XXX`: 6 characters from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ` (no 0, O, 1, I): 5 random + 1 check character (the last one), e.g. `UMR-4K7-92S`.
- `generateJourneyCode()`, `isValidJourneyCode()` (catches one wrong or swapped character), `normalizeJourneyCode()` (accepts lowercase, spaces, missing dashes) in `packages/shared/journey.ts`.
- Printed ticket shows the code in large text and a QR. QR on the staff side opens the code lookup; the patient link uses `token`.

## Roles
| Role | Can do |
| --- | --- |
| RECEPTIONIST | Start journey, Ready Check, register walk-ins, queue board, reorder with reason, change staff status, no-show, look up code (own facility + referrals to it), see "Expected referrals today" |
| CLINICIAN (doctor, nurse) and COUNTER (lab, pharmacy, cashier; separate role, same permissions as CLINICIAN) | Own status, call next, start, finish, refer within facility, refer to another facility, no-show. Triage nurse: assign a consultation room (assignRoom suggestion; another room needs a reason). Doctor: send to another room (reason). Lab: sample taken (results processing), results ready (back to the same room). Sees visit and ticket number, display name, journey timeline. Never phone numbers |
| HOSPITAL_ADMIN | Departments, rooms, staff accounts, hours, requirements text, SMS templates, queue settings, analytics, CSV export |
| SYSTEM_ADMIN (team) | Minimal for the demo: facilities only, no queue access; every request logged |

## Real-time events (Socket.IO, rooms per facility)
`queue:update`, `call:new`, `staff:status`, `referral:new` (to receiving facility), `referral:arrived` (to sending facility), `journey:update` (to the patient page room for that token). Clients reconnect automatically and show "Live" / "Reconnecting...".

## Design system (Master v2, source of truth)
Navy #25476E (headings, top bars), Navy dark #25406D (sidebar), Queue green #4DB282 (ticket numbers, Available, progress),
Green text #23784F, Mint #E4F5EC, Sky #E8F1FA, Orange #E8792B (ONE main action per screen), Ink #1D2630, Muted #5F6B78,
Line #DCE5EE, Background #F4F8FC.
Status chips (dot + text, never colour alone): Busy/In consultation #B9770E on #FDF1DC; In surgery/Away #C9423E on #FBE9E8;
Off duty #7D8894 on #EEF1F4; Available = green. Referred chip: Navy on Sky.
Fonts: Nunito 800-900 headings and ticket/journey codes; Nunito Sans body (15-16px min). Radius 12-16px, light borders,
no heavy shadows, 44px touch targets, in-app dialogs only (no alert/confirm). Tokens live in the Tailwind theme; no hex in components.
Language: patient pages Kinyarwanda by default with EN switch; staff screens English; TV bilingual.
Sizes: phone 390x844, staff 1440x900 (usable at 1280), TV 1920x1080.

## In scope since V3 (2 Dec 2026)
- Visit flow: check-in -> readiness check -> reception -> triage -> consultation room assigned by doctor load
  (`assignRoom` in `packages/shared/visit.ts`: only Available / In consultation doctors; score = waiting + 1 if in
  consultation; ties: fewest served today, then lowest room number; override needs a reason; every assignment audited)
  -> consultation -> lab -> results processing -> results ready -> back to the SAME room -> pharmacy -> visit complete.
  "Service complete" (one ticket) is not "visit complete" (closes by itself with nothing pending, or staff close it
  with a reason; waiting tickets are then cancelled).
- Self check-in by facility QR: only from a poster INSIDE the facility (`/c/:facilityCode`), no account, no login,
  ends at the token link `/t/:token`. Readiness is tick boxes only. A check-in not completed in 30 minutes expires.
  This is NOT remote join. Reception check-in stays the default and always works.
- USSD: in scope as "Simulated" until RURA approves a short code. `UssdProvider` (like `SmsProvider`) with an
  Africa's Talking adapter shape, `POST /api/ussd`, stateless menu parser in `packages/shared`, `/dev/ussd` keypad
  simulator, all through the real API and database and labelled "Simulated".
- Pause / resume and missed-call requeue (configurable per department). Clinical priority is never changed by pause.
- Department displays `/tv/:facilityId?dept=REC|TRI|CONS|LAB|PHA`.
- Referral card "Clinical summary: in e-Ubuzima (Simulated)": Umurongo still stores no clinical content.

## Out of scope (do not build unless the team asks)
Medical history or records, e-Ubuzima/RSSB integration (only the "Simulated" pointer card), AI assistant, patient
accounts/OTP, remote join from home, cashier payment recording, ID or card photo upload, the logo (design task in Figma).
SYSTEM_ADMIN facility screens are postponed to after Demo Day.

## Working rules
- Before each task: short plan (files to add/change, tests to write), then wait for "go".
- Tests must not depend on the wall clock: seed and time-based tests use a fixed clock.
- Write tests with the code. Keep every existing test passing. Run `npm test` (and typecheck) before saying a task is done.
- Small, focused changes. Say clearly what you could not verify.
- When a decision is open (see below), use the default, make it a setting if cheap, and tell me.
- Keep `DEVELOPMENT_PHASES.md` updated: which workflows are done, tested, demo-ready.
- After each sprint, list what to check by hand in the browser.

## Open decisions (defaults until the team decides)
- Referred patient at hospital: joins by arrival time with a "Referred" chip (setting `referralPriority`: NONE | PRIORITY, default NONE).
- Hospital does not need to accept a referral before the patient travels.
- Code validity: 14 days after last activity (setting).
- Ready Check is done once, at the facility where the journey starts. The receiving facility may only change an item from MISSING to CONFIRMED (audited); anything else is refused (409).
- Code lookup responses never include a phone number, not even masked.
- Returning with lab results: AFTER_CURRENT (right after the patient being seen, ahead of new patients of the same
  priority; an emergency is never overtaken). Setting per consultation department.
- A room doctor calls in this order: clinical priority, then patients triaged to their room, then the general line.
- Visit number: daily per facility, shown to patients; internal department numbers stay on staff screens.

## Demo target (16 Dec 2026, code freeze Monday 7 Dec; 8 to 14 Dec testing in hospitals)
Seeded facilities "Centre de Sante Demo" and "District Hospital Demo". Script: health centre reception starts a journey and
ticks the Ready Check -> nurse refers to the hospital -> hospital reception sees it in "Expected referrals today" and enters
the code -> patient joins the hospital queue -> doctor calls next -> patient phone, TV and SMS update -> refer to pharmacy ->
journey closed -> analytics shows time per stage and between facilities.
