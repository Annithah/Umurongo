// What reception has to act on now: self check-ins (QR and USSD), help requests, short breaks and
// patients who missed their calls. Live: every change arrives by itself.
import { useEffect, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BellRing, Megaphone, Send, Undo2 } from 'lucide-react';
import { type ReadyCheckItemKind, type ReadyCheckResult, type ReceptionDeskEntry, type ReceptionDeskView, type SelfCheckInRow } from '@umurongo/shared';
import { api, errorMessage } from '../lib/api';
import { duration, minutesBetween } from '../lib/format';
import { useLiveRefetch } from '../lib/socket';
import { ErrorState, Spinner, useToast } from '../components/ui';
import { Chip } from '../components/StatusChip';
import { ReasonDialog } from './ReasonDialog';
import PauseActions from './PauseActions';
import { useAction, useNow } from './common';
import { READY_ITEM_LABEL } from './labels';

export const DESK_KEY = ['desk'];
const CHANNEL = { DESK: 'Desk', QR: 'QR', USSD: 'USSD' } as const;

export default function ReceptionDesk() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const now = useNow(15_000);
  const q = useQuery({ queryKey: DESK_KEY, queryFn: api.desk, refetchInterval: 60_000 });
  useLiveRefetch(['checkin:update', 'queue:update', 'ticket:update', 'config:changed'], [DESK_KEY]);
  const [helping, setHelping] = useState<SelfCheckInRow | null>(null);
  const set = (v: ReceptionDeskView) => queryClient.setQueryData(DESK_KEY, v);
  const call = useAction(() => api.receptionCall(), { invalidate: [DESK_KEY] });
  const reenter = useAction((id: string) => api.reenter(id), { invalidate: [DESK_KEY], success: (r) => `${r.displayNumber} is back in the line` });

  if (q.isLoading) return <Spinner />;
  if (!q.data) return <ErrorState text={errorMessage(q.error)} onRetry={() => q.refetch()} />;
  const d = q.data;
  const ago = (iso: string) => duration(minutesBetween(iso, new Date(now)));

  return (
    <section className="card p-5" aria-label="Self check-ins" data-testid="reception-desk">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-xl font-black text-navy">
          Self check-ins
          <span className="rounded-full bg-mint px-3 py-0.5 text-base text-green-ink" data-testid="checkin-count">
            {d.waiting.length}
          </span>
        </h2>
        {d.canCall && (
          <button className="btn-navy" disabled={!d.waiting.length || !!d.current || call.isPending} onClick={() => call.mutate(undefined, { onSuccess: set })}>
            <Megaphone size={20} aria-hidden /> Call next
          </button>
        )}
      </div>
      {!d.canCall && d.department && <p className="mt-1 text-sm text-muted">To call patients, this account needs a room in {d.department.nameEn} (Staff accounts).</p>}

      {d.current && <Current t={d.current} next={d.nextDepartment?.nameEn} onDone={set} />}

      {d.waiting.length === 0 ? (
        <p className="mt-3 text-muted">No one is waiting. Patients who scan the poster or dial the USSD code appear here.</p>
      ) : (
        <ol className="mt-3 divide-y divide-line">
          {d.waiting.map((t) => (
            <li key={t.id} className="py-2.5" data-testid="checkin-row">
              <div className="flex items-center gap-3">
                <span className="ticket-number text-2xl">{t.displayNumber}</span>
                <span className="min-w-0 flex-1">
                  <span className="font-bold">{t.displayName}</span>
                  <span className="block text-sm text-muted">waiting {ago(t.joinedAt)}</span>
                </span>
                {t.checkIn && <Chip tone="navy">{CHANNEL[t.checkIn.channel]}</Chip>}
                {t.checkIn && <Chip tone={t.checkIn.missing.length ? 'amber' : 'green'}>{t.checkIn.missing.length ? 'Document missing' : 'Says ready'}</Chip>}
              </div>
              <PauseActions t={t} invalidate={[DESK_KEY]} />
            </li>
          ))}
        </ol>
      )}

      {d.blocked.length > 0 && (
        <Group title="Cannot join yet">
          {d.blocked.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-2 py-2.5" data-testid="blocked-row">
              <span className="min-w-0 flex-1">
                <span className="font-bold">{c.displayName}</span> <span className="text-sm text-muted">{CHANNEL[c.channel]} · {ago(c.createdAt)}</span>
                <span className="block text-sm text-amber-ink">Missing: {c.missing.map((i) => READY_ITEM_LABEL[i].replace(' shown', '')).join(', ')}</span>
              </span>
              {c.status === 'HELP_REQUESTED' && <Chip tone="red">Asks for help</Chip>}
              <button className="btn-secondary btn-sm" onClick={() => setHelping(c)}>
                Let them join
              </button>
            </li>
          ))}
        </Group>
      )}

      {d.pauses.length > 0 && (
        <Group title="Short breaks">
          {d.pauses.map((t) => (
            <li key={t.id} className="py-2.5" data-testid="pause-row">
              <span className="ticket-number text-xl">{t.displayNumber}</span> <span className="font-bold">{t.displayName}</span> <span className="text-sm text-muted">{t.departmentCode}</span>
              {t.pausedAt && <span className="text-sm text-muted"> · away {ago(t.pausedAt)}</span>}
              {t.late && (
                <span className="ml-2">
                  <Chip tone="red">Late</Chip>
                </span>
              )}
              <PauseActions t={t} invalidate={[DESK_KEY]} />
            </li>
          ))}
        </Group>
      )}

      {d.missed.length > 0 && (
        <Group title="Missed their calls">
          {d.missed.map((t) => (
            <li key={t.id} className="flex items-center gap-2 py-2.5" data-testid="missed-row">
              <span className="min-w-0 flex-1">
                <span className="ticket-number text-xl">{t.displayNumber}</span> <span className="font-bold">{t.displayName}</span> <span className="text-sm text-muted">{t.departmentCode}</span>
              </span>
              <button className="btn-secondary btn-sm" disabled={reenter.isPending} onClick={() => reenter.mutate(t.id)}>
                <Undo2 size={16} aria-hidden /> Put back in line
              </button>
            </li>
          ))}
        </Group>
      )}

      <ReasonDialog
        open={!!helping}
        title={`Let ${helping?.displayName ?? ''} join without every document?`}
        intro={<p>Missing: {helping?.missing.map((i) => READY_ITEM_LABEL[i].replace(' shown', '')).join(', ')}. The patient gets a visit number now.</p>}
        confirmLabel="Let them join"
        suggestions={['Document will be brought later', 'Checked at the desk', 'Patient needs care now']}
        onConfirm={async (reason) => {
          set(await api.overrideCheckIn(helping!.id, reason));
          toast(`${helping!.displayName} joined the line`);
        }}
        onClose={() => setHelping(null)}
      />
    </section>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mt-4 border-t border-line pt-3">
      <h3 className="font-black text-navy">{title}</h3>
      <ul className="divide-y divide-line">{children}</ul>
    </div>
  );
}

/** The called patient: look at the documents, tick, and send them on. */
function Current({ t, next, onDone }: { t: ReceptionDeskEntry; next?: string; onDone: (v: ReceptionDeskView) => void }) {
  const items: ReadyCheckItemKind[] = t.checkIn?.items.length ? t.checkIn.items : ['ID_SHOWN', 'INSURANCE_CARD_SHOWN'];
  const [ready, setReady] = useState<Partial<Record<ReadyCheckItemKind, ReadyCheckResult>>>({});
  useEffect(() => setReady({}), [t.id]);
  const send = useAction(() => api.receptionSend(ready), { invalidate: [DESK_KEY], success: `${t.displayNumber} sent to ${next ?? 'the next step'}` });
  const again = useAction(() => api.callAgain(t.id), { success: 'Called again on the TV' });
  return (
    <div className="mt-4 rounded-xl border-2 border-green bg-mint/40 p-4" data-testid="reception-current">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p>
          <span className="ticket-number text-4xl">{t.displayNumber}</span> <span className="text-xl font-black">{t.displayName}</span>
        </p>
        <button className="btn-secondary btn-sm" disabled={again.isPending} onClick={() => again.mutate(undefined)}>
          <BellRing size={16} aria-hidden /> Call again
        </button>
      </div>
      <p className="mt-1 text-sm text-muted">Look at each document and tick. Never type an ID or insurance number.</p>
      <div className="mt-3 space-y-2">
        {items.map((i) => (
          <div key={i} className="grid items-center gap-2 sm:grid-cols-[1fr_auto]" role="radiogroup" aria-label={`Desk check: ${READY_ITEM_LABEL[i]}`}>
            <span className="font-bold">{READY_ITEM_LABEL[i]}</span>
            <span className="grid grid-cols-2 gap-2">
              {(['CONFIRMED', 'MISSING'] as const).map((v) => (
                <button key={v} type="button" role="radio" aria-checked={ready[i] === v} className={`choice min-w-[110px] ${ready[i] === v ? (v === 'CONFIRMED' ? 'choice-on' : 'border-2 border-amber bg-amber-bg text-amber-ink') : 'bg-white'}`} onClick={() => setReady((r) => ({ ...r, [i]: v }))}>
                  {v === 'CONFIRMED' ? 'Shown' : 'Missing'}
                </button>
              ))}
            </span>
          </div>
        ))}
      </div>
      <button className="btn-navy mt-4 w-full" disabled={items.some((i) => !ready[i]) || send.isPending || !next} onClick={() => send.mutate(undefined, { onSuccess: onDone })}>
        <Send size={18} aria-hidden /> {next ? `Send to ${next}` : 'Triage and consultation are closed'}
      </button>
    </div>
  );
}
