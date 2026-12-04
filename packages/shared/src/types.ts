import type { PauseState } from './pause';
import type { ArrivalPathway, CheckInChannel, InsuranceType, ReturnPlacement, RoomSuggestion } from './visit';

// Shared enums and API shapes used by both the API and the web app.
// Enums mirror Umurongo_backend/prisma/schema.prisma. Keep them in sync.
//
// Privacy rules encoded in these shapes (pilot 1):
// - No medical data, no National ID, no photos.
// - Patients are known only by a display name (first name or initials).
// - Phone numbers appear only in ReceptionEntry. Clinicians, counters, the TV and the
//   patient page never receive them.

export const STAFF_ROLES = ['RECEPTIONIST', 'CLINICIAN', 'COUNTER', 'HOSPITAL_ADMIN', 'SYSTEM_ADMIN'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

/** Roles a hospital admin may give. SYSTEM_ADMIN (the Umurongo team) is never assigned from a facility. */
export const FACILITY_STAFF_ROLES = ['RECEPTIONIST', 'CLINICIAN', 'COUNTER', 'HOSPITAL_ADMIN'] as const;
export type FacilityStaffRole = (typeof FACILITY_STAFF_ROLES)[number];

/** Roles that serve a queue from the "My queue" screen. */
export const SERVING_ROLES: StaffRole[] = ['CLINICIAN', 'COUNTER'];

export const STAFF_STATUSES = ['AVAILABLE', 'IN_CONSULTATION', 'IN_SURGERY', 'ON_BREAK', 'AWAY', 'OFF_DUTY'] as const;
export type StaffStatus = (typeof STAFF_STATUSES)[number];

export const DEPARTMENT_KINDS = ['RECEPTION', 'TRIAGE', 'CONSULTATION', 'LAB', 'CASHIER', 'PHARMACY', 'IMAGING', 'OTHER'] as const;
export type DepartmentKind = (typeof DEPARTMENT_KINDS)[number];

export const PRIORITIES = ['NORMAL', 'PRIORITY', 'EMERGENCY'] as const;
export type Priority = (typeof PRIORITIES)[number];

/** Why a ticket has PRIORITY. NONE for normal and emergency tickets. */
export const PRIORITY_REASONS = ['NONE', 'PREGNANT', 'ELDERLY', 'DISABILITY', 'CHILD_UNDER_5'] as const;
export type PriorityReason = (typeof PRIORITY_REASONS)[number];

/** How a ticket was created: at reception, as a next step inside the facility, or on arrival after a referral. */
export const CHANNELS = ['WALK_IN', 'NEXT_STEP', 'REFERRAL'] as const;
export type Channel = (typeof CHANNELS)[number];

export const TICKET_STATUSES = [
  'WAITING',
  'CHECKED_IN',
  'CALLED',
  'IN_CONSULTATION',
  'DONE',
  'REFERRED',
  'NO_SHOW',
  'CANCELLED',
  'CLOSED',
  // Lab results loop: the sample is taken and the patient waits for results (not in any line),
  // then the results are ready and the patient returns to the room they came from. Status only.
  'RESULTS_PROCESSING',
  'RESULTS_READY',
  // Left for a short time (staff confirmed): skipped by "Call next", the visit stays open.
  'PAUSED',
  // Missed too many calls: out of the line, the visit stays open, reception can re-enter it.
  'MISSED',
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

/** Tickets in these states still hold a place in a queue or a room. */
export const ACTIVE_TICKET_STATUSES: TicketStatus[] = ['WAITING', 'CHECKED_IN', 'CALLED', 'IN_CONSULTATION'];

/** Tickets in these states keep the visit open (a lab result still on its way counts). */
export const OPEN_TICKET_STATUSES: TicketStatus[] = [...ACTIVE_TICKET_STATUSES, 'RESULTS_PROCESSING', 'PAUSED', 'MISSED'];

export const LANGUAGES = ['RW', 'EN'] as const;
export type Language = (typeof LANGUAGES)[number];

// ─── Journeys across facilities ─────────────────────────────────────────────

export const FACILITY_TYPES = ['HEALTH_CENTRE', 'DISTRICT_HOSPITAL', 'REFERRAL_HOSPITAL'] as const;
export type FacilityType = (typeof FACILITY_TYPES)[number];

export const JOURNEY_STATUSES = ['ACTIVE', 'REFERRED', 'CLOSED', 'EXPIRED'] as const;
export type JourneyStatus = (typeof JOURNEY_STATUSES)[number];

/** Why a patient is referred to another facility. A fixed list: referrals never carry free text. */
export const REFERRAL_REASONS = ['SPECIALIST_CONSULTATION', 'LAB_TEST', 'IMAGING', 'MATERNITY', 'OTHER'] as const;
export type ReferralReason = (typeof REFERRAL_REASONS)[number];

export const REFERRAL_STATUSES = ['SENT', 'ARRIVED', 'EXPIRED', 'CANCELLED'] as const;
export type ReferralStatus = (typeof REFERRAL_STATUSES)[number];

/** Ready Check items are tick boxes only: no ID numbers, no card photos. */
export const READY_CHECK_ITEMS = ['ID_SHOWN', 'INSURANCE_CARD_SHOWN', 'REFERRAL_LETTER'] as const;
export type ReadyCheckItemKind = (typeof READY_CHECK_ITEMS)[number];

export const READY_CHECK_RESULTS = ['CONFIRMED', 'MISSING'] as const;
export type ReadyCheckResult = (typeof READY_CHECK_RESULTS)[number];

/** Facility setting: how a referred patient joins the receiving queue. */
export const REFERRAL_PRIORITIES = ['NONE', 'PRIORITY'] as const;
export type ReferralPriority = (typeof REFERRAL_PRIORITIES)[number];

export const SMS_STATUSES =['SIMULATED', 'QUEUED', 'SENT', 'DELIVERED', 'FAILED'] as const;
export type SmsStatus = (typeof SMS_STATUSES)[number];

export interface HealthResponse {
  ok: boolean;
  db: boolean;
  time: string;
}

// ─── Hospital and departments ───────────────────────────────────────────────

export interface QueueSettings {
  defaultConsultMinutes: number;
  getReadyAhead: number;
  graceMinutes: number;
}

export interface HospitalSettings extends QueueSettings {
  id: string;
  name: string;
  district: string;
  smsSenderId: string;
  feedbackSmsEnabled: boolean;
}

/** GET /admin/poster: the printable A4 check-in poster of one facility. */
export interface PosterView {
  name: string;
  /** The number patients type on USSD, e.g. "201". */
  shortCode: string;
  checkInUrl: string;
  ussdCode: string;
}

export interface DepartmentSummary {
  id: string;
  code: string;
  kind: DepartmentKind;
  nameEn: string;
  nameRw: string;
  prefix: string;
  avgMinutes: number;
  isOpen: boolean;
  opensAt: string;
  closesAt: string;
  locationEn: string;
  locationRw: string;
  waitingCount: number;
  servingCount: number;
  availableStaff: number;
  /** Estimated wait for someone registering now; null = no one available to serve. */
  estimateMinutes: number | null;
  nowServing: string | null;
}

/** Full department record for the admin screen. */
export interface DepartmentAdmin {
  id: string;
  code: string;
  kind: DepartmentKind;
  nameEn: string;
  nameRw: string;
  prefix: string;
  avgMinutes: number | null;
  isOpen: boolean;
  opensAt: string;
  closesAt: string;
  locationEn: string;
  locationRw: string;
  requirementsEn: string;
  requirementsRw: string;
  showOnTv: boolean;
  sortOrder: number;
  /** Consultation: where a patient returning with lab results joins the room's line. */
  returnPlacement: ReturnPlacement;
  pauseAllowed: boolean;
  maxPauseMinutes: number;
  /** A called patient not started within this time missed the call. */
  responseMinutes: number;
  maxMisses: number;
}

export interface RoomView {
  id: string;
  name: string;
  departmentId: string | null;
  departmentCode: string | null;
  active: boolean;
  staffNames: string[];
}

// ─── Staff ──────────────────────────────────────────────────────────────────

export interface StaffPublic {
  id: string;
  fullName: string;
  title: string;
  role: StaffRole;
  status: StaffStatus;
  backAt: string | null;
  departmentId: string | null;
  departmentCode: string | null;
  departmentNameEn: string | null;
  roomName: string | null;
  /** Ticket the staff member is serving right now, if any. */
  currentTicketNumber: string | null;
}

export interface StaffMe extends StaffPublic {
  email: string;
  hospital: { id: string; name: string };
}

export interface StaffAdminView extends StaffPublic {
  email: string;
  active: boolean;
  roomId: string | null;
  /** True until the person has set a password from their invite link. */
  invitePending: boolean;
  lastLoginAt: string | null;
}

export interface LoginResponse {
  token: string;
  staff: StaffMe;
}

// ─── Queue (staff views) ────────────────────────────────────────────────────

/** A ticket as clinicians and counters see it. Never contains a phone number. */
export interface QueueEntry {
  id: string;
  /** Internal department number, e.g. "OPD-024". Staff screens only. */
  number: string;
  /** The visit number patients see (TV, phone, SMS), e.g. 21. Null on older tickets. */
  visitNumber: number | null;
  /** What to show a patient: the visit number, or the department number on older tickets. */
  displayNumber: string;
  status: TicketStatus;
  priority: Priority;
  priorityReason: PriorityReason;
  channel: Channel;
  displayName: string;
  language: Language;
  departmentId: string;
  departmentCode: string;
  sortKey: number;
  joinedAt: string;
  calledAt: string | null;
  startedAt: string | null;
  staffId: string | null;
  staffName: string | null;
  roomName: string | null;
  /** The ticket this one was referred from, e.g. "OPD-024". */
  fromNumber: string | null;
  /** Consultation room chosen at triage (or for a patient returning with results). */
  assignedRoomId: string | null;
  assignedRoomName: string | null;
  /** True when the patient comes back to the same room with lab results. */
  returning: boolean;
  pauseState: PauseState;
  pausedAt: string | null;
  missCount: number;
}

/** Reception only: adds the phone number (from the journey), the patient link token and the journey code. */
export interface ReceptionEntry extends QueueEntry {
  phone: string | null;
  publicToken: string;
  journeyCode: string;
}

export interface DepartmentQueue {
  department: DepartmentSummary;
  waiting: QueueEntry[] | ReceptionEntry[];
  serving: QueueEntry[] | ReceptionEntry[];
  staff: StaffPublic[];
  /** Minutes after a call before no-show is allowed (hospital setting). */
  graceMinutes: number;
}

export interface RegisterResult {
  ticket: ReceptionEntry;
  peopleAhead: number;
  estimateMinutes: number | null;
  /** The patient page for the whole journey (journey token). */
  patientUrl: string;
}

/** POST /api/journeys: the new journey's code and patient-page token, and its first ticket. */
export interface StartJourneyResult extends RegisterResult {
  code: string;
  token: string;
  readyCheck: ReadyCheckView;
}

/** POST /api/check-ins/desk: reception checks a patient in (pathway, insurance type, Ready Check) and issues the visit ticket. */
export interface DeskCheckInResult extends StartJourneyResult {
  visitNumber: number;
  arrivalPathway: ArrivalPathway;
  insurance: InsuranceType;
}

/** Triage: the room suggestion with its reason, and every room of the department with its load. */
export interface RoomChoiceView {
  department: { id: string; code: string; nameEn: string };
  /** Consultation departments triage can send to. */
  departments: { id: string; code: string; nameEn: string; isOpen: boolean }[];
  suggestion: RoomSuggestion | null;
  rooms: {
    roomId: string;
    name: string;
    doctorName: string | null;
    doctorStatus: StaffStatus | null;
    waiting: number;
    servedToday: number;
    assignable: boolean;
    reason: string;
  }[];
}

export interface MyQueueView {
  me: StaffPublic;
  /** Decides the desk: triage assigns rooms, the lab marks results, consultation rooms see returning patients. */
  departmentKind: DepartmentKind | null;
  /** Lab only: patients whose sample is taken and whose results are being processed (status only). */
  processing: QueueEntry[];
  current: QueueEntry | null;
  queue: QueueEntry[];
  todayCount: number;
  graceMinutes: number;
  /** Departments this counter can send a patient to next. */
  nextStepTargets: { id: string; code: string; nameEn: string; kind: DepartmentKind; isOpen: boolean }[];
  /** Other rooms of this consultation department (send the patient to another room). */
  otherRooms: { id: string; name: string; doctorName: string | null; doctorStatus: StaffStatus | null }[];
  /** Other facilities this person can refer to (with their open departments). */
  referralTargets: { id: string; name: string; type: FacilityType; departments: { id: string; code: string; nameEn: string; isOpen: boolean }[] }[];
}

// ─── Patient ticket page (public, by token) ─────────────────────────────────

export type JourneyStepKey = 'RECEPTION' | 'CONSULTATION' | 'NEXT_STEPS' | 'DONE';
export type JourneyStepState = 'done' | 'current' | 'upcoming';

export interface JourneyStep {
  key: JourneyStepKey;
  state: JourneyStepState;
  /** Tickets that belong to this step, e.g. LAB-004, PHA-012. */
  tickets: { number: string; nameEn: string; nameRw: string; status: TicketStatus }[];
}

export interface PublicTicketView {
  token: string;
  number: string;
  status: TicketStatus;
  displayName: string;
  language: Language;
  hospital: { id: string; name: string };
  department: {
    id: string;
    code: string;
    kind: DepartmentKind;
    nameEn: string;
    nameRw: string;
    locationEn: string;
    locationRw: string;
    requirementsEn: string[];
    requirementsRw: string[];
  };
  peopleAhead: number;
  estimateMinutes: number | null;
  /** 0 when the ticket was issued, 1 when it is the patient's turn. */
  progress: number;
  staff: { available: number; onDuty: number };
  /** The consultation room assigned at triage, or the room of the staff member serving. */
  room: string | null;
  /** True when the patient goes back to the same room with lab results. */
  returning?: boolean;
  /** The same room in Kinyarwanda, e.g. "Icyumba 8". */
  roomRw: string | null;
  staffName: string | null;
  calledAt: string | null;
  /** The line this patient is in, in call order: visit numbers only. */
  line: { number: string; me: boolean }[];
  /** Visit numbers being served in this line now. */
  nowServing: string[];
  pause: { state: PauseState; canPause: boolean; maxMinutes: number };
  /** Calls the patient did not answer. */
  missCount: number;
  nextTicket: { token: string; number: string; nameEn: string; nameRw: string; locationEn: string; locationRw: string } | null;
  journey: JourneyStep[];
  smsEnabled: boolean;
  visitFinishedAt: string | null;
  serverTime: string;
}

// ─── Journeys across facilities ─────────────────────────────────────────────

export interface ReadyCheckView {
  status: 'COMPLETE' | 'INCOMPLETE';
  missing: ReadyCheckItemKind[];
  items: { item: ReadyCheckItemKind; result: ReadyCheckResult; checkedAt: string; atStartFacility: boolean }[];
}

/** PUT /api/journeys/:id/ready-check: what happened to each item sent. */
export interface ReadyCheckUpdateResult {
  changes: { item: ReadyCheckItemKind; result: ReadyCheckResult; outcome: 'UPDATED' | 'UNCHANGED' }[];
  readyCheck: ReadyCheckView;
}

export interface FacilityRef {
  id: string;
  name: string;
  type: FacilityType;
}

export interface ReferralView {
  id: string;
  status: ReferralStatus;
  reasonCategory: ReferralReason;
  from: FacilityRef;
  to: FacilityRef;
  toDepartment: { id: string; code: string; nameEn: string; nameRw: string; locationEn: string; locationRw: string };
  sentAt: string;
  arrivedAt: string | null;
}

/** One ticket of a journey, at any facility. Ticket number and place only, no clinical data. */
export interface JourneyTimelineEntry {
  hospitalId: string;
  hospitalName: string;
  number: string;
  /** The visit number at that facility (what the patient saw), or the number on older tickets. */
  displayNumber: string;
  roomName: string | null;
  departmentCode: string;
  kind: DepartmentKind;
  nameEn: string;
  nameRw: string;
  channel: Channel;
  status: TicketStatus;
  joinedAt: string;
  finishedAt: string | null;
}

/** GET /api/journeys/lookup: what reception sees after typing or scanning a code. Never a phone number. */
export interface JourneyLookupView {
  id: string;
  code: string;
  displayName: string;
  language: Language;
  status: JourneyStatus;
  startedAt: string;
  expiresAt: string;
  startFacility: FacilityRef;
  /** True when the journey started at the facility of the staff member asking. */
  atStartFacility: boolean;
  /** Administrative route only (never clinical priority). */
  arrivalPathway: ArrivalPathway;
  insurance: InsuranceType;
  /** The latest referral to the facility asking, if any. */
  referral: ReferralView | null;
  /** True when reception can press "Arrived": a SENT referral to this facility and the journey is open. */
  canArrive: boolean;
  readyCheck: ReadyCheckView;
  timeline: JourneyTimelineEntry[];
}

/** One row of "Expected referrals today". */
export interface IncomingReferral {
  referral: ReferralView;
  journeyId: string;
  code: string;
  displayName: string;
  journeyStatus: JourneyStatus;
  readyCheck: ReadyCheckView;
  /** The ticket created at this facility when the patient arrived. */
  arrivalTicketNumber: string | null;
}

/** POST /api/journeys/:id/arrive. */
export interface ArriveResult {
  referral: ReferralView;
  /** The same patient page as before (journey token): printed again on the hospital ticket. */
  patientUrl: string;
  ticket: ReceptionEntry;
  peopleAhead: number;
  estimateMinutes: number | null;
}

/**
 * The patient page (public, by journey token): the ticket view of the journey's current ticket,
 * plus the journey across facilities. Never a phone number or a full name.
 */
export interface PublicJourneyView extends PublicTicketView {
  journeyToken: string;
  code: string;
  journeyStatus: JourneyStatus;
  /** Facilities in the order the journey visited them. */
  facilities: FacilityRef[];
  timeline: JourneyTimelineEntry[];
  /** The latest referral to another facility (the "Referred" card), if any. */
  referral: ReferralView | null;
  readyCheck: ReadyCheckView;
  expiresAt: string;
}

// ─── Waiting-room TV ────────────────────────────────────────────────────────

export interface CallView {
  ticketNumber: string;
  room: string;
  roomRw: string;
  staffName: string;
  at: string;
}

export interface TvView {
  hospital: { id: string; name: string };
  calls: CallView[];
  departments: {
    code: string;
    kind: DepartmentKind;
    nameEn: string;
    nameRw: string;
    nowServing: string | null;
    next: string[];
    waitingCount: number;
    /** On the main waiting-room TV. A department display (?dept=) shows its department either way. */
    showOnTv: boolean;
    /** Everyone called or being served there now, latest call first. */
    serving: { number: string; room: string; roomRw: string; calledAt: string }[];
  }[];
  staff: { id: string; fullName: string; status: StaffStatus; roomName: string | null; departmentCode: string | null }[];
  serverTime: string;
}

// ─── Audit, SMS, analytics ──────────────────────────────────────────────────

export interface AuditEntry {
  id: string;
  at: string;
  action: string;
  actorName: string | null;
  ticketNumber: string | null;
  reason: string | null;
  detail: string | null;
}

export interface SmsView {
  id: string;
  at: string;
  /** Masked for everyone except the dev panel in simulate mode, e.g. "+250 78* *** 456". */
  to: string;
  template: string;
  language: Language;
  body: string;
  status: SmsStatus;
  attempts: number;
  error: string | null;
  ticketNumber: string | null;
}

export interface StageStat {
  stage: 'WAIT' | 'SERVICE';
  departmentCode: string;
  departmentNameEn: string;
  medianMinutes: number | null;
  p90Minutes: number | null;
  count: number;
}

export interface AnalyticsView {
  from: string;
  to: string;
  totals: { tickets: number; visits: number; completedVisits: number; noShows: number; noShowRate: number | null };
  medianVisitMinutes: number | null;
  stages: StageStat[];
  perHour: { hour: number; count: number }[];
  feedback: { asked: number; yes: number; no: number; score: number | null };
  trend: { date: string; tickets: number; medianWaitMinutes: number | null; noShowRate: number | null }[];
}

export interface JobRunView {
  id: string;
  job: string;
  startedAt: string;
  finishedAt: string | null;
  ok: boolean | null;
  summary: string | null;
}

// ─── Self check-in (QR poster, USSD) ────────────────────────────────────────

export type CheckInStatus = 'MISSING_ITEMS' | 'HELP_REQUESTED' | 'COMPLETED' | 'EXPIRED';

/** GET /public/check-in/:code: the facility behind a poster. */
export interface CheckInFacilityView {
  name: string;
  shortCode: string;
  open: boolean;
}

/** The visit a self check-in started (or a referred patient's visit that continues here). */
export interface CheckInVisit {
  /** Patient page token. */
  token: string;
  number: string;
  ahead: number;
  nameEn: string;
  nameRw: string;
}

/** The patient's own check-in, by its secret token. */
export interface CheckInView {
  token: string;
  status: CheckInStatus;
  arrivalPathway: ArrivalPathway;
  insurance: InsuranceType;
  missing: ReadyCheckItemKind[];
  expiresAt: string;
  visit: CheckInVisit | null;
}

export interface SelfCheckInRow {
  id: string;
  channel: CheckInChannel;
  displayName: string;
  status: CheckInStatus;
  /** Documents the patient said they do not have. Empty: everything is there. */
  missing: ReadyCheckItemKind[];
  /** Documents reception has to look at. */
  items: ReadyCheckItemKind[];
  createdAt: string;
  overrideReason: string | null;
}

export type ReceptionDeskEntry = ReceptionEntry & { checkIn: SelfCheckInRow | null };

/** GET /reception/desk: everything reception has to act on now. */
export interface ReceptionDeskView {
  /** The reception line, if this facility has one. */
  department: { id: string; nameEn: string } | null;
  /** True when this person has a desk in the reception line and can call. */
  canCall: boolean;
  /** Where reception sends the patient next (triage, or the first consultation). */
  nextDepartment: { id: string; nameEn: string } | null;
  current: ReceptionDeskEntry | null;
  waiting: ReceptionDeskEntry[];
  /** Self check-ins that cannot join yet: a document is missing or the patient asked for help. */
  blocked: SelfCheckInRow[];
  /** `late`: away longer than the department allows. They keep their right to come back. */
  pauses: (ReceptionEntry & { late: boolean })[];
  missed: ReceptionEntry[];
}

// ─── Alerts and notifications ───────────────────────────────────────────────

export const NOTIFICATION_KINDS = [
  'PATIENT_WAITING',
  'ROOM_ASSIGNED',
  'PATIENT_SENT',
  'RESULTS_READY',
  'REFERRAL_SENT',
  'REFERRAL_ARRIVED',
  'CHECK_IN',
  'HELP_REQUESTED',
  'PAUSE_REQUESTED',
  'RESUME_REQUESTED',
  'CALL_MISSED',
  'STAFF_MESSAGE',
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface NotificationView {
  id: string;
  kind: NotificationKind;
  /** Visit numbers and places only, never a name or a phone number of a patient. */
  text: string;
  from: string | null;
  at: string;
  read: boolean;
}

export interface NotificationsView {
  unread: number;
  items: NotificationView[];
}
