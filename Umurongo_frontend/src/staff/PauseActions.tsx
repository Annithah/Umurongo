// Confirm or refuse what a patient asked: a short break, or coming back into the line.
import type { QueueEntry } from '@umurongo/shared';
import { api } from '../lib/api';
import { useAction } from './common';

export default function PauseActions({ t, invalidate }: { t: QueueEntry; invalidate: string[][] }) {
  const pausing = t.pauseState === 'PAUSE_REQUESTED';
  const answer = useAction((confirm: boolean) => api.answerPause(t.id, confirm), {
    invalidate,
    success: (r) => (r.status === 'PAUSED' ? `${t.displayNumber} is on a short break` : `${t.displayNumber} is in the line`),
  });
  if (!pausing && t.pauseState !== 'RESUME_REQUESTED') return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <span className="text-sm font-bold text-amber-ink">{pausing ? 'Asks for a short break' : 'Is back'}</span>
      <button className="btn-navy btn-sm" disabled={answer.isPending} onClick={() => answer.mutate(true)}>
        {pausing ? 'Confirm break' : 'Back in line'}
      </button>
      <button className="btn-secondary btn-sm" disabled={answer.isPending} onClick={() => answer.mutate(false)}>
        {pausing ? 'Refuse' : 'Not here yet'}
      </button>
    </div>
  );
}
