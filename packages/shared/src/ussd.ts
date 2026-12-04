// The USSD menu, as a pure function of everything the patient typed ("1*201*1*1*Aline*1"), the way
// Africa's Talking sends it. No session storage: every request replays the whole text.
// A wrong choice is ignored and the same screen is shown again, with a short "choose again".
import { en } from './i18n/en';
import { rw } from './i18n/rw';
import { isValidDisplayName } from './phone';
import { INSURANCE_TYPES, type ArrivalPathway, type InsuranceType } from './visit';
import type { Language } from './types';

export const USSD_MAX_LENGTH = 160;

export type UssdScreen = 'MAIN' | 'FACILITY' | 'CAME' | 'INSURANCE' | 'NAME' | 'READY' | 'PAUSE' | 'REFERRAL_CODE' | 'REFERRAL_FACILITY';

export interface UssdCheckIn {
  facilityCode: string;
  arrivalPathway: ArrivalPathway;
  insurance: InsuranceType;
  displayName: string;
  ready: boolean;
}

export type UssdAction =
  | { action: 'CHECK_IN'; checkIn: UssdCheckIn }
  | { action: 'PLACE' }
  | { action: 'PAUSE' }
  | { action: 'RESUME' }
  | { action: 'NEXT' }
  | { action: 'REFERRAL'; code: string; facilityCode: string };

export type UssdStep = { language: Language } & (
  | { type: 'SCREEN'; screen: UssdScreen; invalid: boolean; facilityCode?: string; referred?: boolean; insured?: boolean }
  | ({ type: 'ACTION' } & UssdAction)
);

const FACILITY = /^\d{2,6}$/;

export function parseUssd(text: string): UssdStep {
  const inputs = text === '' ? [] : text.split('*').map((s) => s.trim());
  let language: Language = 'RW';
  let invalid = false;

  /** The next input this screen accepts; inputs it does not accept are skipped (asked again). */
  const take = <T>(accept: (s: string) => T | null): T | null => {
    while (inputs.length) {
      const value = accept(inputs.shift()!);
      if (value !== null) {
        invalid = false;
        return value;
      }
      invalid = true;
    }
    return null;
  };
  const choice = <T>(...options: T[]) => take((s) => (/^\d$/.test(s) ? (options[Number(s) - 1] ?? null) : null));
  const screen = (s: UssdScreen, extra: { facilityCode?: string; referred?: boolean; insured?: boolean } = {}): UssdStep => ({ type: 'SCREEN', screen: s, language, invalid, ...extra });
  const facility = () => take((s) => (FACILITY.test(s) ? s : null));

  const menu = take((s) => {
    if (s === '0') {
      language = language === 'RW' ? 'EN' : 'RW';
      return null;
    }
    return /^[1-5]$/.test(s) ? s : null;
  });
  if (!menu) {
    // Switching the language is not a mistake.
    if (text.endsWith('0')) invalid = false;
    return screen('MAIN');
  }

  if (menu === '2') return { type: 'ACTION', action: 'PLACE', language };
  if (menu === '4') return { type: 'ACTION', action: 'NEXT', language };
  if (menu === '3') {
    const what = choice<'PAUSE' | 'RESUME'>('PAUSE', 'RESUME');
    return what ? { type: 'ACTION', action: what, language } : screen('PAUSE');
  }
  if (menu === '5') {
    const code = take((s) => (s.replace(/[^a-z0-9]/gi, '').length >= 6 ? s : null));
    if (!code) return screen('REFERRAL_CODE');
    const facilityCode = facility();
    return facilityCode ? { type: 'ACTION', action: 'REFERRAL', code, facilityCode, language } : screen('REFERRAL_FACILITY');
  }

  const facilityCode = facility();
  if (!facilityCode) return screen('FACILITY');
  const arrivalPathway = choice<ArrivalPathway>('DIRECT', 'REFERRED');
  if (!arrivalPathway) return screen('CAME', { facilityCode });
  const insurance = choice<InsuranceType>(...INSURANCE_TYPES);
  if (!insurance) return screen('INSURANCE', { facilityCode });
  const displayName = take((s) => (isValidDisplayName(s) ? s : null));
  if (!displayName) return screen('NAME', { facilityCode });
  const ready = choice<'YES' | 'NO'>('YES', 'NO');
  if (!ready) return screen('READY', { facilityCode, referred: arrivalPathway === 'REFERRED', insured: insurance !== 'NONE' });
  return { type: 'ACTION', action: 'CHECK_IN', language, checkIn: { facilityCode, arrivalPathway, insurance, displayName, ready: ready === 'YES' } };
}

/** The words of a menu screen, at most 160 characters (tested). */
export function ussdScreenText(step: Extract<UssdStep, { type: 'SCREEN' }>): string {
  const u = (step.language === 'EN' ? en : rw).ussd;
  const body = step.screen === 'READY' ? u.READY({ insured: !!step.insured, referred: !!step.referred }) : u[step.screen];
  return step.invalid ? `${u.invalid}\n${body}` : body;
}
