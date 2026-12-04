import { describe, expect, it } from 'vitest';
import { checkInItems, missingCheckInItems } from './checkin';
import { canRequest, isCallMissed, missedOutcome, pauseStateOf } from './pause';
import { roomLabel } from './rooms';
import { USSD_MAX_LENGTH, parseUssd, ussdScreenText } from './ussd';
import { en } from './i18n/en';
import { rw } from './i18n/rw';
import { TICKET_STATUSES } from './types';

describe('self check-in', () => {
  it('asks for an insurance card only when insured, and a letter only when referred', () => {
    expect(checkInItems({ arrivalPathway: 'DIRECT', insurance: 'NONE' })).toEqual(['ID_SHOWN']);
    expect(checkInItems({ arrivalPathway: 'REFERRED', insurance: 'RAMA' })).toEqual(['ID_SHOWN', 'INSURANCE_CARD_SHOWN', 'REFERRAL_LETTER']);
    expect(missingCheckInItems({ arrivalPathway: 'DIRECT', insurance: 'MMI' }, ['ID_SHOWN'])).toEqual(['INSURANCE_CARD_SHOWN']);
  });
});

describe('pause and missed calls', () => {
  it('follows PAUSE_REQUESTED -> PAUSED -> RESUME_REQUESTED', () => {
    expect(pauseStateOf({ status: 'CHECKED_IN', pauseRequest: 'PAUSE' })).toBe('PAUSE_REQUESTED');
    expect(pauseStateOf({ status: 'PAUSED' })).toBe('PAUSED');
    expect(pauseStateOf({ status: 'PAUSED', pauseRequest: 'RESUME' })).toBe('RESUME_REQUESTED');
    expect(pauseStateOf({ status: 'CALLED', pauseRequest: 'PAUSE' })).toBe('NONE');
    expect(canRequest({ status: 'CHECKED_IN' }, 'PAUSE', false)).toBe(false);
    expect(canRequest({ status: 'CALLED' }, 'PAUSE', true)).toBe(false);
  });
  it('misses a call after responseMinutes and leaves the line at maxMisses', () => {
    const at = new Date('2026-12-04T08:00:00Z');
    expect(isCallMissed(at, 10, new Date('2026-12-04T08:09:59Z'))).toBe(false);
    expect(isCallMissed(at, 10, new Date('2026-12-04T08:10:00Z'))).toBe(true);
    expect(missedOutcome(0, 2)).toEqual({ missCount: 1, outcome: 'END_OF_LINE' });
    expect(missedOutcome(1, 2)).toEqual({ missCount: 2, outcome: 'OUT_OF_LINE' });
  });
});

describe('room names for patients', () => {
  it('uses the Kinyarwanda name, or turns "Room 8" into "Icyumba 8"', () => {
    expect(roomLabel({ name: 'Room 8' }, 'RW')).toBe('Icyumba 8');
    expect(roomLabel({ name: 'Room 8' }, 'EN')).toBe('Room 8');
    expect(roomLabel({ name: 'Lab counter 1', nameRw: 'Laboratwari 1' }, 'RW')).toBe('Laboratwari 1');
  });
});

describe('USSD', () => {
  it('walks the whole check-in', () => {
    const screens = ['', '1', '1*201', '1*201*1', '1*201*1*1', '1*201*1*1*Aline'].map((t) => parseUssd(t)).map((s) => (s.type === 'SCREEN' ? s.screen : s.action));
    expect(screens).toEqual(['MAIN', 'FACILITY', 'CAME', 'INSURANCE', 'NAME', 'READY']);
    expect(parseUssd('1*201*2*5*Aline*2')).toMatchObject({ type: 'ACTION', language: 'RW', checkIn: { facilityCode: '201', arrivalPathway: 'REFERRED', insurance: 'NONE', displayName: 'Aline', ready: false } });
  });
  it('switches to English with 0, and asks again after a wrong choice', () => {
    expect(parseUssd('0')).toMatchObject({ screen: 'MAIN', language: 'EN', invalid: false });
    expect(parseUssd('0*2')).toMatchObject({ action: 'PLACE', language: 'EN' });
    expect(parseUssd('9')).toMatchObject({ screen: 'MAIN', invalid: true });
    expect(parseUssd('1*201*7')).toMatchObject({ screen: 'CAME', invalid: true });
    expect(parseUssd('1*201*7*1')).toMatchObject({ screen: 'INSURANCE', invalid: false });
    expect(parseUssd('3*2')).toMatchObject({ action: 'RESUME' });
    expect(parseUssd('5*UMR-4K7-92S*201')).toMatchObject({ action: 'REFERRAL', code: 'UMR-4K7-92S', facilityCode: '201' });
  });
  it('every screen and answer fits 160 characters, even at its longest', () => {
    const dept = 'D'.repeat(36);
    for (const [language, d] of [['EN', en], ['RW', rw]] as const) {
      for (const screen of ['MAIN', 'FACILITY', 'CAME', 'INSURANCE', 'NAME', 'READY', 'PAUSE', 'REFERRAL_CODE', 'REFERRAL_FACILITY'] as const) {
        const text = ussdScreenText({ type: 'SCREEN', language, screen, invalid: true, referred: true, insured: true });
        expect(text.length, text).toBeLessThanOrEqual(USSD_MAX_LENGTH);
      }
      const u = d.ussd;
      const wait = [d.sms.waitMinutes(999), d.sms.waitNoStaff].sort((a, b) => b.length - a.length)[0];
      const answers = [u.checkedIn('999', 999, dept), u.needHelp, u.place('999', 999, dept, wait), u.noVisit, u.nextPlace(dept, 'L'.repeat(80)), u.pauseAsked, u.resumeAsked, u.pauseNotPossible, u.facilityNotFound, u.codeNotFound, u.closed, u.error];
      for (const s of TICKET_STATUSES) answers.push(u.status('999', d.ticket.status[s], 'L'.repeat(80)));
      for (const a of answers) expect(a.length, a).toBeLessThanOrEqual(USSD_MAX_LENGTH);
    }
  });
});
