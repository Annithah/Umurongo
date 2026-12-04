// Reception: "Expected referrals today", code entry, and the journey card (origin, referral time,
// reason, departments visited with times, Ready Check). Everything comes from the API and updates
// live (referral:new, referral:arrived, queue:update). Never a phone number (the API sends none).
import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRightToLine, CheckCircle2, FileLock2, Inbox, Loader2, Search, XCircle } from 'lucide-react';
import type { ArriveResult, IncomingReferral, JourneyLookupView, ReadyCheckItemKind, ReadyCheckView } from '@umurongo/shared';
import { api, errorMessage } from '../lib/api';
import { clock } from '../lib/format';
import { useLiveRefetch } from '../lib/socket';
import { Dialog, EmptyState, ErrorState, Spinner } from '../components/ui';
import { Chip, TicketStatusChip } from '../components/StatusChip';
import { ReasonDialog } from './ReasonDialog';
import { INSURANCE_LABEL, PATHWAY_LABEL, READY_ITEM_LABEL, REFERRAL_REASON_LABEL } from './labels';
import { useAction } from './common';

const INCOMING = ['incoming'];

// ─── Expected referrals today ───────────────────────────────────────────────

export function ExpectedReferrals({ onArrived }: { onArrived: (r: ArriveResult, j: JourneyLookupView) => void }) {
  const q = useQuery({ queryKey: INCOMING, queryFn: api.incoming });
  useLiveRefetch(['referral:new', 'referral:arrived', 'queue:update'], [INCOMING]);
  const [open, setOpen] = useState<string | null>(null);

  return (
    <section className="card overflow-hidden" aria-label="Expected referrals today">
      <h2 className="flex items-center justify-between border-b border-line px-4 py-3 text-lg font-black text-navy">
        Expected referrals today
        {q.data && <span className="font-heading text-xl">{q.data.filter((r) => r.referral.status === 'SENT').length}</span>}
      </h2>
      {q.isLoading ? (
        <Spinner />
      ) : q.isError ? (
        <div className="p-4">
          <ErrorState text={errorMessage(q.error)} onRetry={() => q.refetch()} />
        </div>
      ) : !q.data?.length ? (
        <div className="p-4">
          <EmptyState icon={<Inbox size={28} aria-hidden />} text="No referral is expected today." />
        </div>
      ) : (
        <ul className="divide-y divide-line">
          {q.data.map((r) => (
            <IncomingRow key={r.referral.id} r={r} onOpen={() => setOpen(r.code)} />
          ))}
        </ul>
      )}
      <Dialog open={!!open} onClose={() => setOpen(null)} title="Referred patient" wide>
        {open && (
          <LookupResult
            code={open}
            onArrived={(res, j) => {
              setOpen(null);
              onArrived(res, j);
            }}
          />
        )}
      </Dialog>
    </section>
  );
}

function IncomingRow({ r, onOpen }: { r: IncomingReferral; onOpen: () => void }) {
  const arrived = r.referral.status === 'ARRIVED';
  return (
    <li className="flex items-center justify-between gap-3 px-4 py-3" data-testid="incoming-row">
      <div className="min-w-0">
        <p className="font-bold">
          {r.displayName} <span className="font-heading tracking-wide text-navy">{r.code}</span>
        </p>
        <p className="text-sm text-muted">
          From {r.referral.from.name} · sent {clock(r.referral.sentAt)} · {REFERRAL_REASON_LABEL[r.referral.reasonCategory]} · {r.referral.toDepartment.nameEn}
        </p>
        <div className="mt-1 flex flex-wrap gap-1.5">
          <Chip tone="navy">Referred</Chip>
          <ReadyChip ready={r.readyCheck} />
          {arrived ? <Chip tone="green">Arrived{r.arrivalTicketNumber ? `: ${r.arrivalTicketNumber}` : ''}</Chip> : <Chip tone="amber">On the way</Chip>}
        </div>
      </div>
      <button className="btn-secondary shrink-0" onClick={onOpen}>
        Open
      </button>
    </li>
  );
}

function ReadyChip({ ready }: { ready: ReadyCheckView }) {
  return ready.status === 'COMPLETE' ? <Chip tone="green">Ready Check complete</Chip> : <Chip tone="amber">Missing: {ready.missing.map((m) => READY_ITEM_LABEL[m]).join(', ')}</Chip>;
}

// ─── Code entry ─────────────────────────────────────────────────────────────

export function CodeEntry({ onArrived }: { onArrived: (r: ArriveResult, j: JourneyLookupView) => void }) {
  const [text, setText] = useState('');
  const [code, setCode] = useState<string | null>(null);
  function submit(e: FormEvent) {
    e.preventDefault();
    if (text.trim()) setCode(text.trim());
  }
  return (
    <section className="card p-4" aria-label="Find a journey by code">
      <form onSubmit={submit} className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor="journey-code" className="label">
            Journey code
          </label>
          <input
            id="journey-code"
            className="input font-heading text-lg uppercase tracking-wider"
            placeholder="UMR-4K7-92S"
            value={text}
            onChange={(e) => setText(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <button type="submit" className="btn-navy" disabled={!text.trim()}>
          <Search size={18} aria-hidden /> Find
        </button>
      </form>
      <p className="mt-1 text-sm text-muted">Type the code from the ticket or SMS. Small letters, spaces and missing dashes are fine.</p>
      {code && (
        <div className="mt-4">
          <LookupResult
            key={code}
            code={code}
            onArrived={(r, j) => {
              setText('');
              setCode(null);
              onArrived(r, j);
            }}
          />
        </div>
      )}
    </section>
  );
}

// ─── The journey card ───────────────────────────────────────────────────────

function LookupResult({ code, onArrived }: { code: string; onArrived: (r: ArriveResult, j: JourneyLookupView) => void }) {
  const key = ['lookup', code];
  // Every lookup is audited on the server, so it is not refetched on every live event.
  const q = useQuery({ queryKey: key, queryFn: () => api.lookup(code), retry: false, staleTime: Infinity });
  if (q.isLoading) return <Spinner label="Looking up the code..." />;
  if (q.isError) {
    return (
      <p className="rounded-xl bg-red-bg p-3 font-semibold text-red-ink" role="alert">
        {errorMessage(q.error)}
      </p>
    );
  }
  return <JourneyCard j={q.data!} queryKey={key} onArrived={onArrived} />;
}

export function JourneyCard({ j, queryKey, onArrived }: { j: JourneyLookupView; queryKey: unknown[]; onArrived: (r: ArriveResult, j: JourneyLookupView) => void }) {
  const queryClient = useQueryClient();
  const [closing, setClosing] = useState(false);
  const refresh = (fresh?: Partial<JourneyLookupView>) => {
    if (fresh) queryClient.setQueryData<JourneyLookupView>(queryKey, (old) => (old ? { ...old, ...fresh } : old));
    queryClient.invalidateQueries({ queryKey: INCOMING });
  };
  const arrive = useAction(() => api.arrive(j.id), { invalidate: [INCOMING, ['departments']], success: (r) => `${j.displayName} has arrived: visit ${r.ticket.displayNumber}` });
  const confirm = useAction((item: ReadyCheckItemKind) => api.readyCheck(j.id, { [item]: 'CONFIRMED' }), { success: 'Ready Check updated' });
  const open = j.status === 'ACTIVE' || j.status === 'REFERRED';

  return (
    <div className="space-y-4" data-testid="journey-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-2xl font-black text-ink">{j.displayName}</p>
          <p className="font-heading text-xl tracking-wider text-navy">{j.code}</p>
          <p className="text-sm text-muted">
            Started at {j.startFacility.name} · {clock(j.startedAt)} · {PATHWAY_LABEL[j.arrivalPathway]} · {INSURANCE_LABEL[j.insurance]}
          </p>
        </div>
        <Chip tone={j.status === 'CLOSED' || j.status === 'EXPIRED' ? 'grey' : j.status === 'REFERRED' ? 'navy' : 'green'}>{j.status === 'REFERRED' ? 'Referred' : j.status === 'ACTIVE' ? 'Active' : j.status === 'CLOSED' ? 'Visit complete' : 'Expired'}</Chip>
      </div>

      {j.referral && (
        <div className="rounded-xl bg-sky p-3">
          <p className="font-bold text-navy">
            Referred from {j.referral.from.name} to {j.referral.toDepartment.nameEn}
          </p>
          <p className="text-sm text-ink">
            Sent {clock(j.referral.sentAt)} · Reason: {REFERRAL_REASON_LABEL[j.referral.reasonCategory]}
            {j.referral.arrivedAt ? ` · arrived ${clock(j.referral.arrivedAt)}` : ''}
          </p>
        </div>
      )}

      <div>
        <p className="label">Departments visited</p>
        <ol className="divide-y divide-line rounded-xl border border-line">
          {j.timeline.map((t, i) => (
            <li key={i} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
              <span className="min-w-0">
                <span className="font-bold">{t.nameEn}</span>
                {t.roomName ? ` · ${t.roomName}` : ''} <span className="text-muted">· {t.hospitalName}</span>
              </span>
              <span className="flex shrink-0 items-center gap-2 text-muted">
                {clock(t.joinedAt)}
                {t.finishedAt ? ` - ${clock(t.finishedAt)}` : ''} <TicketStatusChip status={t.status} />
              </span>
            </li>
          ))}
        </ol>
      </div>

      <div>
        <p className="label">Ready Check (tick boxes only)</p>
        <ul className="space-y-1.5">
          {(['ID_SHOWN', 'INSURANCE_CARD_SHOWN', 'REFERRAL_LETTER'] as ReadyCheckItemKind[]).map((item) => {
            const found = j.readyCheck.items.find((i) => i.item === item);
            return (
              <li key={item} className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 font-semibold">
                  {found?.result === 'CONFIRMED' ? <CheckCircle2 size={18} className="text-green-ink" aria-hidden /> : <XCircle size={18} className="text-amber-ink" aria-hidden />}
                  {READY_ITEM_LABEL[item]}: {found ? (found.result === 'CONFIRMED' ? 'shown' : 'missing') : 'not checked'}
                </span>
                {found?.result === 'MISSING' && open && (
                  <button
                    className="btn-secondary py-1 text-sm"
                    disabled={confirm.isPending}
                    onClick={() => confirm.mutate(item, { onSuccess: (r) => refresh({ readyCheck: r.readyCheck }) })}
                  >
                    Mark as shown
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        {!j.atStartFacility && <p className="mt-1 text-xs text-muted">The Ready Check was done at {j.startFacility.name}. Here a missing item can only be marked as shown.</p>}
      </div>

      <div className="flex items-start gap-3 rounded-xl border border-dashed border-line p-3">
        <FileLock2 size={22} className="mt-0.5 shrink-0 text-navy" aria-hidden />
        <div>
          <p className="font-bold text-navy">
            Clinical summary: in e-Ubuzima <Chip tone="grey">Simulated</Chip>
          </p>
          <p className="text-sm text-muted">Umurongo never stores diagnoses, medicines or clinical documents. Open the patient's record in e-Ubuzima.</p>
        </div>
      </div>

      <div className="flex flex-wrap justify-end gap-2">
        {open && (
          <button className="btn-secondary" onClick={() => setClosing(true)}>
            Close visit
          </button>
        )}
        {j.canArrive && (
          <button
            className="btn-navy"
            disabled={arrive.isPending}
            onClick={() =>
              arrive.mutate(undefined, {
                onSuccess: (r) => {
                  refresh({ canArrive: false });
                  onArrived(r, j);
                },
              })
            }
          >
            {arrive.isPending ? <Loader2 size={18} className="animate-spin" /> : <ArrowRightToLine size={18} aria-hidden />} Patient has arrived
          </button>
        )}
      </div>

      <ReasonDialog
        open={closing}
        title={`Close the visit of ${j.displayName}?`}
        intro="Waiting tickets here are cancelled. Not possible while the patient is being served or lab results are being processed."
        confirmLabel="Close visit"
        suggestions={['Patient left before the next step', 'Patient chose another facility', 'Registered twice by mistake']}
        danger
        onClose={() => setClosing(false)}
        onConfirm={async (reason) => {
          await api.completeVisit(j.id, reason);
          refresh({ status: 'CLOSED', canArrive: false });
          queryClient.invalidateQueries({ queryKey: ['departments'] });
        }}
      />
    </div>
  );
}
