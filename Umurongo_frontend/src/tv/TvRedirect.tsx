import { useQuery } from '@tanstack/react-query';
import { Link, Navigate } from 'react-router-dom';
import { MonitorPlay } from 'lucide-react';
import { api } from '../lib/api';
import { Spinner } from '../components/ui';

/** /tv opens the facility's TV page: straight away with one facility, else a choice (set once per TV). */
export default function TvRedirect() {
  const { data, isError } = useQuery({ queryKey: ['hospitals'], queryFn: api.hospitals });
  if (isError) return <p className="p-10 text-center text-xl text-muted">Cannot reach the server. Retrying...</p>;
  if (!data) return <Spinner />;
  if (!data.length) return <p className="p-10 text-center text-xl text-muted">No facility is set up yet.</p>;
  if (data.length === 1) return <Navigate to={`/tv/${data[0].id}`} replace />;
  return (
    <main className="mx-auto flex min-h-screen max-w-xl flex-col justify-center gap-6 p-8">
      <h1 className="text-3xl font-black text-navy">Which facility is this screen in?</h1>
      <ul className="grid gap-3">
        {data.map((h) => (
          <li key={h.id}>
            <Link to={`/tv/${h.id}`} className="btn-secondary w-full justify-start text-xl">
              <MonitorPlay size={24} aria-hidden /> {h.name}
            </Link>
          </li>
        ))}
      </ul>
    </main>
  );
}
