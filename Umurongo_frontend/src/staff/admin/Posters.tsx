// Admin: the printable A4 poster of this facility (QR self check-in, USSD for basic phones).
// Patients read it, so the words are Kinyarwanda first (from the i18n files), English below.
import { useQuery } from '@tanstack/react-query';
import { Printer } from 'lucide-react';
import { en, rw, type PosterView } from '@umurongo/shared';
import { api, errorMessage } from '../../lib/api';
import QrCode from '../../components/QrCode';
import { ErrorState, Printable, Spinner } from '../../components/ui';
import { PageHeader } from '../common';

export default function Posters() {
  const q = useQuery({ queryKey: ['poster'], queryFn: api.poster });
  return (
    <>
      <PageHeader
        title="Check-in poster"
        subtitle="Print on A4 and put it inside the facility, near the entrance. Patients scan it to check in on their phone."
        actions={
          <button className="btn-primary" disabled={!q.data} onClick={() => window.print()}>
            <Printer size={18} aria-hidden /> Print poster
          </button>
        }
      />
      {q.isLoading ? (
        <Spinner />
      ) : q.isError || !q.data ? (
        <ErrorState text={errorMessage(q.error)} onRetry={() => q.refetch()} />
      ) : (
        <>
          <div className="card mx-auto max-w-[210mm] p-[12mm]" data-testid="poster">
            <Poster p={q.data} />
          </div>
          <Printable a4>
            <Poster p={q.data} />
          </Printable>
        </>
      )}
    </>
  );
}

function Poster({ p }: { p: PosterView }) {
  return (
    <div className="flex flex-col items-center text-center text-ink" lang="rw">
      <p className="font-heading text-2xl font-black text-green-ink">Umurongo</p>
      <p className="font-heading text-3xl font-black text-navy">{p.name}</p>
      <h2 className="mt-4 font-heading text-4xl font-black leading-tight">{rw.poster.title}</h2>
      <p className="text-lg text-muted" lang="en">
        {en.poster.title}
      </p>
      <div className="my-5 rounded-card border-4 border-green p-3">
        <QrCode value={p.checkInUrl} size={330} label={`QR code: ${p.checkInUrl}`} />
      </div>
      <ol className="w-full space-y-3 text-left">
        {rw.poster.steps.map((s, i) => (
          <li key={s} className="flex items-start gap-4">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-mint font-heading text-2xl font-black text-green-ink">{i + 1}</span>
            <span>
              <span className="block text-xl font-bold leading-snug">{s}</span>
              <span className="text-muted" lang="en">
                {en.poster.steps[i]}
              </span>
            </span>
          </li>
        ))}
      </ol>
      <div className="mt-5 w-full rounded-card bg-sky p-4">
        <p className="text-lg font-bold text-navy">{rw.poster.noInternet}</p>
        <p className="font-heading text-2xl font-black">{rw.poster.ussd(p.ussdCode, p.shortCode)}</p>
        <p className="text-muted" lang="en">
          {en.poster.ussd(p.ussdCode, p.shortCode)}
        </p>
      </div>
      <p className="mt-3 text-sm text-muted">{p.checkInUrl}</p>
      <p className="mt-1 font-bold">{rw.poster.help}</p>
    </div>
  );
}
