// A basic phone for testing USSD without a short code: dial, read the menu, answer with the keys.
// It posts exactly what a USSD gateway posts to the real API. Labelled "Simulated" on purpose.
import { useState, type FormEvent } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Delete, Loader2, Phone, PhoneOff } from 'lucide-react';
import { normalizeRwandaPhone } from '@umurongo/shared';
import { api } from '../lib/api';
import { Field, Spinner } from '../components/ui';

const KEYS = [['1', ''], ['2', 'abc'], ['3', 'def'], ['4', 'ghi'], ['5', 'jkl'], ['6', 'mno'], ['7', 'pqrs'], ['8', 'tuv'], ['9', 'wxyz'], ['*', ''], ['0', ''], ['#', '']];

export default function UssdPhone() {
  const info = useQuery({ queryKey: ['ussd-info'], queryFn: api.ussdInfo, retry: false });
  const [phone, setPhone] = useState('0788 555 101');
  const [input, setInput] = useState('');
  /** null: not in a session. Otherwise everything answered so far. */
  const [answers, setAnswers] = useState<string[] | null>(null);
  const [sessionId, setSessionId] = useState('');
  const [screen, setScreen] = useState('');
  const [ended, setEnded] = useState(false);
  const validPhone = normalizeRwandaPhone(phone);

  const send = useMutation({
    mutationFn: ({ list, session }: { list: string[]; session: string }) => api.ussd({ sessionId: session, serviceCode: info.data!.code, phoneNumber: validPhone!, text: list.join('*') }),
    onSuccess: (reply, { list }) => {
      setAnswers(list);
      setScreen(reply.slice(4));
      setEnded(reply.startsWith('END'));
      setInput('');
    },
    onError: () => {
      setScreen('Connection problem or invalid MMI code.');
      setEnded(true);
    },
  });

  function submit(e?: FormEvent) {
    e?.preventDefault();
    if (send.isPending || !validPhone) return;
    if (answers === null) {
      if (input.trim().toUpperCase() !== info.data!.code) {
        setScreen('Connection problem or invalid MMI code.');
        setEnded(true);
        setAnswers([]);
        return;
      }
      const session = `sim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setSessionId(session);
      send.mutate({ list: [], session });
    } else if (ended) hangUp();
    else if (input.trim()) send.mutate({ list: [...answers, input.trim()], session: sessionId });
  }
  function hangUp() {
    setAnswers(null);
    setScreen('');
    setEnded(false);
    setInput('');
  }

  if (info.isLoading) return <Spinner />;
  if (!info.data) return <p className="p-10 text-center text-muted">The USSD simulator is off on this server.</p>;
  const inSession = answers !== null;

  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col items-center gap-4 px-4 py-5">
      <p className="rounded-full bg-amber-bg px-4 py-1.5 text-sm font-bold text-amber-ink">Simulated USSD · real check-in, test data only</p>
      <div className="w-full rounded-[36px] border-8 border-ink bg-ink p-3">
        <form onSubmit={submit} className="flex h-72 flex-col rounded-2xl bg-mint p-4">
          <div className="flex justify-between text-xs font-bold text-muted">
            <span>MTN RW</span>
            <span>{validPhone ?? 'No SIM'}</span>
          </div>
          <div className="flex-1 overflow-y-auto pt-2" aria-live="polite" data-testid="ussd-screen">
            {send.isPending ? (
              <p className="flex items-center gap-2 pt-12 font-bold">
                <Loader2 className="animate-spin" size={20} /> USSD code running...
              </p>
            ) : inSession ? (
              <p className="whitespace-pre-line text-[17px] font-semibold leading-snug text-ink">{screen}</p>
            ) : (
              <p className="pt-10 text-center text-muted">
                Dial <button type="button" className="min-h-touch px-1 font-black text-navy underline" onClick={() => setInput(info.data.code)}>{info.data.code}</button> and press the green key.
              </p>
            )}
          </div>
          {!ended && (
            <input
              className="w-full border-b-2 border-ink bg-transparent py-1 text-center font-heading text-2xl font-black outline-none"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              aria-label={inSession ? 'Answer' : 'Number to dial'}
              maxLength={30}
              autoComplete="off"
            />
          )}
        </form>

        <div className="mt-3 grid grid-cols-3 gap-2">
          <button className="btn bg-green-ink text-white" onClick={() => submit()} disabled={send.isPending || !validPhone || (inSession && !ended && !input.trim())}>
            <Phone size={20} aria-hidden /> {inSession ? (ended ? 'OK' : 'Send') : 'Dial'}
          </button>
          <button className="btn bg-grey-bg text-ink" onClick={() => setInput((v) => v.slice(0, -1))} aria-label="Delete">
            <Delete size={20} aria-hidden />
          </button>
          <button className="btn bg-red text-white" onClick={hangUp} aria-label="Hang up">
            <PhoneOff size={20} aria-hidden />
          </button>
          {KEYS.map(([k, letters]) => (
            <button key={k} className="flex h-14 flex-col items-center justify-center rounded-xl bg-grey-bg font-heading text-2xl font-black leading-none text-ink active:bg-line" onClick={() => !ended && setInput((v) => v + k)} aria-label={`Key ${k}`}>
              {k}
              <span className="mt-0.5 h-3 text-[11px] font-bold text-muted">{letters}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="w-full">
        <Field label="Phone number of this SIM" id="sim" error={validPhone ? null : 'Rwandan mobile number, e.g. 0788 123 456'} help="Use an invented number. Type names with your keyboard.">
          <input id="sim" className="input" inputMode="tel" value={phone} disabled={inSession} onChange={(e) => setPhone(e.target.value)} />
        </Field>
      </div>
    </main>
  );
}
