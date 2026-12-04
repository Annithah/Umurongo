// Pause / resume and missed calls. Pure rules; clinical priority is never changed by any of them.
import type { TicketStatus } from './types';

export const PAUSE_STATES = ['NONE', 'PAUSE_REQUESTED', 'PAUSED', 'RESUME_REQUESTED'] as const;
export type PauseState = (typeof PAUSE_STATES)[number];
export type PauseRequest = 'PAUSE' | 'RESUME';

/**
 * While a pause is only requested the patient keeps their place. Once staff confirm, the ticket is
 * PAUSED and "Call next" skips it. "Nagarutse" asks to resume; staff confirm, and the patient joins
 * the END of the current waiting list.
 */
export function pauseStateOf(t: { status: TicketStatus; pauseRequest?: PauseRequest | null }): PauseState {
  if (t.status === 'PAUSED') return t.pauseRequest === 'RESUME' ? 'RESUME_REQUESTED' : 'PAUSED';
  if ((t.status === 'CHECKED_IN' || t.status === 'WAITING') && t.pauseRequest === 'PAUSE') return 'PAUSE_REQUESTED';
  return 'NONE';
}

/** What a patient may ask now. */
export function canRequest(t: { status: TicketStatus; pauseRequest?: PauseRequest | null }, request: PauseRequest, pauseAllowed: boolean): boolean {
  const state = pauseStateOf(t);
  if (request === 'PAUSE') return pauseAllowed && state === 'NONE' && (t.status === 'CHECKED_IN' || t.status === 'WAITING');
  return state === 'PAUSED';
}

const over = (since: Date | string, minutes: number, now: Date) => now.getTime() - new Date(since).getTime() >= minutes * 60_000;

/** Rule: a called patient not started within the department's responseMinutes missed the call. */
export function isCallMissed(calledAt: Date | string, responseMinutes: number, now: Date): boolean {
  return over(calledAt, responseMinutes, now);
}

/** Rule: a pause longer than maxPauseMinutes is shown as late to staff. The patient can still come back (end of the line). */
export function isPauseOver(pausedAt: Date | string, maxPauseMinutes: number, now: Date): boolean {
  return over(pausedAt, maxPauseMinutes, now);
}

/** Rule: each missed call sends the patient to the end of the line; at maxMisses they leave the line. */
export function missedOutcome(missCount: number, maxMisses: number): { missCount: number; outcome: 'END_OF_LINE' | 'OUT_OF_LINE' } {
  const next = missCount + 1;
  return { missCount: next, outcome: next >= maxMisses ? 'OUT_OF_LINE' : 'END_OF_LINE' };
}
