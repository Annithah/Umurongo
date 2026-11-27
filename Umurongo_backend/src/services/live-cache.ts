// A tiny shared cache for the live views that many screens ask for at the same moment.
//
// Why: when a line moves, every open patient page of that department, every TV and every staff
// screen refetches within ~150 ms. Without sharing, 128 OPD pages meant 128 identical computations
// of the OPD line and staff counts, which exhausted the database pool (see PERFORMANCE.md).
//
// Rules:
//   - Callers asking for the same key while a computation is running, or up to TTL_MS after it,
//     share its result.
//   - Every live event (emit.* in realtime.ts) clears the whole cache BEFORE clients are told, so a
//     screen that refetches because of an event never gets data from before that event.
//   - Changes that do not emit an event (none in the app; e.g. manual SQL) show within TTL_MS.
//   - Off in tests, which change the database directly between requests.
//   - Per process: fine for the single API instance of pilot 1 (like the rate limiter).
import { isTest } from '../env';

const TTL_MS = 2000;
const cache = new Map<string, { at: number; value: Promise<unknown> }>();
let enabled = !isTest;

export function setLiveCacheEnabled(on: boolean) {
  enabled = on;
  cache.clear();
}

/** Called by every live event: the next read computes fresh data. */
export function invalidateLive() {
  cache.clear();
}

export function shared<T>(key: string, load: () => Promise<T>): Promise<T> {
  if (!enabled) return load();
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.value as Promise<T>;
  const value = load();
  const entry = { at: now, value };
  cache.set(key, entry);
  // A failed computation is not shared with later callers.
  value.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  if (cache.size > 500) for (const [k, v] of cache) if (now - v.at >= TTL_MS) cache.delete(k);
  return value;
}
