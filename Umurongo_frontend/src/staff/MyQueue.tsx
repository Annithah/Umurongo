// My queue: for clinicians (triage nurses, consultation rooms) and for lab, cashier and pharmacy counters.
// The desk adapts to the department: triage assigns a consultation room (assignRoom suggestion with
// its reason), consultation rooms see patients returning with results, the lab marks results ready.
// Never shows phone numbers (the API does not send them to these roles). No data lives in this file.
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRightLeft, BellRing, Building2, CheckCheck, DoorOpen, FlaskConical, Inbox, Loader2, Megaphone, Play, Undo2 } from 'lucide-react';
import { REFERRAL_REASONS, STAFF_STATUSES, type MyQueueView, type QueueEntry, type ReferralReason, type StaffStatus } from '@umurongo/shared';
import { api, errorMessage } from '../lib/api';
import { duration, minutesBetween, mmss } from '../lib/format';
import { useLiveRefetch, useRooms } from '../lib/socket';
import { Chip, PriorityChip, STAFF_STATUS_LABEL, STAFF_STATUS_TONE, StaffStatusChip } from '../components/StatusChip';
import { Dialog, EmptyState, ErrorState, Spinner, useToast } from '../components/ui';
import PauseActions from './PauseActions';
import NoShowButton from './NoShowButton';
import { ReasonDialog } from './ReasonDialog';
import { REFERRAL_REASON_LABEL } from './labels';
import { PageHeader, useAction, useNow } from './common';

const KEY = ['myQueue'];

export default function MyQueue() {
  const q = useQuery({ queryKey: KEY, queryFn: api.myQueue });
  useRooms([q.data?.me.departmentId && `department:${q.data.me.departmentId}`]);
  useLiveRefetch(['queue:update', 'ticket:update', 'staff:status', 'config:changed'], [KEY]);

  if (q.isLoading) return <Spinner />;
  if (q.isError || !q.data) return <ErrorState text={errorMessage(q.error)} onRetry={() => q.refetch()} />;
  return <Desk data={q.data} />;
}

/** Visit number big (what the patient knows), internal department number small. */
function Numbers({ t, size = 'md' }: { t: QueueEntry; size?: 'md' | 'lg' }) {
  return (
    <span className="inline-flex items-baseline gap-2">
      <span className={`ticket-number ${size === 'lg' ? 'text-ticket-md' : 'text-xl'}`} data-testid={size === 'lg' ? 'current-number' : undefined}>
        {t.displayNumber}
      </span>
      {t.visitNumber !== null && <span className="text-sm font-semibold text-muted">{t.number}</span>}
    </span>
  );
}

function Desk({ data }: { data: MyQueueView }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const set = (v: MyQueueView) => queryClient.setQueryData(KEY, v);
  const [dialog, setDialog] = useState<'next' | 'room' | 'facility' | null>(null);
  const { me, current, queue, departmentKind } = data;
  const triage = departmentKind === 'TRIAGE';

  const status = useAction((s: StaffStatus) => api.setStatus(me.id, s), { invalidate: [KEY, ['me']], success: (r) => `You are now: ${STAFF_STATUS_LABEL[r.status]}` });
  const callNext = useAction(() => api.callNext(), { invalidate: [KEY] });
  const start = useAction(() => api.start(), { invalidate: [KEY, ['me']] });
  const finish = useAction(() => api.finish(), { invalidate: [KEY, ['me']], success: 'Service complete' });
  const noShow = useAction(() => api.myNoShow(), { invalidate: [KEY], success: 'Marked as no-show' });
  const again = useAction(() => api.myCallAgain(), { success: 'Called again on the TV' });
  const serviceDone = useAction(() => api.serviceDone(), { invalidate: [KEY, ['me']], success: 'Sample taken: results are being processed' });
  const busy = callNext.isPending || start.isPending || finish.isPending || noShow.isPending || serviceDone.isPending;
  const offDuty = !['AVAILABLE', 'IN_CONSULTATION'].includes(me.status);

  return (
    <>
      <PageHeader
        title={triage ? 'Triage' : 'My queue'}
        subtitle={`${me.departmentNameEn ?? ''}${me.roomName ? ` · ${me.roomName}` : ''}`}
        actions={
          <div className="card flex items-center gap-3 px-4 py-2">
            <CheckCheck size={20} className="text-green-ink" aria-hidden />
            <span>
              <span className="font-heading text-2xl font-black">{data.todayCount}</span> <span className="text-muted">seen today</span>
            </span>
          </div>
        }
      />

      <section className="card mb-6 p-4" aria-label="My status">
        <p className="label">My status</p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6" role="radiogroup" aria-label="My status">
          {STAFF_STATUSES.map((s) => (
            <button
              key={s}
              role="radio"
              aria-checked={me.status === s}
              className={`choice ${me.status === s ? (STAFF_STATUS_TONE[s] === 'green' ? 'choice-on' : 'border-2 border-navy bg-sky text-navy') : ''}`}
              onClick={() => me.status !== s && status.mutate(s)}
              disabled={status.isPending}
            >
              <StatusDot status={s} /> {STAFF_STATUS_LABEL[s]}
            </button>
          ))}
        </div>
        {offDuty && <p className="mt-3 rounded-xl bg-amber-bg p-3 font-semibold text-amber-ink">Patients see that you are not available, and their estimates count without you.</p>}
      </section>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
        <section className="card p-5 lg:p-6" aria-label="Current patient">
          {current ? (
            <CurrentPatient
              data={data}
              busy={busy}
              onStart={() => start.mutate(undefined, { onSuccess: set })}
              onFinish={() => finish.mutate(undefined, { onSuccess: set })}
              onNoShow={() => noShow.mutate(undefined, { onSuccess: set })}
              onCallAgain={() => again.mutate(undefined)}
              onServiceDone={() => serviceDone.mutate(undefined, { onSuccess: set })}
              onDialog={setDialog}
            />
          ) : (
            <div className="flex flex-col items-center gap-3 py-10 text-center">
              <p className="text-lg text-muted">{queue.length ? `${queue.length} waiting. Call the next patient when you are ready.` : 'No one is waiting right now.'}</p>
            </div>
          )}
          {triage && current && current.status === 'IN_CONSULTATION' && <AssignRoomPanel onDone={set} ticket={current} />}
          <div className="mt-6 border-t border-line pt-5">
            <button
              className={`${current ? 'btn-navy' : 'btn-primary'} w-full py-4 text-xl`}
              disabled={busy || !queue.length || current?.status === 'CALLED' || offDuty || (triage && !!current)}
              onClick={() =>
                callNext.mutate(undefined, {
                  onSuccess: (r) => {
                    set(r);
                    if (r.called) toast(`Called ${r.called.displayNumber}`);
                  },
                })
              }
            >
              {callNext.isPending ? <Loader2 size={24} className="animate-spin" /> : <Megaphone size={24} aria-hidden />}
              {current?.status === 'IN_CONSULTATION' && !triage ? 'Finish and call next' : 'Call next'}
            </button>
            {current?.status === 'CALLED' && <p className="mt-2 text-center text-sm text-muted">Start, finish or mark no-show before calling the next patient.</p>}
            {triage && current?.status === 'IN_CONSULTATION' && <p className="mt-2 text-center text-sm text-muted">Send this patient to a room before calling the next one.</p>}
            {offDuty && <p className="mt-2 text-center text-sm text-muted">Set your status to Available to call patients.</p>}
          </div>
        </section>

        <div className="space-y-6">
          {departmentKind === 'LAB' && <ResultsProcessing data={data} onDone={set} />}
          <WaitingList queue={queue} />
        </div>
      </div>

      <NextStepDialog open={dialog === 'next'} targets={data.nextStepTargets} ticket={current} onClose={() => setDialog(null)} onDone={set} />
      <OtherRoomDialog open={dialog === 'room'} rooms={data.otherRooms} ticket={current} onClose={() => setDialog(null)} onDone={set} />
      <FacilityReferralDialog open={dialog === 'facility'} targets={data.referralTargets} ticket={current} onClose={() => setDialog(null)} onDone={set} />
    </>
  );
}

function StatusDot({ status }: { status: StaffStatus }) {
  const dot = { green: 'bg-green', amber: 'bg-amber', red: 'bg-red', grey: 'bg-grey', navy: 'bg-navy' }[STAFF_STATUS_TONE[status]];
  return <span className={`h-2.5 w-2.5 rounded-full ${dot}`} aria-hidden />;
}

function WaitingList({ queue }: { queue: QueueEntry[] }) {
  return (
    <section className="card overflow-hidden" aria-label="Waiting">
      <h2 className="border-b border-line px-4 py-3 text-lg font-black text-navy">Waiting ({queue.length})</h2>
      {queue.length === 0 ? (
        <div className="p-4">
          <EmptyState icon={<Inbox size={28} aria-hidden />} text="The line is empty." />
        </div>
      ) : (
        <ol className="divide-y divide-line">
          {queue.slice(0, 12).map((t, i) => (
            <li key={t.id} className={`flex items-center justify-between gap-2 px-4 py-3 ${i === 0 ? 'bg-mint/50' : ''}`} data-testid="waiting-row">
              <div className="min-w-0">
                <p>
                  <Numbers t={t} /> <span className="font-bold">{t.displayName}</span>
                </p>
                <p className="text-sm text-muted">
                  waiting {duration(minutesBetween(t.joinedAt))}
                  {t.fromNumber ? ` · from ${t.fromNumber}` : ''}
                </p>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {t.returning && <Chip tone="green">Returning with results</Chip>}
                  {t.assignedRoomName && <Chip tone="navy">{t.assignedRoomName}</Chip>}
                  {t.channel === 'REFERRAL' && <Chip tone="navy">Referred</Chip>}
                  {t.missCount > 0 && <Chip tone="amber">Missed a call</Chip>}
                </div>
                <PauseActions t={t} invalidate={[['myQueue']]} />
              </div>
              {t.priority !== 'NORMAL' && <PriorityChip priority={t.priority} reason={t.priorityReason} />}
            </li>
          ))}
          {queue.length > 12 && <li className="px-4 py-3 text-sm text-muted">and {queue.length - 12} more</li>}
        </ol>
      )}
    </section>
  );
}

function CurrentPatient({
  data,
  busy,
  onStart,
  onFinish,
  onNoShow,
  onCallAgain,
  onServiceDone,
  onDialog,
}: {
  data: MyQueueView;
  busy: boolean;
  onStart: () => void;
  onFinish: () => void;
  onNoShow: () => void;
  onCallAgain: () => void;
  onServiceDone: () => void;
  onDialog: (d: 'next' | 'room' | 'facility') => void;
}) {
  const t = data.current!;
  const now = useNow();
  const since = t.status === 'CALLED' ? t.calledAt : (t.startedAt ?? t.calledAt);
  const kind = data.departmentKind;
  return (
    <div className="animate-fadein">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-sm font-bold uppercase tracking-wide text-muted">{t.status === 'CALLED' ? 'Called, waiting for the patient' : kind === 'TRIAGE' ? 'In triage' : kind === 'LAB' ? 'In service' : 'In consultation'}</p>
          <Numbers t={t} size="lg" />
          <p className="text-2xl font-black text-ink">{t.displayName}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <PriorityChip priority={t.priority} reason={t.priorityReason} />
            {t.returning && <Chip tone="green">Returning with results</Chip>}
            {t.channel === 'REFERRAL' && <Chip tone="navy">Referred</Chip>}
            {t.fromNumber && <span className="text-sm text-muted">from {t.fromNumber}</span>}
          </div>
        </div>
        <div className="text-right" aria-live="off">
          <p className="text-sm font-bold text-muted">{t.status === 'CALLED' ? 'Since call' : 'Service time'}</p>
          <p className="font-heading text-4xl font-black tabular-nums text-navy" data-testid="since-call">
            {since ? mmss((now - new Date(since).getTime()) / 1000) : '-'}
          </p>
        </div>
      </div>

      <div className="mt-6 flex flex-wrap gap-2">
        {t.status === 'CALLED' && (
          <>
            <button className="btn-navy" onClick={onStart} disabled={busy}>
              <Play size={20} aria-hidden /> Start
            </button>
            <button className="btn-secondary" onClick={onCallAgain} disabled={busy}>
              <BellRing size={20} aria-hidden /> Call again
            </button>
            {t.calledAt && <NoShowButton calledAt={t.calledAt} graceMinutes={data.graceMinutes} ticketNumber={t.displayNumber} busy={busy} onConfirm={onNoShow} />}
          </>
        )}
        {kind === 'LAB' && t.status === 'IN_CONSULTATION' && (
          <button className="btn-navy" onClick={onServiceDone} disabled={busy}>
            <FlaskConical size={20} aria-hidden /> Sample taken: results to come
          </button>
        )}
        {kind !== 'TRIAGE' && (
          <button className="btn-secondary" onClick={onFinish} disabled={busy}>
            <CheckCheck size={20} aria-hidden /> {kind === 'LAB' ? 'Finish (no results)' : 'Finish'}
          </button>
        )}
        {kind !== 'TRIAGE' && (
          <button className="btn-secondary" onClick={() => onDialog('next')} disabled={busy}>
            <ArrowRightLeft size={20} aria-hidden /> Next step
          </button>
        )}
        {kind === 'CONSULTATION' && data.otherRooms.length > 0 && (
          <button className="btn-secondary" onClick={() => onDialog('room')} disabled={busy}>
            <DoorOpen size={20} aria-hidden /> Another room
          </button>
        )}
        {data.referralTargets.length > 0 && kind !== 'LAB' && (
          <button className="btn-secondary" onClick={() => onDialog('facility')} disabled={busy}>
            <Building2 size={20} aria-hidden /> Refer to another facility
          </button>
        )}
      </div>
      {kind !== 'TRIAGE' && (
        <div className="mt-3 flex items-center gap-2 text-sm text-muted">
          <StaffStatusChip status={data.me.status} /> Your status changes to In consultation when you start, and back when you finish.
        </div>
      )}
    </div>
  );
}

// ─── Triage: assign a consultation room ─────────────────────────────────────

function AssignRoomPanel({ ticket, onDone }: { ticket: QueueEntry; onDone: (v: MyQueueView) => void }) {
  const toast = useToast();
  const [departmentId, setDepartmentId] = useState<string | undefined>(undefined);
  const key = ['roomChoices', departmentId ?? 'default'];
  const q = useQuery({ queryKey: key, queryFn: () => api.roomChoices(departmentId) });
  useLiveRefetch(['queue:update', 'staff:status'], [key]);
  const [roomId, setRoomId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const suggestion = q.data?.suggestion ?? null;
  // Follow the live suggestion until the nurse picks a room.
  const chosen = roomId ?? suggestion?.roomId ?? null;
  const overriding = !!suggestion && !!chosen && chosen !== suggestion.roomId;
  useEffect(() => {
    setRoomId(null);
    setReason('');
    setError(null);
  }, [ticket.id, departmentId]);

  if (q.isLoading) return <Spinner label="Checking the rooms..." />;
  if (q.isError || !q.data) return <ErrorState text={errorMessage(q.error)} onRetry={() => q.refetch()} />;
  const room = q.data.rooms.find((r) => r.roomId === chosen);

  async function assign() {
    if (!chosen) return;
    if (overriding && reason.trim().length < 3) return setError('Please give a reason for choosing another room (at least 3 characters).');
    setBusy(true);
    setError(null);
    try {
      const r = await api.assignRoom(q.data!.department.id, chosen, overriding ? reason.trim() : undefined);
      onDone(r);
      toast(`${ticket.displayNumber} sent to ${r.assigned.assignedRoomName}`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mt-6 rounded-xl border-2 border-navy/20 p-4" aria-label="Assign a consultation room" data-testid="assign-room">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-lg font-black text-navy">Send to a consultation room</h3>
        {q.data.departments.length > 1 && (
          <select className="input w-auto" aria-label="Department" value={q.data.department.id} onChange={(e) => setDepartmentId(e.target.value)}>
            {q.data.departments.map((d) => (
              <option key={d.id} value={d.id} disabled={!d.isOpen}>
                {d.nameEn}
              </option>
            ))}
          </select>
        )}
      </div>
      {suggestion ? (
        <p className="mt-2 rounded-xl bg-mint p-3 font-bold text-green-ink" data-testid="room-suggestion">
          Suggested: {suggestion.reason}
        </p>
      ) : (
        <p className="mt-2 rounded-xl bg-amber-bg p-3 font-bold text-amber-ink">No doctor is available in {q.data.department.nameEn} right now.</p>
      )}
      <div className="mt-3 grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Room">
        {q.data.rooms.map((r) => (
          <button
            key={r.roomId}
            type="button"
            role="radio"
            aria-checked={chosen === r.roomId}
            disabled={!r.assignable}
            className={`choice flex-col items-start text-left ${chosen === r.roomId ? 'choice-on' : ''}`}
            onClick={() => setRoomId(r.roomId)}
          >
            <span className="flex w-full items-center justify-between gap-2">
              {r.name} {r.doctorStatus && <StaffStatusChip status={r.doctorStatus} />}
            </span>
            <span className="text-xs font-semibold text-muted">
              {r.doctorName ?? 'No doctor'} · {r.waiting} waiting
            </span>
          </button>
        ))}
      </div>
      {overriding && (
        <div className="mt-3">
          <label htmlFor="override-reason" className="label">
            Why {room?.name} instead of the suggestion?
          </label>
          <input id="override-reason" className="input" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Seen by this doctor last week" />
          <p className="mt-1 text-sm text-muted">Saved in the audit log. No medical details.</p>
        </div>
      )}
      {error && (
        <p className="mt-3 rounded-xl bg-red-bg p-3 text-sm font-semibold text-red-ink" role="alert">
          {error}
        </p>
      )}
      <button className="btn-primary mt-4 w-full py-3 text-lg" disabled={!chosen || busy} onClick={assign}>
        {busy ? <Loader2 size={20} className="animate-spin" /> : <DoorOpen size={20} aria-hidden />} Send to {room?.name ?? 'room'}
      </button>
    </section>
  );
}

// ─── Lab: results being processed ───────────────────────────────────────────

function ResultsProcessing({ data, onDone }: { data: MyQueueView; onDone: (v: MyQueueView) => void }) {
  const ready = useAction((id: string) => api.resultsReady(id), { invalidate: [KEY], success: (r) => `${r.returning.displayNumber} goes back to ${r.returning.assignedRoomName}` });
  return (
    <section className="card overflow-hidden" aria-label="Results being processed">
      <h2 className="border-b border-line px-4 py-3 text-lg font-black text-navy">Results being processed ({data.processing.length})</h2>
      {data.processing.length === 0 ? (
        <p className="p-4 text-muted">None right now. After "Sample taken" the patient appears here.</p>
      ) : (
        <ul className="divide-y divide-line">
          {data.processing.map((t) => (
            <li key={t.id} className="flex items-center justify-between gap-2 px-4 py-3" data-testid="processing-row">
              <div className="min-w-0">
                <p>
                  <Numbers t={t} /> <span className="font-bold">{t.displayName}</span>
                </p>
                <p className="text-sm text-muted">since {t.startedAt ? duration(minutesBetween(t.startedAt)) : '-'}</p>
              </div>
              <button className="btn-navy shrink-0" disabled={ready.isPending} onClick={() => ready.mutate(t.id, { onSuccess: onDone })}>
                <Undo2 size={18} aria-hidden /> Results ready
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="border-t border-line px-4 py-2 text-xs text-muted">Status only: the result itself is never entered here.</p>
    </section>
  );
}

// ─── Dialogs ────────────────────────────────────────────────────────────────

function NextStepDialog({ open, targets, ticket, onClose, onDone }: { open: boolean; targets: MyQueueView['nextStepTargets']; ticket: QueueEntry | null; onClose: () => void; onDone: (v: MyQueueView) => void }) {
  const toast = useToast();
  const [departmentId, setDepartmentId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      const first = targets.find((t) => t.isOpen && t.kind === 'LAB') ?? targets.find((t) => t.isOpen);
      setDepartmentId(first?.id ?? '');
      setError(null);
      setBusy(false);
    }
  }, [open, targets]);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.refer(departmentId);
      onDone(r);
      toast(`${ticket?.displayNumber} sent to ${targets.find((t) => t.id === departmentId)?.nameEn}`);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} title={`Next step for ${ticket?.displayNumber ?? ''}`}>
      <p className="mb-3 text-muted">The patient keeps the same visit number and sees where to go.</p>
      <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Destination department">
        {targets.map((t) => (
          <button key={t.id} type="button" role="radio" aria-checked={departmentId === t.id} disabled={!t.isOpen} className={`choice ${departmentId === t.id ? 'choice-on' : ''}`} onClick={() => setDepartmentId(t.id)}>
            {t.nameEn}
            {!t.isOpen && <span className="text-xs text-muted">(closed)</span>}
          </button>
        ))}
      </div>
      <DialogError error={error} />
      <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <button className="btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button className="btn-navy" disabled={!departmentId || busy} onClick={submit}>
          {busy && <Loader2 size={18} className="animate-spin" />} Send
        </button>
      </div>
    </Dialog>
  );
}

function OtherRoomDialog({ open, rooms, ticket, onClose, onDone }: { open: boolean; rooms: MyQueueView['otherRooms']; ticket: QueueEntry | null; onClose: () => void; onDone: (v: MyQueueView) => void }) {
  const toast = useToast();
  const [roomId, setRoomId] = useState('');
  useEffect(() => {
    if (open) setRoomId(rooms.find((r) => r.doctorStatus === 'AVAILABLE' || r.doctorStatus === 'IN_CONSULTATION')?.id ?? '');
  }, [open, rooms]);
  return (
    <ReasonDialog
      open={open}
      title={`Send ${ticket?.displayNumber ?? ''} to another room`}
      confirmLabel="Send to room"
      suggestions={['Needs a second opinion', 'Doctor with the right experience', 'Patient asked for another doctor']}
      onClose={onClose}
      onConfirm={async (reason) => {
        if (!roomId) throw new Error('Choose a room');
        const r = await api.transferRoom(roomId, reason);
        onDone(r);
        toast(`${ticket?.displayNumber} sent to ${r.assigned.assignedRoomName}`);
      }}
    >
      <div className="mb-3 grid grid-cols-2 gap-2" role="radiogroup" aria-label="Room">
        {rooms.map((r) => {
          const can = r.doctorStatus === 'AVAILABLE' || r.doctorStatus === 'IN_CONSULTATION';
          return (
            <button key={r.id} type="button" role="radio" aria-checked={roomId === r.id} disabled={!can} className={`choice flex-col items-start text-left ${roomId === r.id ? 'choice-on' : ''}`} onClick={() => setRoomId(r.id)}>
              <span>{r.name}</span>
              <span className="text-xs text-muted">
                {r.doctorName ?? 'No doctor'}
                {r.doctorStatus ? ` · ${STAFF_STATUS_LABEL[r.doctorStatus]}` : ''}
              </span>
            </button>
          );
        })}
      </div>
    </ReasonDialog>
  );
}

function FacilityReferralDialog({ open, targets, ticket, onClose, onDone }: { open: boolean; targets: MyQueueView['referralTargets']; ticket: QueueEntry | null; onClose: () => void; onDone: (v: MyQueueView) => void }) {
  const toast = useToast();
  const [hospitalId, setHospitalId] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [reason, setReason] = useState<ReferralReason | ''>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const facility = targets.find((f) => f.id === hospitalId);
  useEffect(() => {
    if (open) {
      setHospitalId(targets[0]?.id ?? '');
      setDepartmentId('');
      setReason('');
      setError(null);
      setBusy(false);
    }
  }, [open, targets]);

  async function submit() {
    if (!ticket || !hospitalId || !departmentId || !reason) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.referToFacility(ticket.id, hospitalId, departmentId, reason);
      onDone(r);
      toast(`${ticket.displayNumber} referred to ${facility?.name} (${r.referral.toDepartment.nameEn})`);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} title={`Refer ${ticket?.displayNumber ?? ''} to another facility`} wide>
      <p className="mb-3 text-muted">The patient keeps the same journey code. The facility sees them in "Expected referrals today". Reason category only: no clinical notes.</p>
      <label htmlFor="ref-facility" className="label">
        Facility
      </label>
      <select id="ref-facility" className="input" value={hospitalId} onChange={(e) => (setHospitalId(e.target.value), setDepartmentId(''))}>
        {targets.map((f) => (
          <option key={f.id} value={f.id}>
            {f.name}
          </option>
        ))}
      </select>
      <p className="label mt-4">Department</p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Department">
        {facility?.departments.map((d) => (
          <button key={d.id} type="button" role="radio" aria-checked={departmentId === d.id} disabled={!d.isOpen} className={`choice ${departmentId === d.id ? 'choice-on' : ''}`} onClick={() => setDepartmentId(d.id)}>
            {d.nameEn}
          </button>
        ))}
      </div>
      <p className="label mt-4">Reason</p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Reason">
        {REFERRAL_REASONS.map((r) => (
          <button key={r} type="button" role="radio" aria-checked={reason === r} className={`choice ${reason === r ? 'choice-on' : ''}`} onClick={() => setReason(r)}>
            {REFERRAL_REASON_LABEL[r]}
          </button>
        ))}
      </div>
      <DialogError error={error} />
      <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <button className="btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button className="btn-navy" disabled={!departmentId || !reason || busy} onClick={submit}>
          {busy && <Loader2 size={18} className="animate-spin" />} Refer
        </button>
      </div>
    </Dialog>
  );
}

function DialogError({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <p className="mt-3 rounded-xl bg-red-bg p-3 text-sm font-semibold text-red-ink" role="alert">
      {error}
    </p>
  );
}
