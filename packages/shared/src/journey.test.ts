import { describe, expect, it } from 'vitest';
import {
  InvalidTransitionError,
  JOURNEY_CODE_ALPHABET,
  JOURNEY_VALIDITY_DAYS,
  SAMPLE_JOURNEY_CODE,
  canTransitionReferral,
  generateJourneyCode,
  isJourneyExpired,
  isJourneyOpen,
  isValidJourneyCode,
  journeyCheckChar,
  journeyExpiry,
  normalizeJourneyCode,
  placeReferredPatient,
  readyCheckChange,
  readyCheckStatus,
  referralTransition,
} from './journey';
import type { QueueTicket } from './queue';
import { REFERRAL_STATUSES, type ReferralStatus } from './types';

/** Deterministic byte source so the tests never depend on chance. */
function seededBytes(seed: number) {
  let s = seed >>> 0;
  return (n: number) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      out[i] = s >>> 24;
    }
    return out;
  };
}

const CODE_RE = /^UMR-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{3}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{3}$/;
const body = (code: string) => code.slice(4).replace('-', '');
const fromBody = (b: string) => `UMR-${b.slice(0, 3)}-${b.slice(3)}`;

/** 200 codes from a fixed seed, plus a few hand-picked edge cases (all the same character, etc.). */
const SAMPLES: string[] = (() => {
  const next = seededBytes(26112026);
  const codes = Array.from({ length: 200 }, () => generateJourneyCode(next));
  for (const data of ['22222', 'ZZZZZ', '2Z2Z2', 'ABCDE', '98765']) codes.push(fromBody(data + journeyCheckChar(data)));
  return codes;
})();

describe('journey code', () => {
  it('has the format UMR-XXX-XXX without 0, O, 1 or I', () => {
    expect(JOURNEY_CODE_ALPHABET).toHaveLength(32);
    expect(JOURNEY_CODE_ALPHABET).not.toMatch(/[0O1I]/);
    for (const code of SAMPLES) expect(code).toMatch(CODE_RE);
    expect(generateJourneyCode()).toMatch(CODE_RE); // the real crypto source works too
  });

  it('generates codes that pass validation', () => {
    for (const code of SAMPLES) expect(isValidJourneyCode(code), code).toBe(true);
    expect(isValidJourneyCode(SAMPLE_JOURNEY_CODE)).toBe(true);
  });

  it('gives different codes from different random bytes', () => {
    expect(new Set(SAMPLES).size).toBeGreaterThan(195);
  });

  it('catches every single wrong character, at every position', () => {
    let tried = 0;
    for (const code of SAMPLES) {
      const b = body(code);
      for (let pos = 0; pos < 6; pos++) {
        for (const c of JOURNEY_CODE_ALPHABET) {
          if (c === b[pos]) continue;
          const typo = fromBody(b.slice(0, pos) + c + b.slice(pos + 1));
          expect(isValidJourneyCode(typo), `${code} -> ${typo}`).toBe(false);
          tried++;
        }
      }
    }
    expect(tried).toBe(SAMPLES.length * 6 * 31);
  });

  it('catches every swap of two different characters, neighbours or not', () => {
    let tried = 0;
    for (const code of SAMPLES) {
      const b = [...body(code)];
      for (let i = 0; i < 6; i++) {
        for (let j = i + 1; j < 6; j++) {
          if (b[i] === b[j]) continue; // swapping equal characters changes nothing
          const s = [...b];
          [s[i], s[j]] = [s[j], s[i]];
          expect(isValidJourneyCode(fromBody(s.join(''))), `${code} swap ${i},${j}`).toBe(false);
          tried++;
        }
      }
    }
    expect(tried).toBeGreaterThan(SAMPLES.length * 10);
  });

  it('normalizes what staff type or scan', () => {
    const code = SAMPLE_JOURNEY_CODE;
    const b = body(code);
    for (const typed of [code, code.toLowerCase(), `umr ${b.slice(0, 3)} ${b.slice(3)}`, b, b.toLowerCase(), `UMR${b}`, ` ${code} `, `UMR--${b}`]) {
      expect(normalizeJourneyCode(typed), typed).toBe(code);
      expect(isValidJourneyCode(typed), typed).toBe(true);
    }
  });

  it('rejects input that cannot be a code', () => {
    for (const bad of ['', 'UMR', 'UMR-4K7-92', 'UMR-4K7-92SH', 'UMR-4K0-92S', 'UMR-4KO-92S', 'UMR-4K1-92S', 'UMR-4KI-92S', 'ABC-4K7-92S', '4K7-92S!']) {
      expect(normalizeJourneyCode(bad), bad).toBeNull();
      expect(isValidJourneyCode(bad), bad).toBe(false);
    }
  });

  it('refuses bad data for the check character', () => {
    expect(() => journeyCheckChar('4K79')).toThrow();
    expect(() => journeyCheckChar('4K79O')).toThrow();
  });
});

describe('journey expiry', () => {
  const last = new Date('2026-12-01T08:00:00Z');

  it('expires 14 days after the last activity by default', () => {
    expect(JOURNEY_VALIDITY_DAYS).toBe(14);
    expect(journeyExpiry(last).toISOString()).toBe('2026-12-15T08:00:00.000Z');
    expect(journeyExpiry('2026-12-01T08:00:00Z', 3).toISOString()).toBe('2026-12-04T08:00:00.000Z');
  });

  it('rejects a validity that is not a whole number of days', () => {
    expect(() => journeyExpiry(last, 0)).toThrow();
    expect(() => journeyExpiry(last, 1.5)).toThrow();
  });

  it('is expired from the expiry moment on', () => {
    const exp = journeyExpiry(last);
    expect(isJourneyExpired(exp, new Date(exp.getTime() - 1))).toBe(false);
    expect(isJourneyExpired(exp, exp)).toBe(true);
  });

  it('is open only when ACTIVE or REFERRED and not expired', () => {
    const exp = journeyExpiry(last);
    const before = new Date('2026-12-02T00:00:00Z');
    expect(isJourneyOpen('ACTIVE', exp, before)).toBe(true);
    expect(isJourneyOpen('REFERRED', exp, before)).toBe(true);
    expect(isJourneyOpen('CLOSED', exp, before)).toBe(false);
    expect(isJourneyOpen('EXPIRED', exp, before)).toBe(false);
    expect(isJourneyOpen('ACTIVE', exp, new Date('2026-12-16T00:00:00Z'))).toBe(false);
  });
});

describe('referral state machine', () => {
  it('allows SENT -> ARRIVED, EXPIRED or CANCELLED', () => {
    for (const to of ['ARRIVED', 'EXPIRED', 'CANCELLED'] as const) {
      expect(canTransitionReferral('SENT', to)).toBe(true);
      expect(referralTransition('SENT', to)).toBe(to);
    }
  });

  it('throws on every other move', () => {
    const allowed = new Set(['SENT>ARRIVED', 'SENT>EXPIRED', 'SENT>CANCELLED']);
    for (const from of REFERRAL_STATUSES) {
      for (const to of REFERRAL_STATUSES) {
        if (allowed.has(`${from}>${to}`)) continue;
        expect(canTransitionReferral(from, to)).toBe(false);
        expect(() => referralTransition(from as ReferralStatus, to as ReferralStatus)).toThrow(InvalidTransitionError);
      }
    }
  });
});

describe('Ready Check', () => {
  it('is COMPLETE when ID and insurance card are confirmed (no referral yet)', () => {
    expect(
      readyCheckStatus([
        { item: 'ID_SHOWN', result: 'CONFIRMED' },
        { item: 'INSURANCE_CARD_SHOWN', result: 'CONFIRMED' },
      ]),
    ).toEqual({ status: 'COMPLETE', missing: [] });
  });

  it('lists missing items, and an item never ticked counts as missing', () => {
    expect(readyCheckStatus([{ item: 'ID_SHOWN', result: 'MISSING' }])).toEqual({
      status: 'INCOMPLETE',
      missing: ['ID_SHOWN', 'INSURANCE_CARD_SHOWN'],
    });
    expect(readyCheckStatus([])).toEqual({ status: 'INCOMPLETE', missing: ['ID_SHOWN', 'INSURANCE_CARD_SHOWN'] });
  });

  it('expects the referral letter once the journey has a referral', () => {
    const items = [
      { item: 'ID_SHOWN', result: 'CONFIRMED' },
      { item: 'INSURANCE_CARD_SHOWN', result: 'CONFIRMED' },
    ] as const;
    expect(readyCheckStatus([...items], { hasReferral: true })).toEqual({ status: 'INCOMPLETE', missing: ['REFERRAL_LETTER'] });
    expect(readyCheckStatus([...items, { item: 'REFERRAL_LETTER', result: 'CONFIRMED' }], { hasReferral: true }).status).toBe('COMPLETE');
  });

  it('uses the latest result when an item appears twice', () => {
    expect(
      readyCheckStatus([
        { item: 'ID_SHOWN', result: 'MISSING' },
        { item: 'INSURANCE_CARD_SHOWN', result: 'CONFIRMED' },
        { item: 'ID_SHOWN', result: 'CONFIRMED' },
      ]).status,
    ).toBe('COMPLETE');
  });

  it('allows any change at the facility where the journey started', () => {
    expect(readyCheckChange({ atStartFacility: true, previous: null, next: 'MISSING' })).toBe('ALLOWED');
    expect(readyCheckChange({ atStartFacility: true, previous: 'CONFIRMED', next: 'MISSING' })).toBe('ALLOWED');
    expect(readyCheckChange({ atStartFacility: true, previous: 'MISSING', next: 'CONFIRMED' })).toBe('ALLOWED');
  });

  it('allows only MISSING -> CONFIRMED at a receiving facility', () => {
    expect(readyCheckChange({ atStartFacility: false, previous: 'MISSING', next: 'CONFIRMED' })).toBe('ALLOWED');
    expect(readyCheckChange({ atStartFacility: false, previous: 'CONFIRMED', next: 'MISSING' })).toBe('REFUSED');
    expect(readyCheckChange({ atStartFacility: false, previous: null, next: 'CONFIRMED' })).toBe('REFUSED');
    expect(readyCheckChange({ atStartFacility: false, previous: null, next: 'MISSING' })).toBe('REFUSED');
  });

  it('treats sending the same result again as unchanged, at any facility', () => {
    expect(readyCheckChange({ atStartFacility: false, previous: 'CONFIRMED', next: 'CONFIRMED' })).toBe('UNCHANGED');
    expect(readyCheckChange({ atStartFacility: true, previous: 'MISSING', next: 'MISSING' })).toBe('UNCHANGED');
  });
});

describe('placeReferredPatient', () => {
  const t0 = new Date('2026-12-16T07:00:00Z').getTime();
  const MIN = 60_000;
  const queue: QueueTicket[] = [
    { id: 'e1', priority: 'EMERGENCY', status: 'CHECKED_IN', sortKey: t0 + 20 * MIN },
    { id: 'p1', priority: 'PRIORITY', status: 'CHECKED_IN', sortKey: t0 + 5 * MIN },
    { id: 'p2', priority: 'PRIORITY', status: 'WAITING', sortKey: t0 + 15 * MIN },
    { id: 'n1', priority: 'NORMAL', status: 'CHECKED_IN', sortKey: t0 },
    { id: 'n2', priority: 'NORMAL', status: 'CHECKED_IN', sortKey: t0 + 10 * MIN },
    { id: 'n3', priority: 'NORMAL', status: 'IN_CONSULTATION', sortKey: t0 - 30 * MIN }, // not waiting
  ];
  const arrivedAt = new Date(t0 + 30 * MIN);

  it('NONE (default): joins by arrival time with their own priority', () => {
    const placed = placeReferredPatient(queue, { id: 'r', priority: 'NORMAL', arrivedAt });
    expect(placed).toEqual({ priority: 'NORMAL', sortKey: arrivedAt.getTime(), ahead: 5 });
  });

  it('PRIORITY: a normal patient goes behind the PRIORITY tickets already waiting', () => {
    const placed = placeReferredPatient(queue, { id: 'r', priority: 'NORMAL', arrivedAt }, { referralPriority: 'PRIORITY' });
    expect(placed).toEqual({ priority: 'PRIORITY', sortKey: arrivedAt.getTime(), ahead: 3 });
  });

  it('PRIORITY never lowers an emergency', () => {
    const placed = placeReferredPatient(queue, { id: 'r', priority: 'EMERGENCY', arrivedAt }, { referralPriority: 'PRIORITY' });
    expect(placed.priority).toBe('EMERGENCY');
    expect(placed.ahead).toBe(1);
  });

  it('works on an empty queue and ignores an old copy of the same ticket', () => {
    expect(placeReferredPatient([], { id: 'r', priority: 'NORMAL', arrivedAt }).ahead).toBe(0);
    const withCopy = [...queue, { id: 'r', priority: 'EMERGENCY' as const, status: 'CHECKED_IN' as const, sortKey: 0 }];
    expect(placeReferredPatient(withCopy, { id: 'r', priority: 'NORMAL', arrivedAt }).ahead).toBe(5);
  });
});
