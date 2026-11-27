// The shared live-view cache: one computation for screens asking at once, cleared by every event.
import { afterEach, describe, expect, it } from 'vitest';
import { invalidateLive, setLiveCacheEnabled, shared } from '../src/services/live-cache';
import { emit } from '../src/realtime';

describe('live cache', () => {
  afterEach(() => setLiveCacheEnabled(false));

  it('shares one computation between callers asking at the same moment', async () => {
    setLiveCacheEnabled(true);
    let runs = 0;
    const load = async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 20));
      return { line: ['OPD-020', 'OPD-021'] };
    };
    const results = await Promise.all(Array.from({ length: 128 }, () => shared('line:opd', load)));
    expect(runs).toBe(1);
    expect(new Set(results).size).toBe(1);
  });

  it('computes again after any live event, so a refetch never sees data from before it', async () => {
    setLiveCacheEnabled(true);
    let value = 1;
    const load = async () => value;
    expect(await shared('k', load)).toBe(1);
    value = 2;
    expect(await shared('k', load)).toBe(1); // within the window, no event: shared
    emit.queueUpdated('dh-demo', 'dept-opd'); // no socket server in tests, but the cache is cleared
    expect(await shared('k', load)).toBe(2);
    value = 3;
    invalidateLive();
    expect(await shared('k', load)).toBe(3);
  });

  it('does not keep a failed computation', async () => {
    setLiveCacheEnabled(true);
    let fail = true;
    const load = async () => {
      if (fail) throw new Error('db down');
      return 'ok';
    };
    await expect(shared('x', load)).rejects.toThrow('db down');
    fail = false;
    expect(await shared('x', load)).toBe('ok');
  });

  it('is off in tests unless switched on', async () => {
    let runs = 0;
    await shared('y', async () => runs++);
    await shared('y', async () => runs++);
    expect(runs).toBe(2);
  });
});
