// Alerts between roles: the bell with its count, the panel, and quick messages from a fixed list.
// Stored in the database (they survive a reload); read state is per person. Visit numbers only.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, CheckCheck, MessageSquarePlus, Send } from 'lucide-react';
import { STAFF_MESSAGES, STAFF_MESSAGE_NEEDS, staffMessageText, type NotificationKind, type StaffMe, type StaffMessageKind } from '@umurongo/shared';
import { api, errorMessage } from '../lib/api';
import { chime, unlockAudio } from '../lib/chime';
import { clock } from '../lib/format';
import { useLiveRefetch } from '../lib/socket';
import { Dialog, ErrorState, Field, Spinner, useToast } from '../components/ui';
import { useAction } from './common';

const KEY = ['notifications'];

const DOT: Record<NotificationKind, string> = {
  PATIENT_WAITING: 'bg-navy',
  ROOM_ASSIGNED: 'bg-navy',
  PATIENT_SENT: 'bg-navy',
  REFERRAL_SENT: 'bg-navy',
  REFERRAL_ARRIVED: 'bg-navy',
  RESULTS_READY: 'bg-green',
  CHECK_IN: 'bg-green',
  RESUME_REQUESTED: 'bg-green',
  PAUSE_REQUESTED: 'bg-amber',
  STAFF_MESSAGE: 'bg-amber',
  HELP_REQUESTED: 'bg-red',
  CALL_MISSED: 'bg-red',
};

function useAlerts() {
  const q = useQuery({ queryKey: KEY, queryFn: api.notifications, refetchInterval: 60_000 });
  useLiveRefetch(['notification:new'], [KEY]);
  return q;
}

/** Top bar bell. Rings and shows a toast for each new alert meant for this person. */
export function AlertsBell({ me }: { me: StaffMe }) {
  const q = useAlerts();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const seen = useRef<string | null>(null);

  // Browsers allow sound only after a click: the first click anywhere in the app turns it on.
  useEffect(() => {
    const unlock = () => void unlockAudio();
    window.addEventListener('pointerdown', unlock, { once: true });
    return () => window.removeEventListener('pointerdown', unlock);
  }, []);

  useEffect(() => {
    if (!q.data) return;
    const newest = q.data.items[0];
    const last = seen.current;
    seen.current = newest?.at ?? '';
    if (last === null || !newest || newest.read || newest.at <= last) return; // first load, or nothing new
    chime();
    toast(newest.text, 'info');
  }, [q.data, toast]);

  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => !box.current?.contains(e.target as Node) && !(e.target as Element).closest('[role=dialog]') && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', esc);
    };
  }, [open]);

  const unread = q.data?.unread ?? 0;
  return (
    <div className="relative" ref={box}>
      <button className="relative inline-flex h-touch w-touch items-center justify-center rounded-xl text-navy hover:bg-sky" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-label={`Alerts: ${unread} unread`}>
        <Bell size={22} aria-hidden />
        {unread > 0 && (
          <span className="absolute right-0.5 top-0.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-red px-1 text-xs font-bold text-white" data-testid="alert-count">
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </button>
      {open && (
        <div className="absolute right-0 top-12 z-40 w-[min(380px,90vw)]">
          <AlertsPanel me={me} />
        </div>
      )}
    </div>
  );
}

export function AlertsPanel({ me, max = 40 }: { me: StaffMe; max?: number }) {
  const q = useAlerts();
  const queryClient = useQueryClient();
  const [writing, setWriting] = useState(false);
  const read = useAction((id: string | undefined) => api.readNotifications(id), { invalidate: [KEY] });
  const mark = (id?: string) => read.mutate(id, { onSuccess: (r) => queryClient.setQueryData(KEY, r) });
  return (
    <section className="card overflow-hidden bg-white" aria-label="Alerts and notifications" data-testid="alerts-panel">
      <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-2">
        <h2 className="text-lg font-black text-navy">Alerts &amp; notifications</h2>
        <button className="btn-secondary btn-sm" disabled={!q.data?.unread || read.isPending} onClick={() => mark()}>
          <CheckCheck size={16} aria-hidden /> Mark all read
        </button>
      </div>
      {q.isLoading ? (
        <Spinner />
      ) : !q.data ? (
        <ErrorState text={errorMessage(q.error)} onRetry={() => q.refetch()} />
      ) : q.data.items.length === 0 ? (
        <p className="p-4 text-muted">No alerts in the last 24 hours.</p>
      ) : (
        <ul className="max-h-80 divide-y divide-line overflow-y-auto">
          {q.data.items.slice(0, max).map((n) => (
            <li key={n.id}>
              <button className={`flex min-h-touch w-full items-start gap-3 px-4 py-2.5 text-left hover:bg-sky ${n.read ? 'text-muted' : 'bg-mint/40 font-bold text-ink'}`} onClick={() => !n.read && mark(n.id)} aria-label={`${n.text}${n.read ? '' : ' (unread, click to mark as read)'}`}>
                <span className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${n.read ? 'bg-line' : DOT[n.kind]}`} aria-hidden />
                <span className="min-w-0 flex-1">
                  {n.text}
                  <span className="block text-xs font-semibold text-muted">
                    {clock(new Date(n.at))}
                    {n.from ? ` · ${n.from}` : ''}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="border-t border-line p-3">
        <button className="btn-secondary w-full" onClick={() => setWriting(true)}>
          <MessageSquarePlus size={18} aria-hidden /> Quick message
        </button>
      </div>
      <QuickMessage me={me} open={writing} onClose={() => setWriting(false)} />
    </section>
  );
}

/** A fixed list, never free text: nothing medical can be typed. */
function QuickMessage({ me, open, onClose }: { me: StaffMe; open: boolean; onClose: () => void }) {
  const departments = useQuery({ queryKey: ['departments'], queryFn: api.departments, enabled: open });
  const staff = useQuery({ queryKey: ['staff'], queryFn: api.staff, enabled: open });
  const [kind, setKind] = useState<StaffMessageKind>('CALL_AGAIN');
  const [number, setNumber] = useState('');
  const [to, setTo] = useState('');
  const send = useAction(api.sendStaffMessage, { success: (r) => `Sent: ${r.text}` });
  const kinds = STAFF_MESSAGES.filter((k) => STAFF_MESSAGE_NEEDS[k] !== 'ROOM' || me.roomName);
  const needsNumber = STAFF_MESSAGE_NEEDS[kind] === 'NUMBER';
  const ready = !!to && (!needsNumber || /^[1-9]\d{0,3}$/.test(number));

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready) return;
    const [type, id] = to.split(':');
    send.mutate({ kind, visitNumber: needsNumber ? Number(number) : null, ...(type === 'd' ? { toDepartmentId: id } : { toStaffId: id }) }, { onSuccess: () => (setNumber(''), onClose()) });
  }
  return (
    <Dialog open={open} onClose={onClose} title="Quick message">
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-2" role="radiogroup" aria-label="Message">
          {kinds.map((k) => (
            <button key={k} type="button" role="radio" aria-checked={kind === k} className={`choice text-left ${kind === k ? 'choice-on' : ''}`} onClick={() => setKind(k)}>
              {staffMessageText(k, { number: Number(number) || null, room: me.roomName })}
            </button>
          ))}
        </div>
        {needsNumber && (
          <Field label="Visit number" id="m-number">
            <input id="m-number" className="input" inputMode="numeric" value={number} onChange={(e) => setNumber(e.target.value.replace(/\D/g, ''))} maxLength={4} autoComplete="off" />
          </Field>
        )}
        <Field label="To" id="m-to">
          <select id="m-to" className="input" value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">Choose</option>
            <optgroup label="Departments">
              {departments.data?.map((d) => (
                <option key={d.id} value={`d:${d.id}`}>
                  {d.nameEn}
                </option>
              ))}
            </optgroup>
            <optgroup label="People">
              {staff.data
                ?.filter((s) => s.id !== me.id)
                .map((s) => (
                  <option key={s.id} value={`s:${s.id}`}>
                    {s.fullName}
                    {s.roomName ? ` (${s.roomName})` : ''}
                  </option>
                ))}
            </optgroup>
          </select>
        </Field>
        <button className="btn-navy w-full" disabled={!ready || send.isPending}>
          <Send size={18} aria-hidden /> Send message
        </button>
      </form>
    </Dialog>
  );
}
