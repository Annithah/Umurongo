// Reception desk: check a patient in (how they came, insurance type, Ready Check tick boxes), issue
// the visit ticket and print it; see "Expected referrals today", enter a journey code, and see every
// department at a glance. Everything is read from and written to the API (no data in this file).
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Clock, Loader2, Printer, Ticket, Users } from 'lucide-react';
import {
  INSURANCE_TYPES,
  isValidDisplayName,
  normalizeRwandaPhone,
  type ArrivalPathway,
  type DepartmentSummary,
  type InsuranceType,
  type Language,
  type Priority,
  type PriorityReason,
  type ReadyCheckItemKind,
  type ReadyCheckResult,
  type StaffMe,
} from '@umurongo/shared';
import { api } from '../lib/api';
import { useLiveRefetch } from '../lib/socket';
import { Choices, EmptyState, ErrorState, Field, Printable, Spinner } from '../components/ui';
import { Chip, OpenChip, PRIORITY_REASON_LABEL } from '../components/StatusChip';
import PrintTicket from '../components/PrintTicket';
import { PageHeader, useAction } from './common';
import ReceptionDesk from './ReceptionDesk';
import { CodeEntry, ExpectedReferrals } from './JourneyPanel';
import { INSURANCE_LABEL, PATHWAY_LABEL, READY_ITEM_LABEL } from './labels';

type PriorityChoice = 'NORMAL' | 'PRIORITY' | 'EMERGENCY';
const REASONS: PriorityReason[] = ['PREGNANT', 'ELDERLY', 'DISABILITY', 'CHILD_UNDER_5'];

/** What the ticket card shows and prints, from a check-in or an arrival. */
interface IssuedTicket {
  visitNumber: string;
  internalNumber: string;
  displayName: string;
  code: string;
  departmentId: string;
  departmentCode: string;
  joinedAt: string;
  patientUrl: string;
  peopleAhead: number;
  estimateMinutes: number | null;
  smsSent: boolean;
}

export default function Reception({ me }: { me: StaffMe }) {
  const departments = useQuery({ queryKey: ['departments'], queryFn: api.departments });
  useLiveRefetch(['queue:update', 'staff:status', 'config:changed'], [['departments']]);
  const [issued, setIssued] = useState<IssuedTicket | null>(null);

  return (
    <>
      <PageHeader title="Reception desk" subtitle="Check patients in, verify their documents, issue the visit ticket." />
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_440px]">
        <div className="space-y-6">
          <ReceptionDesk />
          {departments.isLoading ? (
            <Spinner />
          ) : departments.isError ? (
            <ErrorState text="Could not load departments." onRetry={() => departments.refetch()} />
          ) : (
            <CheckInForm departments={departments.data ?? []} onDone={setIssued} />
          )}
          <DepartmentsAtAGlance departments={departments.data ?? []} />
        </div>
        <aside className="space-y-6">
          {issued ? <IssuedCard t={issued} hospitalName={me.hospital.name} onNext={() => setIssued(null)} /> : <LastTicketHint />}
          <CodeEntry
            onArrived={(r, j) =>
              setIssued({
                visitNumber: r.ticket.displayNumber,
                internalNumber: r.ticket.number,
                displayName: r.ticket.displayName,
                code: j.code,
                departmentId: r.ticket.departmentId,
                departmentCode: r.ticket.departmentCode,
                joinedAt: r.ticket.joinedAt,
                patientUrl: r.patientUrl,
                peopleAhead: r.peopleAhead,
                estimateMinutes: r.estimateMinutes,
                smsSent: !!r.ticket.phone,
              })
            }
          />
          <ExpectedReferrals
            onArrived={(r, j) =>
              setIssued({
                visitNumber: r.ticket.displayNumber,
                internalNumber: r.ticket.number,
                displayName: r.ticket.displayName,
                code: j.code,
                departmentId: r.ticket.departmentId,
                departmentCode: r.ticket.departmentCode,
                joinedAt: r.ticket.joinedAt,
                patientUrl: r.patientUrl,
                peopleAhead: r.peopleAhead,
                estimateMinutes: r.estimateMinutes,
                smsSent: !!r.ticket.phone,
              })
            }
          />
        </aside>
      </div>
    </>
  );
}

function CheckInForm({ departments, onDone }: { departments: DepartmentSummary[]; onDone: (t: IssuedTicket) => void }) {
  const open = departments.filter((d) => d.isOpen && (d.kind === 'TRIAGE' || d.kind === 'CONSULTATION' || d.kind === 'OTHER'));
  const [displayName, setDisplayName] = useState('');
  const [phone, setPhone] = useState('');
  const [language, setLanguage] = useState<Language>('RW');
  const [pathway, setPathway] = useState<ArrivalPathway>('DIRECT');
  const [insurance, setInsurance] = useState<InsuranceType>('MUTUELLE');
  const [ready, setReady] = useState<Partial<Record<ReadyCheckItemKind, ReadyCheckResult>>>({});
  const [departmentId, setDepartmentId] = useState('');
  const [priority, setPriority] = useState<PriorityChoice>('NORMAL');
  const [reason, setReason] = useState<PriorityReason>('NONE');
  const [touched, setTouched] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);

  // First stop: triage when the facility has one, else the first consultation department.
  useEffect(() => {
    if (!departmentId && open[0]) setDepartmentId((open.find((d) => d.kind === 'TRIAGE') ?? open.find((d) => d.kind === 'CONSULTATION') ?? open[0]).id);
  }, [open, departmentId]);

  const items: ReadyCheckItemKind[] = pathway === 'REFERRED' ? ['ID_SHOWN', 'INSURANCE_CARD_SHOWN', 'REFERRAL_LETTER'] : ['ID_SHOWN', 'INSURANCE_CARD_SHOWN'];
  const unanswered = items.filter((i) => !ready[i]);
  const missing = items.filter((i) => ready[i] === 'MISSING');

  const nameError = touched && !isValidDisplayName(displayName) ? 'First name or initials only, e.g. "Aline" or "J. B." (max 20 characters)' : null;
  const phoneError = touched && phone.trim() && !normalizeRwandaPhone(phone) ? 'Rwandan mobile number, e.g. 0788 123 456' : null;
  const reasonError = touched && priority === 'PRIORITY' && reason === 'NONE' ? 'Choose why this patient has priority' : null;
  const readyError = touched && unanswered.length ? `Tick shown or missing for: ${unanswered.map((i) => READY_ITEM_LABEL[i]).join(', ')}` : null;

  const checkIn = useAction(
    () =>
      api.checkIn({
        departmentId,
        displayName: displayName.trim(),
        phone: phone.trim(),
        language,
        priority: priority as Priority,
        priorityReason: priority === 'PRIORITY' ? reason : 'NONE',
        arrivalPathway: pathway,
        insurance,
        readyCheck: Object.fromEntries(items.filter((i) => ready[i]).map((i) => [i, ready[i]])),
      }),
    { invalidate: [['departments']], success: (r) => `Visit ${r.visitNumber} issued` },
  );

  function submit(e: FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (!isValidDisplayName(displayName) || (phone.trim() && !normalizeRwandaPhone(phone)) || (priority === 'PRIORITY' && reason === 'NONE') || !departmentId || unanswered.length) return;
    checkIn.mutate(undefined, {
      onSuccess: (r) => {
        onDone({
          visitNumber: String(r.visitNumber),
          internalNumber: r.ticket.number,
          displayName: r.ticket.displayName,
          code: r.code,
          departmentId: r.ticket.departmentId,
          departmentCode: r.ticket.departmentCode,
          joinedAt: r.ticket.joinedAt,
          patientUrl: r.patientUrl,
          peopleAhead: r.peopleAhead,
          estimateMinutes: r.estimateMinutes,
          smsSent: !!r.ticket.phone,
        });
        setDisplayName('');
        setPhone('');
        setPathway('DIRECT');
        setReady({});
        setPriority('NORMAL');
        setReason('NONE');
        setTouched(false);
        nameRef.current?.focus();
      },
    });
  }

  if (!open.length) return <EmptyState text="All departments are closed. An admin can open them under Departments." />;

  return (
    <form className="card space-y-5 p-5 lg:p-6" onSubmit={submit} noValidate aria-label="Check in a patient">
      <h2 className="flex items-center gap-2 text-xl font-black text-navy">
        <Ticket size={22} aria-hidden /> Check in a patient
      </h2>

      <Choices<ArrivalPathway>
        label="How did the patient come?"
        value={pathway}
        onChange={(p) => {
          setPathway(p);
          if (p === 'DIRECT') setReady((r) => ({ ...r, REFERRAL_LETTER: undefined }));
        }}
        columns={2}
        options={[
          { value: 'DIRECT', label: PATHWAY_LABEL.DIRECT },
          { value: 'REFERRED', label: `${PATHWAY_LABEL.REFERRED} (letter, no code)` },
        ]}
      />
      {pathway === 'REFERRED' && <p className="-mt-3 text-sm text-muted">Has a journey code (UMR-...)? Use "Journey code" on the right: no new registration.</p>}

      <div className="grid gap-4 md:grid-cols-2">
        <Field label="Display name" id="displayName" error={nameError} help="First name or initials only. Never the full name.">
          <input ref={nameRef} id="displayName" className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={20} autoComplete="off" autoFocus />
        </Field>
        <Field label="Phone (optional, for SMS)" id="phone" error={phoneError} help="Only reception can see it. Removed 30 days after the visit.">
          <input id="phone" className="input" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="0788 123 456" autoComplete="off" />
        </Field>
      </div>

      <Choices<Language>
        label="Language for SMS and the patient page"
        value={language}
        onChange={setLanguage}
        columns={2}
        options={[
          { value: 'RW', label: 'Ikinyarwanda' },
          { value: 'EN', label: 'English' },
        ]}
      />

      <Choices<InsuranceType> label="Insurance (type only, never the number)" value={insurance} onChange={setInsurance} columns={5} options={INSURANCE_TYPES.map((i) => ({ value: i, label: INSURANCE_LABEL[i] }))} />

      <fieldset className="rounded-xl border border-line p-4" aria-describedby="ready-help">
        <legend className="px-1 font-black text-navy">Ready Check</legend>
        <p id="ready-help" className="mb-3 text-sm text-muted">
          Look at each document and tick. Tick boxes only: never type an ID or insurance number.
        </p>
        <div className="space-y-3">
          {items.map((item) => (
            <div key={item} className="grid items-center gap-2 sm:grid-cols-[1fr_auto]">
              <span className="font-bold">{READY_ITEM_LABEL[item]}</span>
              <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label={READY_ITEM_LABEL[item]}>
                {(['CONFIRMED', 'MISSING'] as ReadyCheckResult[]).map((v) => (
                  <button
                    key={v}
                    type="button"
                    role="radio"
                    aria-checked={ready[item] === v}
                    className={`choice min-w-[120px] ${ready[item] === v ? (v === 'CONFIRMED' ? 'choice-on' : 'border-2 border-amber bg-amber-bg text-amber-ink') : ''}`}
                    onClick={() => setReady((r) => ({ ...r, [item]: v }))}
                  >
                    {v === 'CONFIRMED' ? 'Shown' : 'Missing'}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
        {readyError && (
          <p className="mt-2 text-sm font-semibold text-red-ink" role="alert">
            {readyError}
          </p>
        )}
        {!unanswered.length && (
          <p className="mt-3">
            {missing.length ? <Chip tone="amber">Missing: {missing.map((m) => READY_ITEM_LABEL[m]).join(', ')}. It stays on the visit and can be marked shown later.</Chip> : <Chip tone="green">All documents shown</Chip>}
          </p>
        )}
      </fieldset>

      <fieldset>
        <legend className="label">First stop</legend>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" role="radiogroup" aria-label="First stop">
          {open.map((d) => (
            <button type="button" key={d.id} role="radio" aria-checked={departmentId === d.id} className={`choice flex-col items-start text-left ${departmentId === d.id ? 'choice-on' : ''}`} onClick={() => setDepartmentId(d.id)}>
              <span>{d.nameEn}</span>
              <span className="text-xs font-semibold text-muted">
                {d.waitingCount} waiting · {d.estimateMinutes === null ? 'no one serving' : `about ${d.estimateMinutes} min`}
              </span>
            </button>
          ))}
        </div>
      </fieldset>

      <Choices<PriorityChoice>
        label="Priority"
        value={priority}
        onChange={(p) => {
          setPriority(p);
          if (p !== 'PRIORITY') setReason('NONE');
        }}
        options={[
          { value: 'NORMAL', label: 'Normal' },
          { value: 'PRIORITY', label: 'Priority' },
          { value: 'EMERGENCY', label: 'Emergency' },
        ]}
      />
      {priority === 'PRIORITY' && (
        <div>
          <Choices<PriorityReason> label="Why priority?" value={reason} onChange={setReason} columns={4} options={REASONS.map((r) => ({ value: r, label: PRIORITY_REASON_LABEL[r] }))} />
          {reasonError && (
            <p className="mt-1 text-sm font-semibold text-red-ink" role="alert">
              {reasonError}
            </p>
          )}
        </div>
      )}
      {priority === 'EMERGENCY' && <p className="rounded-xl bg-red-bg p-3 font-semibold text-red-ink">Emergency goes to the front of the line. Tell the clinical team now if needed.</p>}
      <p className="text-sm text-muted">How the patient came and their insurance never change their place in line. Only priority does.</p>

      <div className="flex justify-end">
        <button type="submit" className="btn-primary min-w-[220px] text-lg" disabled={checkIn.isPending}>
          {checkIn.isPending ? <Loader2 size={20} className="animate-spin" /> : <Ticket size={20} aria-hidden />} Issue visit ticket
        </button>
      </div>
    </form>
  );
}

function IssuedCard({ t, hospitalName, onNext }: { t: IssuedTicket; hospitalName: string; onNext: () => void }) {
  const departments = useQuery({ queryKey: ['departments'], queryFn: api.departments }).data;
  const dept = departments?.find((d) => d.id === t.departmentId);
  const printable = useMemo(
    () => ({
      number: t.visitNumber,
      code: t.code,
      displayName: t.displayName,
      departmentNameRw: dept?.nameRw ?? '',
      departmentNameEn: dept?.nameEn ?? t.departmentCode,
      hospitalName,
      joinedAt: t.joinedAt,
      patientUrl: t.patientUrl,
      peopleAhead: t.peopleAhead,
    }),
    [t, dept, hospitalName],
  );
  return (
    <section className="card animate-fadein overflow-hidden border-2 border-green" aria-live="polite" data-testid="issued-ticket">
      <div className="bg-mint p-5 text-center">
        <p className="text-sm font-bold uppercase tracking-wide text-green-ink">Visit number</p>
        <p className="ticket-number text-ticket-md" data-testid="visit-number">
          {t.visitNumber}
        </p>
        <p className="font-bold">
          {t.displayName} · {dept?.nameEn}
        </p>
        <p className="font-heading text-lg tracking-wider text-navy" data-testid="journey-code">
          {t.code}
        </p>
        <p className="text-xs text-muted">Internal number {t.internalNumber}</p>
      </div>
      <div className="grid grid-cols-2 divide-x divide-line border-y border-line text-center">
        <div className="p-3">
          <Users size={18} className="mx-auto text-navy" aria-hidden />
          <p className="font-heading text-2xl font-black">{t.peopleAhead}</p>
          <p className="text-xs text-muted">ahead</p>
        </div>
        <div className="p-3">
          <Clock size={18} className="mx-auto text-navy" aria-hidden />
          <p className="font-heading text-2xl font-black">{t.estimateMinutes === null ? '-' : `${t.estimateMinutes} min`}</p>
          <p className="text-xs text-muted">{t.estimateMinutes === null ? 'no one serving' : 'estimated wait'}</p>
        </div>
      </div>
      <div className="flex flex-col gap-2 p-4">
        <button className="btn-navy w-full" onClick={() => window.print()}>
          <Printer size={20} aria-hidden /> Print ticket
        </button>
        {t.patientUrl && (
          <a className="btn-secondary w-full" href={t.patientUrl} target="_blank" rel="noreferrer">
            Open patient page
          </a>
        )}
        <button className="btn-secondary w-full" onClick={onNext}>
          Done
        </button>
        <p className="text-center text-sm text-muted">{t.smsSent ? 'An SMS with the visit number and link was sent.' : 'No phone: give the printed ticket.'}</p>
      </div>
      {t.patientUrl && (
        <>
          <div className="border-t border-line bg-bg p-3">
            <p className="label text-center">Print preview</p>
            <div className="origin-top scale-90">
              <PrintTicket t={printable} />
            </div>
          </div>
          <Printable>
            <PrintTicket t={printable} />
          </Printable>
        </>
      )}
    </section>
  );
}

function LastTicketHint() {
  return (
    <div className="card bg-sky p-5">
      <p className="font-bold text-navy">After check-in</p>
      <p className="text-muted">The visit number appears here with a print button. The patient follows their place with the QR code or the SMS link.</p>
    </div>
  );
}

function DepartmentsAtAGlance({ departments }: { departments: DepartmentSummary[] }) {
  return (
    <section className="card p-5">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-lg font-black text-navy">Departments now</h2>
        <Link to="/staff/queue" className="-mr-2 inline-flex min-h-touch items-center rounded-lg px-2 text-sm font-bold text-navy underline hover:bg-sky">
          Queue board
        </Link>
      </div>
      <ul className="divide-y divide-line">
        {departments.map((d) => (
          <li key={d.id} className="flex items-center justify-between gap-3 py-2.5">
            <div className="min-w-0">
              <p className="truncate font-bold">{d.nameEn}</p>
              <p className="text-sm text-muted">
                {d.availableStaff} serving · {d.nowServing ? `now ${d.nowServing}` : 'no one called'}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="font-heading text-xl font-black text-ink" title="Waiting">
                {d.waitingCount}
              </span>
              <OpenChip open={d.isOpen} />
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
