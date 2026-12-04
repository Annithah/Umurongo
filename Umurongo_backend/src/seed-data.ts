import bcrypt from 'bcrypt';
import type {
  DepartmentKind,
  Language,
  Prisma,
  PrismaClient,
  ReadyCheckItemKind,
  ReadyCheckResult,
  StaffRole,
  StaffStatus,
  TicketStatus,
} from '@prisma/client';
import { addDays, formatTicketNumber, generateJourneyCode, isDueForDailyClose, journeyExpiry, kigaliDate, kigaliMidnight } from '@umurongo/shared';
import { kigaliTimeToday, kigaliToday } from './time';
import { randomToken } from './tokens';

// Demo data for two invented facilities: "Centre de Sante Demo" (a health centre) and
// "District Hospital Demo". Every name, phone number and journey is invented (hard rule 9).
// Used by `npm run db:seed`, the API tests and POST /api/dev/reset.

/** The district hospital. Most single-facility tests run here. */
export const HOSPITAL_ID = 'dh-demo';
/** The health centre where cross-facility journeys start. */
export const HEALTH_CENTRE_ID = 'cs-demo';
export const DEMO_FACILITY_IDS = [HEALTH_CENTRE_ID, HOSPITAL_ID] as const;
export const DEMO_PASSWORD = 'demo1234';

type SeedDept = {
  code: string;
  kind: DepartmentKind;
  nameEn: string;
  nameRw: string;
  prefix?: string;
  avgMinutes: number | null;
  isOpen?: boolean;
  opensAt?: string;
  closesAt?: string;
  locationEn: string;
  locationRw: string;
  requirementsEn: string[];
  requirementsRw: string[];
  showOnTv?: boolean;
};

// Kinyarwanda here is demo data entered "by the facility", not UI copy. NEEDS NATIVE CHECK.
const DEPARTMENTS: SeedDept[] = [
  {
    // Triage: a nurse sees every checked-in patient first and assigns a consultation room (assignRoom).
    code: 'TRI', kind: 'TRIAGE', nameEn: 'Triage', nameRw: "Isuzuma ry'ibanze", avgMinutes: 5,
    locationEn: 'Ground floor, next to reception', locationRw: "Hasi, iruhande rw'aho bakirira",
    requirementsEn: ['Your ticket'],
    requirementsRw: ['Itike yawe'],
  },
  {
    code: 'OPD', kind: 'CONSULTATION', nameEn: 'General consultation', nameRw: 'Isuzumwa rusange', avgMinutes: 12,
    locationEn: 'Ground floor, Wing A', locationRw: 'Hasi, inyubako A',
    requirementsEn: ['Mutuelle de Sante or insurance card', 'Your ID card (indangamuntu)', 'Transfer letter from your health centre', 'Your health booklet (carnet) if you have one', 'The medicines you take now'],
    requirementsRw: ["Ikarita ya Mituweli cyangwa y'ubwishingizi", 'Indangamuntu yawe', "Urupapuro rwo koherezwa ruvuye ku kigo nderabuzima", "Agatabo k'ubuzima niba ugafite", 'Imiti ufata ubu'],
  },
  {
    code: 'PED', kind: 'CONSULTATION', nameEn: 'Paediatrics', nameRw: "Ubuvuzi bw'abana", avgMinutes: 15,
    locationEn: 'First floor, Wing B', locationRw: 'Igorofa rya mbere, inyubako B',
    requirementsEn: ["The child's health booklet and vaccination card", "Parent's Mutuelle or insurance card", 'Transfer letter from the health centre'],
    requirementsRw: ["Agatabo k'ubuzima n'ikarita y'inkingo by'umwana", "Ikarita ya Mituweli y'umubyeyi", 'Urupapuro rwo koherezwa'],
  },
  {
    code: 'MAT', kind: 'CONSULTATION', nameEn: 'Maternity', nameRw: "Serivisi y'ababyeyi", avgMinutes: 20, closesAt: '24:00', opensAt: '00:00',
    locationEn: 'Maternity block', locationRw: "Inyubako y'ababyeyi",
    requirementsEn: ['Your antenatal care card', 'Mutuelle or insurance card', 'Transfer letter if you have one'],
    requirementsRw: ["Ikarita yo kwipimisha inda", "Ikarita ya Mituweli cyangwa y'ubwishingizi", 'Urupapuro rwo koherezwa niba urufite'],
  },
  {
    code: 'LAB', kind: 'LAB', nameEn: 'Laboratory', nameRw: 'Laboratwari', avgMinutes: 6,
    locationEn: 'Ground floor, left of reception', locationRw: "Hasi, ibumoso bw'aho bakirira",
    requirementsEn: ['The lab request form from your doctor', 'Your ticket'],
    requirementsRw: ["Urupapuro rw'ibizamini muganga yaguhaye", 'Itike yawe'],
  },
  {
    code: 'CSH', kind: 'CASHIER', nameEn: 'Cashier', nameRw: 'Kwishyura', avgMinutes: 3,
    locationEn: 'Cashier windows 1 and 2, main hall', locationRw: "Amadirisha 1 na 2, mu cyumba kinini",
    requirementsEn: ['Your insurance card', 'Cash or Mobile Money for your share'],
    requirementsRw: ["Ikarita y'ubwishingizi", "Amafaranga y'uruhare rwawe, mu ntoki cyangwa kuri telefoni"],
  },
  {
    code: 'PHA', kind: 'PHARMACY', nameEn: 'Pharmacy', nameRw: 'Farumasi', avgMinutes: 4,
    locationEn: 'Main entrance, right side', locationRw: 'Ku bwinjiriro bukuru, iburyo',
    requirementsEn: ['The prescription from your doctor', 'Your receipt from the cashier'],
    requirementsRw: ['Urupapuro rw\'imiti muganga yanditse', "Inyemezabwishyu y'aho wishyuriye"],
  },
  {
    code: 'IMG', kind: 'IMAGING', nameEn: 'Imaging (X-ray, ultrasound)', nameRw: "Amafoto y'imbere mu mubiri", avgMinutes: 10, showOnTv: false,
    locationEn: 'Ground floor, Wing C', locationRw: 'Hasi, inyubako C',
    requirementsEn: ['The imaging request from your doctor', 'Earlier X-ray films if you have them'],
    requirementsRw: ["Urupapuro muganga yaguhaye", 'Amafoto ya mbere niba uyafite'],
  },
  {
    code: 'DEN', kind: 'CONSULTATION', nameEn: 'Dental', nameRw: "Ubuvuzi bw'amenyo", avgMinutes: 15, isOpen: false, showOnTv: false,
    locationEn: 'First floor, Wing A', locationRw: 'Igorofa rya mbere, inyubako A',
    requirementsEn: ['Mutuelle or insurance card', 'Transfer letter'],
    requirementsRw: ['Ikarita ya Mituweli', 'Urupapuro rwo koherezwa'],
  },
  {
    // Reception: self check-ins (QR, USSD) wait here; reception looks at the documents, then triage.
    code: 'REC', kind: 'RECEPTION', nameEn: 'Reception', nameRw: 'Aho bakirira abarwayi', avgMinutes: 2, showOnTv: false,
    locationEn: 'Main entrance', locationRw: 'Ku bwinjiriro bukuru',
    requirementsEn: ['Your ID card (indangamuntu)', 'Your insurance card, if you have one'],
    requirementsRw: ['Indangamuntu yawe', "Ikarita y'ubwishingizi, niba uyifite"],
  },
];

// The health centre has one consultation queue. Prefix HC keeps its ticket numbers apart from the hospital's.
const HC_DEPARTMENTS: SeedDept[] = [
  {
    code: 'OPD', kind: 'CONSULTATION', nameEn: 'General consultation', nameRw: 'Isuzumwa rusange', prefix: 'HC', avgMinutes: 10,
    locationEn: 'Main building, waiting area', locationRw: "Inyubako nkuru, aho bategererereza",
    requirementsEn: ['Mutuelle de Sante or insurance card', 'Your ID card (indangamuntu)', 'Your health booklet (carnet) if you have one'],
    requirementsRw: ["Ikarita ya Mituweli cyangwa y'ubwishingizi", 'Indangamuntu yawe', "Agatabo k'ubuzima niba ugafite"],
  },
  {
    // Reception: self check-ins (QR, USSD) wait here; reception looks at the documents, then triage.
    code: 'REC', kind: 'RECEPTION', nameEn: 'Reception', nameRw: 'Aho bakirira abarwayi', avgMinutes: 2, showOnTv: false,
    locationEn: 'Main entrance', locationRw: 'Ku bwinjiriro bukuru',
    requirementsEn: ['Your ID card (indangamuntu)', 'Your insurance card, if you have one'],
    requirementsRw: ['Indangamuntu yawe', "Ikarita y'ubwishingizi, niba uyifite"],
  },
];

// Consultation rooms 4, 6 and 8 have doctors who can take patients; Room 3 (off duty) and Room 5
// (in surgery) show that assignRoom never sends a patient to them.
const ROOMS: { name: string; nameRw?: string; dept: string | null; number?: number }[] = [
  { name: 'Reception desk 1', nameRw: 'Ameza ya 1 yo kwakira', dept: 'REC' },
  { name: 'Triage room', nameRw: "Icyumba cy'isuzuma", dept: 'TRI' },
  { name: 'Room 3', dept: 'OPD', number: 3 },
  { name: 'Room 4', dept: 'OPD', number: 4 },
  { name: 'Room 5', dept: 'OPD', number: 5 },
  { name: 'Room 6', dept: 'OPD', number: 6 },
  { name: 'Room 8', dept: 'OPD', number: 8 },
  { name: 'Room 7', dept: 'PED', number: 7 },
  { name: 'Room 9', dept: 'MAT', number: 9 },
  { name: 'Lab counter 1', nameRw: 'Laboratwari 1', dept: 'LAB' },
  { name: 'Cashier window 1', nameRw: 'Idirishya rya 1', dept: 'CSH' },
  { name: 'Pharmacy window 2', nameRw: 'Farumasi, idirishya 2', dept: 'PHA' },
  { name: 'Imaging room', nameRw: "Icyumba cy'amafoto", dept: 'IMG' },
];

const HC_ROOMS: typeof ROOMS = [
  { name: 'Reception desk 1', nameRw: 'Ameza ya 1 yo kwakira', dept: 'REC' },
  { name: 'Consultation room 1', nameRw: 'Icyumba 1', dept: 'OPD' },
  { name: 'Consultation room 2', nameRw: 'Icyumba 2', dept: 'OPD' },
];

type SeedStaff = { key: string; fullName: string; email: string; role: StaffRole; dept: string | null; room: string | null; title: string; status: StaffStatus; backAt?: Date };

/** District Hospital Demo staff. */
export const STAFF: SeedStaff[] = [
  { key: 'admin', fullName: 'Dr. Jeanne Mukamazimpaka', email: 'admin@dh.demo', role: 'HOSPITAL_ADMIN', dept: null, room: null, title: 'Medical director', status: 'AVAILABLE' },
  { key: 'mutoni', fullName: 'Josiane Mutoni', email: 'reception@dh.demo', role: 'RECEPTIONIST', dept: 'REC', room: 'Reception desk 1', title: 'Receptionist', status: 'AVAILABLE' },
  { key: 'triage', fullName: 'Immaculee Uwimana', email: 'triage@dh.demo', role: 'CLINICIAN', dept: 'TRI', room: 'Triage room', title: 'Triage nurse', status: 'AVAILABLE' },
  { key: 'uwase', fullName: 'Dr. Claudine Uwase', email: 'claudine@dh.demo', role: 'CLINICIAN', dept: 'OPD', room: 'Room 4', title: 'General practitioner', status: 'IN_CONSULTATION' },
  { key: 'habimana', fullName: 'Dr. Eric Habimana', email: 'eric@dh.demo', role: 'CLINICIAN', dept: 'OPD', room: 'Room 6', title: 'General practitioner', status: 'IN_CONSULTATION' },
  { key: 'nshimiyimana', fullName: 'Dr. Didier Nshimiyimana', email: 'didier@dh.demo', role: 'CLINICIAN', dept: 'OPD', room: 'Room 8', title: 'General practitioner', status: 'AVAILABLE' },
  { key: 'mukamana', fullName: 'Dr. Grace Mukamana', email: 'grace@dh.demo', role: 'CLINICIAN', dept: 'OPD', room: 'Room 5', title: 'Surgeon', status: 'IN_SURGERY' },
  { key: 'niyonzima', fullName: 'Dr. Jean Bosco Niyonzima', email: 'jeanbosco@dh.demo', role: 'CLINICIAN', dept: 'OPD', room: 'Room 3', title: 'General practitioner', status: 'OFF_DUTY' },
  { key: 'ingabire', fullName: 'Dr. Alice Ingabire', email: 'alice@dh.demo', role: 'CLINICIAN', dept: 'PED', room: 'Room 7', title: 'Paediatrician', status: 'AVAILABLE' },
  { key: 'mugisha', fullName: 'Dr. Patrick Mugisha', email: 'patrick@dh.demo', role: 'CLINICIAN', dept: 'MAT', room: 'Room 9', title: 'Obstetrician', status: 'AVAILABLE' },
  { key: 'uwera', fullName: 'Diane Uwera', email: 'diane@dh.demo', role: 'COUNTER', dept: 'LAB', room: 'Lab counter 1', title: 'Lab technician', status: 'AVAILABLE' },
  { key: 'habineza', fullName: 'Aimable Habineza', email: 'cashier@dh.demo', role: 'COUNTER', dept: 'CSH', room: 'Cashier window 1', title: 'Cashier', status: 'AVAILABLE' },
  { key: 'nkurunziza', fullName: 'Samuel Nkurunziza', email: 'samuel@dh.demo', role: 'COUNTER', dept: 'PHA', room: 'Pharmacy window 2', title: 'Pharmacist', status: 'AVAILABLE' },
];

/** Centre de Sante Demo staff. Nurses are CLINICIAN. */
export const HC_STAFF: SeedStaff[] = [
  { key: 'csAdmin', fullName: 'Beatrice Uwamahoro', email: 'admin@cs.demo', role: 'HOSPITAL_ADMIN', dept: null, room: null, title: 'Head of health centre', status: 'AVAILABLE' },
  { key: 'csReception', fullName: 'Clarisse Nyirahabimana', email: 'reception@cs.demo', role: 'RECEPTIONIST', dept: 'REC', room: 'Reception desk 1', title: 'Receptionist', status: 'AVAILABLE' },
  { key: 'csNurse', fullName: 'Jean Paul Hakizimana', email: 'nurse@cs.demo', role: 'CLINICIAN', dept: 'OPD', room: 'Consultation room 1', title: 'Nurse', status: 'IN_CONSULTATION' },
  { key: 'csNurse2', fullName: 'Odette Mukeshimana', email: 'odette@cs.demo', role: 'CLINICIAN', dept: 'OPD', room: 'Consultation room 2', title: 'Nurse', status: 'AVAILABLE' },
];

const FIRST_NAMES = ['Aline', 'Jean', 'Marie', 'Eric', 'Claudine', 'Patrick', 'Diane', 'Samuel', 'Grace', 'Olivier', 'Divine', 'Kevin', 'Esther', 'Moses', 'Ange', 'Fabrice', 'Joy', 'Yves', 'Solange', 'Emmanuel', 'J. B.', 'A. M.', 'C. N.', 'P. K.'];

/** Small deterministic PRNG so the seeded history is the same on every run. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Journey codes from a fixed seed: the same codes on every run, so demo scripts can name them. */
function codeMaker() {
  const rand = mulberry32(20261127);
  const bytes = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(rand() * 256));
  const used = new Set<string>();
  return () => {
    let code: string;
    do code = generateJourneyCode(bytes);
    while (used.has(code));
    used.add(code);
    return code;
  };
}

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
type Fac = 'dh' | 'cs';

/**
 * opts.closeCheckAt: the moment used to decide whether today's daily close has already happened.
 * Defaults to now. Tests pass a fixed morning time so they behave the same at any hour.
 */
export async function seedDemo(prisma: PrismaClient, opts: { historyDays?: number; closeCheckAt?: Date } = {}) {
  const historyDays = opts.historyDays ?? 29;
  const closeCheckAt = opts.closeCheckAt ?? new Date();
  const now = Date.now();
  const rand = mulberry32(20261118);
  const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
  const nextCode = codeMaker();

  // Wipe everything so the seed can be re-run any time.
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "AuditLog", "SmsMessage", "InboundSms", "CallLog", "ReadyCheckItem", "Referral", "Ticket", "Journey", "Staff", "Room", "Department", "Hospital", "JobRun" CASCADE',
  );

  const facilities = {
    // shortCode: the number on the facility poster (QR check-in and USSD).
    dh: await prisma.hospital.create({
      data: { id: HOSPITAL_ID, name: 'District Hospital Demo', type: 'DISTRICT_HOSPITAL', district: 'Demo District', address: 'Demo address, Kigali', smsSenderId: 'UMURONGO', shortCode: '201' },
    }),
    cs: await prisma.hospital.create({
      data: { id: HEALTH_CENTRE_ID, name: 'Centre de Sante Demo', type: 'HEALTH_CENTRE', district: 'Demo District', address: 'Demo address, Kigali', smsSenderId: 'UMURONGO', shortCode: '101' },
    }),
  };
  const hospital = facilities.dh;

  const today = kigaliToday();
  const depts: Record<Fac, Record<string, { id: string; prefix: string; kind: DepartmentKind }>> = { dh: {}, cs: {} };
  for (const [fac, list, idPrefix] of [['dh', DEPARTMENTS, 'dept'], ['cs', HC_DEPARTMENTS, 'cs-dept']] as const) {
    for (const [i, d] of list.entries()) {
      depts[fac][d.code] = await prisma.department.create({
        data: {
          id: `${idPrefix}-${d.code.toLowerCase()}`,
          hospitalId: facilities[fac].id,
          code: d.code,
          kind: d.kind,
          nameEn: d.nameEn,
          nameRw: d.nameRw,
          prefix: d.prefix ?? d.code,
          avgMinutes: d.avgMinutes,
          isOpen: d.isOpen ?? true,
          opensAt: d.opensAt ?? '07:00',
          closesAt: d.closesAt ?? '19:00',
          // Seeded after closing time (an evening demo): count today as already closed, so the
          // daily-close job does not empty the demo queue straight away.
          lastClosedOn: isDueForDailyClose(d.closesAt ?? '19:00', d.opensAt ?? '07:00', null, closeCheckAt) ? kigaliDate() : addDays(kigaliDate(), -1),
          locationEn: d.locationEn,
          locationRw: d.locationRw,
          requirementsEn: d.requirementsEn.join('\n'),
          requirementsRw: d.requirementsRw.join('\n'),
          showOnTv: d.showOnTv ?? true,
          sortOrder: i * 10,
          dailyCounter: 0,
          counterDate: today,
        },
      });
    }
  }
  const dept = depts.dh;

  const rooms: Record<Fac, Record<string, string>> = { dh: {}, cs: {} };
  for (const [fac, list] of [['dh', ROOMS], ['cs', HC_ROOMS]] as const) {
    for (const r of list) {
      rooms[fac][r.name] = (await prisma.room.create({ data: { hospitalId: facilities[fac].id, name: r.name, nameRw: r.nameRw ?? '', number: r.number ?? null, departmentId: r.dept ? depts[fac][r.dept].id : null } })).id;
    }
  }

  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const staff: Record<string, { id: string; fullName: string; room: string | null }> = {};
  for (const [fac, list] of [['dh', STAFF], ['cs', HC_STAFF]] as const) {
    for (const s of list) {
      const created = await prisma.staff.create({
        data: {
          id: `staff-${s.key}`,
          hospitalId: facilities[fac].id,
          departmentId: s.dept ? depts[fac][s.dept].id : null,
          roomId: s.room ? rooms[fac][s.room] : null,
          fullName: s.fullName,
          email: s.email,
          passwordHash,
          role: s.role,
          title: s.title,
          status: s.status,
          backAt: s.key === 'mukamana' ? kigaliTimeToday(14, 0) : null,
        },
      });
      staff[s.key] = { id: created.id, fullName: created.fullName, room: s.room };
    }
  }

  // ─── History: earlier days at the hospital, for analytics ────────────────
  const journeys: Prisma.JourneyCreateManyInput[] = [];
  const levels: Prisma.TicketCreateManyInput[][] = [[], [], [], []];
  const servers: Record<string, string[]> = {
    OPD: [staff.uwase.id, staff.habimana.id, staff.niyonzima.id],
    PED: [staff.ingabire.id],
    MAT: [staff.mugisha.id],
    LAB: [staff.uwera.id],
    CSH: [staff.habineza.id],
    PHA: [staff.nkurunziza.id],
  };
  for (let d = historyDays; d >= 1; d--) {
    const date = addDays(kigaliDate(), -d);
    const midnight = kigaliMidnight(date).getTime();
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    const busy = weekday === 1 ? 1.25 : weekday === 0 ? 0.55 : weekday === 6 ? 0.7 : 1;
    const counters: Record<string, number> = {};
    const next = (code: string) => (counters[code] = (counters[code] ?? 0) + 1);

    const arrivals: { code: string; at: number }[] = [];
    for (const [code, base] of [['OPD', 46], ['PED', 12], ['MAT', 7]] as const) {
      const n = Math.round(base * busy * (0.85 + rand() * 0.3));
      for (let i = 0; i < n; i++) {
        // Morning peak: most patients arrive 07:00 to 11:00.
        const hour = rand() < 0.65 ? 7 + rand() * 4 : 11 + rand() * 6;
        arrivals.push({ code, at: midnight + hour * 60 * MIN });
      }
    }
    arrivals.sort((a, b) => a.at - b.at);

    for (const a of arrivals) {
      const journeyId = `hv-${date}-${journeys.length}`;
      const hasPhone = rand() < 0.55;
      const h = (a.at - midnight) / 3_600_000;
      const peak = h < 11 ? 1.6 : 0.8;
      let t = a.at;
      const chain: { code: string; level: number }[] = [{ code: a.code, level: 0 }];
      if (rand() < 0.55) {
        chain.push({ code: 'LAB', level: 1 });
        chain.push({ code: 'CSH', level: 2 });
        chain.push({ code: 'PHA', level: 3 });
      } else if (rand() < 0.6) {
        chain.push({ code: 'PHA', level: 1 });
      }
      let parentId: string | null = null;
      let finishedAt = t;
      let ended = false;
      let first: { displayName: string; language: Language } | null = null;
      for (const [i, step] of chain.entries()) {
        const avg = { OPD: 12, PED: 15, MAT: 20, LAB: 6, CSH: 3, PHA: 4 }[step.code] ?? 10;
        const wait = (step.level === 0 ? 18 : 6) * peak * (0.4 + rand() * 1.4);
        const noShow = step.level === 0 && rand() < 0.04;
        const calledAt = t + wait * MIN;
        const service = avg * (0.6 + rand() * 0.9);
        const last = i === chain.length - 1 || noShow;
        const status: TicketStatus = noShow ? 'NO_SHOW' : last ? 'DONE' : 'REFERRED';
        const ticketId = `ht-${date}-${step.code}-${next(step.code)}`;
        const finish = noShow ? calledAt + 11 * MIN : calledAt + (1 + service) * MIN;
        const row: Prisma.TicketCreateManyInput = {
          id: ticketId,
          hospitalId: hospital.id,
          departmentId: dept[step.code].id,
          journeyId,
          publicToken: randomToken(),
          number: formatTicketNumber(dept[step.code].prefix, counters[step.code]),
          displayName: pick(FIRST_NAMES),
          language: rand() < 0.85 ? 'RW' : 'EN',
          priority: rand() < 0.1 ? 'PRIORITY' : 'NORMAL',
          channel: step.level === 0 ? 'WALK_IN' : 'NEXT_STEP',
          status,
          staffId: pick(servers[step.code]),
          parentTicketId: parentId,
          sortKey: t,
          joinedAt: new Date(t),
          checkedInAt: new Date(t),
          calledAt: new Date(calledAt),
          startedAt: noShow ? null : new Date(calledAt + MIN),
          finishedAt: new Date(finish),
        };
        levels[step.level].push(row);
        first ??= { displayName: row.displayName, language: row.language ?? 'RW' };
        parentId = ticketId;
        finishedAt = finish;
        t = finish + 2 * MIN;
        if (noShow) {
          ended = true;
          break;
        }
      }
      const asked = hasPhone && !ended;
      const answered = asked && rand() < 0.68;
      journeys.push({
        id: journeyId,
        code: nextCode(),
        token: randomToken(),
        displayName: first!.displayName,
        // The demo history has no phone numbers; the ones it had are shown as removed.
        phone: null,
        phoneRemovedAt: hasPhone ? new Date(finishedAt) : null,
        language: first!.language,
        status: 'CLOSED',
        startHospitalId: hospital.id,
        startedAt: new Date(a.at),
        finishedAt: new Date(finishedAt),
        lastActivityAt: new Date(finishedAt),
        expiresAt: journeyExpiry(new Date(finishedAt)),
        feedbackRequestedAt: asked ? new Date(finishedAt) : null,
        feedbackAnswer: answered ? (rand() < 0.83 ? 'YES' : 'NO') : null,
        feedbackAt: answered ? new Date(finishedAt + 20 * MIN) : null,
      });
    }
  }
  await prisma.journey.createMany({ data: journeys });
  for (const level of levels) if (level.length) await prisma.ticket.createMany({ data: level });

  // ─── Today ──────────────────────────────────────────────────────────────
  const counters: Record<string, number> = {};
  async function newJourney(fac: Fac, name: string, joinedAt: Date, phone: string | null) {
    return prisma.journey.create({
      data: {
        code: nextCode(),
        token: randomToken(),
        displayName: name,
        phone,
        language: 'RW',
        startHospitalId: facilities[fac].id,
        startedAt: joinedAt,
        lastActivityAt: joinedAt,
        expiresAt: journeyExpiry(joinedAt), // recomputed from the last activity at the end
      },
    });
  }
  async function ticket(opts: {
    fac?: Fac;
    dept: string;
    num: number;
    name: string;
    status: TicketStatus;
    minutesAgo: number;
    phone?: string;
    priority?: 'NORMAL' | 'PRIORITY' | 'EMERGENCY';
    priorityReason?: 'NONE' | 'PREGNANT' | 'ELDERLY' | 'DISABILITY' | 'CHILD_UNDER_5';
    staffKey?: string;
    journeyId?: string;
    parentTicketId?: string;
    aheadAtJoin?: number;
    /** Consultation room chosen at triage. */
    room?: string;
  }) {
    const fac = opts.fac ?? 'dh';
    const d = depts[fac][opts.dept];
    const joinedAt = new Date(now - opts.minutesAgo * MIN);
    const journeyId = opts.journeyId ?? (await newJourney(fac, opts.name, joinedAt, opts.phone ?? null)).id;
    const past = (m: number) => new Date(joinedAt.getTime() + m * MIN);
    const called = ['CALLED', 'IN_CONSULTATION', 'DONE', 'REFERRED', 'RESULTS_PROCESSING', 'RESULTS_READY'].includes(opts.status);
    const started = ['IN_CONSULTATION', 'DONE', 'REFERRED', 'RESULTS_PROCESSING', 'RESULTS_READY'].includes(opts.status);
    const finished = ['DONE', 'REFERRED', 'RESULTS_PROCESSING', 'RESULTS_READY'].includes(opts.status);
    const counterKey = `${fac}:${opts.dept}`;
    counters[counterKey] = Math.max(counters[counterKey] ?? 0, opts.num);
    return prisma.ticket.create({
      data: {
        hospitalId: facilities[fac].id,
        departmentId: d.id,
        journeyId,
        publicToken: randomToken(),
        number: formatTicketNumber(d.prefix, opts.num),
        displayName: opts.name,
        language: 'RW',
        priority: opts.priority ?? 'NORMAL',
        priorityReason: opts.priorityReason ?? 'NONE',
        channel: opts.parentTicketId ? 'NEXT_STEP' : 'WALK_IN',
        status: opts.status,
        staffId: opts.staffKey ? staff[opts.staffKey].id : null,
        roomId: opts.room ? rooms[fac][opts.room] : null,
        parentTicketId: opts.parentTicketId ?? null,
        sortKey: joinedAt.getTime(),
        aheadAtJoin: opts.aheadAtJoin ?? 0,
        joinedAt,
        checkedInAt: joinedAt,
        calledAt: called ? past(Math.min(opts.minutesAgo - 4, 40)) : null,
        startedAt: started ? past(Math.min(opts.minutesAgo - 3, 41)) : null,
        finishedAt: finished ? past(Math.min(opts.minutesAgo - 1, 55)) : null,
      },
    });
  }
  const closeJourney = (id: string, at: Date | null) => prisma.journey.update({ where: { id }, data: { finishedAt: at, status: 'CLOSED' } });

  // District Hospital Demo, a live morning.
  // OPD: 010-017 earlier this morning, 018-019 in consultation, 020-023 waiting (022 elderly priority).
  const early = ['Jean', 'Marie', 'Esther', 'C. N.', 'Patrick', 'Ange', 'Yves', 'Solange'];
  const doneOpd = [];
  for (let i = 0; i < 8; i++) {
    doneOpd.push(await ticket({ dept: 'OPD', num: 10 + i, name: early[i], status: i < 4 ? 'REFERRED' : 'DONE', minutesAgo: 240 - i * 18, staffKey: i % 2 ? 'habimana' : 'uwase' }));
  }
  for (const t of doneOpd.slice(4)) await closeJourney(t.journeyId, t.finishedAt);
  await ticket({ dept: 'OPD', num: 18, name: 'Fabrice', status: 'IN_CONSULTATION', minutesAgo: 70, staffKey: 'uwase', room: 'Room 4' });
  await ticket({ dept: 'OPD', num: 19, name: 'Divine', status: 'IN_CONSULTATION', minutesAgo: 62, staffKey: 'habimana', room: 'Room 6' });
  await ticket({ dept: 'OPD', num: 20, name: 'Olivier', status: 'CHECKED_IN', minutesAgo: 50, phone: '+250788100020', aheadAtJoin: 5 });
  const joy = await ticket({ dept: 'OPD', num: 21, name: 'Joy', status: 'CHECKED_IN', minutesAgo: 41, aheadAtJoin: 5 });
  await ticket({ dept: 'OPD', num: 22, name: 'G. K.', status: 'CHECKED_IN', minutesAgo: 33, priority: 'PRIORITY', priorityReason: 'ELDERLY', phone: '+250722100022', aheadAtJoin: 0 });
  await ticket({ dept: 'OPD', num: 23, name: 'Moses', status: 'CHECKED_IN', minutesAgo: 20, phone: '+250733100023', aheadAtJoin: 4 });

  // Paediatrics and maternity.
  for (const [i, name] of ['Keza', 'Ishimwe', 'Gisa'].entries()) {
    await ticket({ dept: 'PED', num: i + 1, name, status: 'CHECKED_IN', minutesAgo: 45 - i * 9, priority: 'PRIORITY', priorityReason: 'CHILD_UNDER_5', aheadAtJoin: i });
  }
  await ticket({ dept: 'MAT', num: 1, name: 'Esperance', status: 'CHECKED_IN', minutesAgo: 38 });
  await ticket({ dept: 'MAT', num: 2, name: 'Uwineza', status: 'CHECKED_IN', minutesAgo: 25, priority: 'PRIORITY', priorityReason: 'PREGNANT', aheadAtJoin: 0 });

  // LAB, CSH and PHA continue journeys referred from OPD earlier today.
  const [r1, r2, r3, r4] = doneOpd;
  const lab1 = await ticket({ dept: 'LAB', num: 1, name: early[0], status: 'REFERRED', minutesAgo: 200, staffKey: 'uwera', journeyId: r1.journeyId, parentTicketId: r1.id });
  // Marie: sample taken, results being processed. When the lab marks them ready she goes back to
  // Room 6 (Dr. Habimana saw her in OPD-011).
  await ticket({ dept: 'LAB', num: 2, name: early[1], status: 'RESULTS_PROCESSING', minutesAgo: 30, staffKey: 'uwera', journeyId: r2.journeyId, parentTicketId: r2.id, aheadAtJoin: 0 });
  await ticket({ dept: 'LAB', num: 3, name: early[2], status: 'CHECKED_IN', minutesAgo: 22, journeyId: r3.journeyId, parentTicketId: r3.id, aheadAtJoin: 1 });
  const csh1 = await ticket({ dept: 'CSH', num: 1, name: early[0], status: 'REFERRED', minutesAgo: 150, staffKey: 'habineza', journeyId: r1.journeyId, parentTicketId: lab1.id });
  await ticket({ dept: 'CSH', num: 2, name: early[3], status: 'CHECKED_IN', minutesAgo: 12, journeyId: r4.journeyId, parentTicketId: r4.id });
  await ticket({ dept: 'PHA', num: 1, name: early[0], status: 'CHECKED_IN', minutesAgo: 15, journeyId: r1.journeyId, parentTicketId: csh1.id });

  // Triage: Teta checked in a few minutes ago and waits for the triage nurse.
  await ticket({ dept: 'TRI', num: 1, name: 'Teta', status: 'CHECKED_IN', minutesAgo: 8, phone: '+250788100024' });

  // Centre de Sante Demo: 12 journeys at different stages, 3 of them referred to the hospital.
  const cs = HEALTH_CENTRE_ID;
  async function readyCheck(journeyId: string, minutesAgo: number, items: Partial<Record<ReadyCheckItemKind, ReadyCheckResult>>) {
    for (const [item, result] of Object.entries(items) as [ReadyCheckItemKind, ReadyCheckResult][]) {
      await prisma.readyCheckItem.create({
        data: { journeyId, item, result, hospitalId: cs, staffId: staff.csReception.id, checkedAt: new Date(now - minutesAgo * MIN) },
      });
    }
  }
  const complete = { ID_SHOWN: 'CONFIRMED', INSURANCE_CARD_SHOWN: 'CONFIRMED' } as const;
  async function referral(opts: {
    from: { id: string; journeyId: string };
    toDept: string;
    reason: 'SPECIALIST_CONSULTATION' | 'LAB_TEST' | 'IMAGING' | 'MATERNITY' | 'OTHER';
    status: 'SENT' | 'ARRIVED' | 'EXPIRED' | 'CANCELLED';
    sentMinutesAgo: number;
    arrivedMinutesAgo?: number;
  }) {
    return prisma.referral.create({
      data: {
        journeyId: opts.from.journeyId,
        fromHospitalId: cs,
        toHospitalId: HOSPITAL_ID,
        toDepartmentId: dept[opts.toDept].id,
        fromTicketId: opts.from.id,
        reasonCategory: opts.reason,
        status: opts.status,
        sentAt: new Date(now - opts.sentMinutesAgo * MIN),
        arrivedAt: opts.arrivedMinutesAgo === undefined ? null : new Date(now - opts.arrivedMinutesAgo * MIN),
        sentByStaffId: staff.csNurse.id,
      },
    });
  }
  /** A hospital ticket that already exists becomes the arrival of a referral from the health centre. */
  async function arrivedAtHospital(hospitalTicket: { id: string; journeyId: string; displayName: string }, hcMinutesAgo: number, num: number, sentMinutesAgo: number, arrivedMinutesAgo: number) {
    const journeyId = hospitalTicket.journeyId;
    await prisma.journey.update({ where: { id: journeyId }, data: { startHospitalId: cs, startedAt: new Date(now - hcMinutesAgo * MIN) } });
    const hc = await ticket({ fac: 'cs', dept: 'OPD', num, name: hospitalTicket.displayName, status: 'REFERRED', minutesAgo: hcMinutesAgo, staffKey: 'csNurse', journeyId });
    await readyCheck(journeyId, hcMinutesAgo, { ...complete, REFERRAL_LETTER: 'CONFIRMED' });
    const ref = await referral({ from: hc, toDept: 'OPD', reason: 'SPECIALIST_CONSULTATION', status: 'ARRIVED', sentMinutesAgo, arrivedMinutesAgo });
    await prisma.ticket.update({ where: { id: hospitalTicket.id }, data: { channel: 'REFERRAL', referralId: ref.id } });
  }

  // 1. Jean: referred this morning, arrived at the hospital, now waiting at the pharmacy (PHA-001).
  await arrivedAtHospital(r1, 330, 1, 318, 240);
  // 2-3. Seen and done at the health centre.
  for (const [num, name, minutesAgo] of [[2, 'Aimee', 300], [3, 'Thierry', 280]] as const) {
    const t = await ticket({ fac: 'cs', dept: 'OPD', num, name, status: 'DONE', minutesAgo, staffKey: 'csNurse2' });
    await readyCheck(t.journeyId, minutesAgo, complete);
    await closeJourney(t.journeyId, t.finishedAt);
  }
  // 4. Gloria: a lab referral that was cancelled; she finished at the health centre.
  {
    const t = await ticket({ fac: 'cs', dept: 'OPD', num: 4, name: 'Gloria', status: 'DONE', minutesAgo: 250, staffKey: 'csNurse' });
    await readyCheck(t.journeyId, 250, complete);
    await referral({ from: t, toDept: 'LAB', reason: 'LAB_TEST', status: 'CANCELLED', sentMinutesAgo: 238 });
    await closeJourney(t.journeyId, t.finishedAt);
  }
  // 5. Joy: referred, arrived, now waiting in hospital OPD (OPD-021).
  await arrivedAtHospital(joy, 200, 5, 190, 41);
  // 6. Clementine: referred, on her way. "Expected referrals today" at the hospital. Letter still missing.
  const clementine = await ticket({ fac: 'cs', dept: 'OPD', num: 6, name: 'Clementine', status: 'REFERRED', minutesAgo: 150, staffKey: 'csNurse' });
  await readyCheck(clementine.journeyId, 150, { ...complete, REFERRAL_LETTER: 'MISSING' });
  await referral({ from: clementine, toDept: 'OPD', reason: 'SPECIALIST_CONSULTATION', status: 'SENT', sentMinutesAgo: 120 });
  const sentJourney = await prisma.journey.update({ where: { id: clementine.journeyId }, data: { status: 'REFERRED' } });
  // 7-11. In consultation, called, and waiting (one without ID shown, one pregnant, one with a phone).
  const innocent = await ticket({ fac: 'cs', dept: 'OPD', num: 7, name: 'Innocent', status: 'IN_CONSULTATION', minutesAgo: 60, staffKey: 'csNurse' });
  await readyCheck(innocent.journeyId, 60, complete);
  const sandrine = await ticket({ fac: 'cs', dept: 'OPD', num: 8, name: 'Sandrine', status: 'CALLED', minutesAgo: 45, staffKey: 'csNurse2' });
  await readyCheck(sandrine.journeyId, 45, complete);
  const fiston = await ticket({ fac: 'cs', dept: 'OPD', num: 9, name: 'Fiston', status: 'CHECKED_IN', minutesAgo: 30, aheadAtJoin: 0 });
  await readyCheck(fiston.journeyId, 30, { ID_SHOWN: 'MISSING', INSURANCE_CARD_SHOWN: 'CONFIRMED' });
  const nadine = await ticket({ fac: 'cs', dept: 'OPD', num: 10, name: 'Nadine', status: 'CHECKED_IN', minutesAgo: 22, priority: 'PRIORITY', priorityReason: 'PREGNANT', aheadAtJoin: 0 });
  await readyCheck(nadine.journeyId, 22, complete);
  const alain = await ticket({ fac: 'cs', dept: 'OPD', num: 11, name: 'Alain', status: 'CHECKED_IN', minutesAgo: 10, phone: '+250788200011', aheadAtJoin: 2 });
  await readyCheck(alain.journeyId, 10, complete);
  // 12. Pascal: referred 20 days ago, never arrived. The referral and the journey have expired.
  {
    const t = await ticket({ fac: 'cs', dept: 'OPD', num: 1, name: 'Pascal', status: 'REFERRED', minutesAgo: 20 * 24 * 60, staffKey: 'csNurse' });
    await readyCheck(t.journeyId, 20 * 24 * 60, complete);
    await referral({ from: t, toDept: 'OPD', reason: 'SPECIALIST_CONSULTATION', status: 'EXPIRED', sentMinutesAgo: 20 * 24 * 60 - 10 });
    await prisma.journey.update({ where: { id: t.journeyId }, data: { status: 'EXPIRED' } });
  }
  // Pascal's ticket is from an earlier day: today's health centre counter stays at 11.
  counters['cs:OPD'] = 11;

  // Save today's counters so the next hospital OPD ticket is OPD-024 and the next health centre one HC-012.
  for (const [key, n] of Object.entries(counters)) {
    const [fac, code] = key.split(':') as [Fac, string];
    await prisma.department.update({ where: { id: depts[fac][code].id }, data: { dailyCounter: n } });
  }

  // Visit numbers: one per visit at each facility, in order of arrival there today. The hospital has
  // 20 visits today, so the next check-in there is visit 21; the health centre has 11 (next 12).
  const since = new Date(now - 20 * 60 * MIN);
  await prisma.$executeRaw`
    UPDATE "Ticket" t
    SET "visitNumber" = v.n
    FROM (
      SELECT "journeyId", "hospitalId", ROW_NUMBER() OVER (PARTITION BY "hospitalId" ORDER BY MIN("joinedAt")) AS n
      FROM "Ticket"
      WHERE "joinedAt" > ${since} AND "journeyId" NOT LIKE 'hv-%'
      GROUP BY "journeyId", "hospitalId"
    ) v
    WHERE t."journeyId" = v."journeyId" AND t."hospitalId" = v."hospitalId" AND t."joinedAt" > ${since}`;
  for (const fac of Object.values(facilities)) {
    const max = await prisma.ticket.aggregate({ where: { hospitalId: fac.id, joinedAt: { gt: since } }, _max: { visitNumber: true } });
    await prisma.hospital.update({ where: { id: fac.id }, data: { visitCounter: max._max.visitNumber ?? 0, visitCounterDate: today } });
  }
  // Insurance type only (never a number): most patients have Mutuelle de Sante, a few RAMA.
  await prisma.journey.updateMany({ where: { id: { not: { startsWith: 'hv-' } } }, data: { insurance: 'MUTUELLE' } });
  await prisma.journey.updateMany({ where: { displayName: { in: ['Fabrice', 'Esther', 'Nadine'] } }, data: { insurance: 'RAMA' } });

  // Last activity and expiry of today's journeys, from everything that happened on them.
  await prisma.$executeRaw`
    UPDATE "Journey" j
    SET "lastActivityAt" = a.last,
        "expiresAt" = a.last + make_interval(days => h."codeValidityDays")
    FROM (
      SELECT x.id, GREATEST(x."startedAt", COALESCE(x."finishedAt", x."startedAt"), COALESCE(MAX(GREATEST(t."joinedAt", COALESCE(t."finishedAt", t."joinedAt"), COALESCE(t."startedAt", t."joinedAt"), COALESCE(t."calledAt", t."joinedAt"))), x."startedAt"), COALESCE(MAX(GREATEST(r."sentAt", COALESCE(r."arrivedAt", r."sentAt"))), x."startedAt")) AS last
      FROM "Journey" x
      LEFT JOIN "Ticket" t ON t."journeyId" = x.id
      LEFT JOIN "Referral" r ON r."journeyId" = x.id
      WHERE x."startedAt" > ${new Date(now - 30 * DAY)} AND x.id NOT LIKE 'hv-%'
      GROUP BY x.id
    ) a, "Hospital" h
    WHERE j.id = a.id AND h.id = j."startHospitalId"`;

  // TV history: the visit number each patient knows, like a live call.
  const visit = async (fac: Fac, number: string) =>
    String((await prisma.ticket.findFirstOrThrow({ where: { hospitalId: facilities[fac].id, number, joinedAt: { gt: since } }, select: { visitNumber: true } })).visitNumber);
  await prisma.callLog.createMany({
    data: [
      { hospitalId: hospital.id, ticketNumber: await visit('dh', 'LAB-001'), room: 'Lab counter 1', staffName: 'Diane Uwera', at: new Date(now - 190 * MIN) },
      { hospitalId: hospital.id, ticketNumber: await visit('dh', 'CSH-001'), room: 'Cashier window 1', staffName: 'Aimable Habineza', at: new Date(now - 140 * MIN) },
      { hospitalId: hospital.id, ticketNumber: await visit('dh', 'OPD-018'), room: 'Room 4', staffName: 'Dr. Claudine Uwase', at: new Date(now - 34 * MIN) },
      { hospitalId: hospital.id, ticketNumber: await visit('dh', 'OPD-019'), room: 'Room 6', staffName: 'Dr. Eric Habimana', at: new Date(now - 26 * MIN) },
      { hospitalId: cs, ticketNumber: await visit('cs', 'HC-007'), room: 'Consultation room 1', staffName: 'Jean Paul Hakizimana', at: new Date(now - 56 * MIN) },
      { hospitalId: cs, ticketNumber: await visit('cs', 'HC-008'), room: 'Consultation room 2', staffName: 'Odette Mukeshimana', at: new Date(now - 41 * MIN) },
    ],
  });

  return {
    hospitalId: hospital.id,
    healthCentreId: cs,
    historyTickets: levels.flat().length,
    /** The journey code of the referral that is on its way (for the demo script). */
    expectedReferralCode: sentJourney.code,
  };
}
