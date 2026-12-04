// Self check-in from the poster inside a facility: /c/<facility number>. No account, no login.
// Mobile first, Kinyarwanda by default. Asks for a first name, how the patient came, the insurance
// TYPE and which documents they have (yes / no). Never a number, never a photo, nothing medical.
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, CheckCircle2, HandHelping, Loader2 } from 'lucide-react';
import { INSURANCE_TYPES, checkInItems, isValidDisplayName, normalizeRwandaPhone, type ArrivalPathway, type CheckInView, type CheckInVisit, type InsuranceType, type ReadyCheckItemKind } from '@umurongo/shared';
import { ApiError, api } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { useLiveRefetch, useRooms } from '../lib/socket';
import { Field, Spinner } from '../components/ui';
import PatientHeader from './PatientHeader';

type Step = 'welcome' | 'came' | 'code' | 'insurance' | 'name' | 'ready';
const ORDER: Step[] = ['came', 'insurance', 'name', 'ready'];
const savedKey = (code: string) => `umurongo.checkin.${code}`;

/** A check-in waiting for a document survives a reload (this tab only). */
function saved(code: string): string | null {
  try {
    return window.sessionStorage.getItem(savedKey(code));
  } catch {
    return null;
  }
}
function save(code: string, token: string | null) {
  try {
    if (token) window.sessionStorage.setItem(savedKey(code), token);
    else window.sessionStorage.removeItem(savedKey(code));
  } catch {
    // Private mode: a reload starts again.
  }
}

export default function CheckInPage() {
  const { code = '' } = useParams();
  const { t, lang } = useI18n();
  const c = t.checkin;
  const facility = useQuery({ queryKey: ['checkin-facility', code], queryFn: () => api.checkInFacility(code), retry: (n, e) => !(e instanceof ApiError && e.status < 500 && e.status > 0) && n < 3 });

  const [step, setStep] = useState<Step>('welcome');
  const [pathway, setPathway] = useState<ArrivalPathway>('DIRECT');
  const [journeyCode, setJourneyCode] = useState('');
  const [insurance, setInsurance] = useState<InsuranceType | null>(null);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [answers, setAnswers] = useState<Partial<Record<ReadyCheckItemKind, boolean>>>({});
  const [touched, setTouched] = useState(false);
  const [token, setToken] = useState<string | null>(() => saved(code));
  const [visit, setVisit] = useState<CheckInVisit | null>(null);

  const queryClient = useQueryClient();
  const submit = useMutation({
    mutationFn: () => api.startCheckIn(code, { arrivalPathway: pathway, insurance: insurance!, displayName: name.trim(), phone: phone.trim(), language: lang, have: items.filter((i) => answers[i]) }),
    onSuccess: (r) => {
      queryClient.setQueryData(['checkin', r.token], r);
      setToken(r.token);
      save(code, r.token);
    },
  });
  const arrive = useMutation({ mutationFn: () => api.arriveByCode(code, journeyCode), onSuccess: setVisit });
  const items = checkInItems({ arrivalPathway: pathway, insurance: insurance ?? 'NONE' });

  function restart() {
    save(code, null);
    setToken(null);
    setVisit(null);
    setStep('welcome');
    setPathway('DIRECT');
    setInsurance(null);
    setJourneyCode('');
    setName('');
    setPhone('');
    setAnswers({});
    setTouched(false);
    submit.reset();
    arrive.reset();
  }

  if (facility.isLoading) return <Spinner label={t.ticket.loading} />;
  const shell = (children: ReactNode) => (
    <div className="min-h-screen bg-bg pb-10">
      <PatientHeader facility={facility.data?.name ?? ''} />
      <main className="mx-auto flex max-w-md flex-col gap-4 px-4 pt-5">{children}</main>
    </div>
  );
  if (!facility.data) return shell(<Notice text={facility.error instanceof ApiError && facility.error.status === 404 ? c.notFound : c.error} action={t.ticket.retry} onAction={() => facility.refetch()} />);
  if (visit) return shell(<Done visit={visit} onRestart={restart} />);
  if (token) return shell(<Pending token={token} onVisit={setVisit} onRestart={restart} />);
  if (!facility.data.open) return shell(<Notice text={c.closed} action={t.ticket.retry} onAction={() => facility.refetch()} />);

  const index = ORDER.indexOf(step === 'code' ? 'came' : step);
  const back = (to: Step) => (
    <button type="button" className="btn-secondary" onClick={() => setStep(to)}>
      <ArrowLeft size={20} aria-hidden /> {c.back}
    </button>
  );
  const errorText = (e: unknown) => (e instanceof ApiError && e.status === 404 ? c.codeNotFound : e instanceof ApiError && e.status === 409 ? c.closed : c.error);

  return shell(
    <>
      {index >= 0 && (
        <div aria-label={c.step(index + 1, ORDER.length)} role="img" className="flex gap-1.5">
          {ORDER.map((s, i) => (
            <span key={s} className={`h-2 flex-1 rounded-full ${i <= index ? 'bg-green' : 'bg-line'}`} />
          ))}
        </div>
      )}

      {step === 'welcome' && (
        <section className="card p-6 text-center">
          <h1 className="text-3xl font-black text-navy">{c.welcome}</h1>
          <p className="mt-1 font-heading text-xl font-black text-green-ink">{facility.data.name}</p>
          <p className="mt-4 text-lg">{c.intro}</p>
          <button className="btn-primary mt-6 w-full py-4 text-xl" onClick={() => setStep('came')}>
            {c.start} <ArrowRight size={22} aria-hidden />
          </button>
          <p className="mt-4 text-sm text-muted">{c.privacy}</p>
        </section>
      )}

      {step === 'came' && (
        <Card title={c.cameTitle}>
          <Big onClick={() => (setPathway('DIRECT'), setStep('insurance'))}>{c.direct}</Big>
          <Big onClick={() => (setPathway('REFERRED'), setStep('code'))}>{c.referred}</Big>
          {back('welcome')}
        </Card>
      )}

      {step === 'code' && (
        <Card
          title={c.codeTitle}
          onSubmit={(e) => {
            e.preventDefault();
            if (journeyCode.trim().length >= 6) arrive.mutate();
          }}
        >
          <Field label={c.codeTitle} id="code" help={c.codeHelp} error={arrive.isError ? errorText(arrive.error) : null}>
            <input id="code" className="input text-center font-heading text-2xl font-black uppercase tracking-widest" value={journeyCode} onChange={(e) => (setJourneyCode(e.target.value), arrive.reset())} placeholder="UMR-" maxLength={20} autoComplete="off" autoCapitalize="characters" />
          </Field>
          <button type="submit" className="btn-primary w-full" disabled={journeyCode.trim().length < 6 || arrive.isPending}>
            {arrive.isPending && <Loader2 size={20} className="animate-spin" />} {c.useCode}
          </button>
          <button type="button" className="btn-secondary w-full" onClick={() => setStep('insurance')}>
            {c.noCode}
          </button>
          {back('came')}
        </Card>
      )}

      {step === 'insurance' && (
        <Card title={c.insuranceTitle}>
          {INSURANCE_TYPES.map((i) => (
            <Big key={i} onClick={() => (setInsurance(i), setStep('name'))}>
              {c.insurance[i]}
            </Big>
          ))}
          {back('came')}
        </Card>
      )}

      {step === 'name' && (
        <Card
          title={c.nameTitle}
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (isValidDisplayName(name) && (!phone.trim() || normalizeRwandaPhone(phone))) setStep('ready');
          }}
        >
          <Field label={c.name} id="name" error={touched && !isValidDisplayName(name) ? c.nameError : null}>
            <input id="name" className="input text-xl" value={name} onChange={(e) => setName(e.target.value)} maxLength={20} autoComplete="off" />
          </Field>
          <Field label={c.phone} id="phone" help={c.phoneHelp} error={touched && phone.trim() && !normalizeRwandaPhone(phone) ? c.phoneError : null}>
            <input id="phone" className="input text-xl" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={20} autoComplete="off" />
          </Field>
          <button type="submit" className="btn-primary w-full">
            {c.next} <ArrowRight size={20} aria-hidden />
          </button>
          {back('insurance')}
        </Card>
      )}

      {step === 'ready' && (
        <Card title={c.readyTitle}>
          {items.map((i) => (
            <div key={i} role="radiogroup" aria-label={c.items[i]} className="rounded-xl border border-line p-3">
              <p className="mb-2 text-lg font-bold">{c.items[i]}</p>
              <div className="grid grid-cols-2 gap-2">
                {[true, false].map((v) => (
                  <button key={String(v)} type="button" role="radio" aria-checked={answers[i] === v} className={`choice ${answers[i] === v ? (v ? 'choice-on' : 'border-2 border-amber bg-amber-bg text-amber-ink') : ''}`} onClick={() => setAnswers((a) => ({ ...a, [i]: v }))}>
                    {v ? c.have : c.haveNot}
                  </button>
                ))}
              </div>
            </div>
          ))}
          {submit.isError && <p className="rounded-xl bg-red-bg p-3 font-semibold text-red-ink" role="alert">{errorText(submit.error)}</p>}
          <button className="btn-primary w-full py-4 text-lg" disabled={items.some((i) => answers[i] === undefined) || submit.isPending} onClick={() => submit.mutate()}>
            {submit.isPending && <Loader2 size={20} className="animate-spin" />} {c.next}
          </button>
          {back('name')}
        </Card>
      )}
    </>,
  );
}

/** The check-in exists: a document is missing, reception is helping, or the visit has started. */
function Pending({ token, onVisit, onRestart }: { token: string; onVisit: (v: CheckInVisit) => void; onRestart: () => void }) {
  const { t } = useI18n();
  const c = t.checkin;
  const key = ['checkin', token];
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: key, queryFn: () => api.selfCheckIn(token), refetchInterval: 20_000 });
  useRooms([`checkin:${token}`]);
  useLiveRefetch(['checkin:update'], [key]);
  const set = (r: CheckInView) => queryClient.setQueryData(key, r);
  const found = useMutation({ mutationFn: (i: ReadyCheckItemKind) => api.checkInReady(token, [i]), onSuccess: set });
  const help = useMutation({ mutationFn: () => api.checkInHelp(token), onSuccess: set });
  const visit = q.data?.visit;
  useEffect(() => {
    if (visit) onVisit(visit);
  }, [visit, onVisit]);

  if (q.isLoading || visit) return <Spinner label={t.ticket.loading} />;
  if (!q.data || q.data.status === 'EXPIRED') return <Notice text={c.expired} action={c.restart} onAction={onRestart} />;
  const asked = q.data.status === 'HELP_REQUESTED';
  return (
    <Card title={c.missingTitle}>
      <p>{c.missingText}</p>
      {q.data.missing.map((i) => (
        <div key={i} className="rounded-xl border-2 border-amber bg-amber-bg p-4" data-testid="missing-item">
          <p className="text-lg font-black text-amber-ink">{c.items[i]}</p>
          <p className="mt-1">{c.itemHelp[i]}</p>
          <button className="btn-secondary mt-3 w-full" disabled={found.isPending} onClick={() => found.mutate(i)}>
            {c.foundIt}
          </button>
        </div>
      ))}
      {(found.isError || help.isError) && <p className="rounded-xl bg-red-bg p-3 font-semibold text-red-ink" role="alert">{c.error}</p>}
      {asked ? (
        <p className="rounded-xl bg-mint p-4 text-lg font-bold text-green-ink" role="status">
          {c.helpSent}
        </p>
      ) : (
        <button className="btn-primary w-full py-4 text-lg" disabled={help.isPending} onClick={() => help.mutate()}>
          <HandHelping size={22} aria-hidden /> {c.askHelp}
        </button>
      )}
      <button className="btn-secondary w-full" onClick={onRestart}>
        {c.restart}
      </button>
    </Card>
  );
}

function Done({ visit, onRestart }: { visit: CheckInVisit; onRestart: () => void }) {
  const { t, pick } = useI18n();
  const c = t.checkin;
  return (
    <section className="card border-2 border-green p-6 text-center">
      <CheckCircle2 size={52} className="mx-auto text-green-ink" aria-hidden />
      <h1 className="mt-2 text-3xl font-black text-green-ink">{c.readyDone}</h1>
      <p className="mt-4 text-lg font-bold text-muted">{c.yourNumber}</p>
      <p className="ticket-number text-8xl leading-none" data-testid="visit-number">
        {visit.number}
      </p>
      <p className="mt-3 text-xl font-bold text-navy">{pick(visit, 'name')}</p>
      <p className="text-lg">{t.ticket.peopleAhead(visit.ahead)}</p>
      <Link className="btn-primary mt-6 w-full py-4 text-xl" to={`/t/${visit.token}`}>
        {c.follow} <ArrowRight size={22} aria-hidden />
      </Link>
      <button className="btn-secondary mt-3 w-full" onClick={onRestart}>
        {c.another}
      </button>
    </section>
  );
}

function Card({ title, children, onSubmit }: { title: string; children: ReactNode; onSubmit?: (e: FormEvent) => void }) {
  const inner = (
    <>
      <h1 className="text-2xl font-black text-navy">{title}</h1>
      {children}
    </>
  );
  const cls = 'card flex animate-fadein flex-col gap-3 p-5';
  return onSubmit ? (
    <form className={cls} onSubmit={onSubmit} noValidate>
      {inner}
    </form>
  ) : (
    <section className={cls}>{inner}</section>
  );
}

function Big({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button type="button" className="choice min-h-[60px] w-full justify-between px-4 text-left text-lg" onClick={onClick}>
      {children} <ArrowRight size={20} className="shrink-0 text-green-ink" aria-hidden />
    </button>
  );
}

function Notice({ text, action, onAction }: { text: string; action: string; onAction: () => void }) {
  return (
    <section className="card p-6 text-center">
      <p className="text-lg font-semibold">{text}</p>
      <button className="btn-secondary mt-4 w-full" onClick={onAction}>
        {action}
      </button>
    </section>
  );
}
