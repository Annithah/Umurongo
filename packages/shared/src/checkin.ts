// Self check-in rules (QR poster inside the facility, or USSD). Readiness is what the patient says
// they have with them: yes or no, never a number or a photo. Reception looks at the documents later.
import type { ReadyCheckItemKind } from './types';
import type { ArrivalPathway, InsuranceType } from './visit';

/** Rule: a check-in not completed in 30 minutes expires. */
export const CHECK_IN_MINUTES = 30;

export function checkInExpiry(now: Date): Date {
  return new Date(now.getTime() + CHECK_IN_MINUTES * 60_000);
}

/** Documents this patient needs: ID always, insurance card if insured, referral letter if referred. */
export function checkInItems(p: { arrivalPathway: ArrivalPathway; insurance: InsuranceType }): ReadyCheckItemKind[] {
  const items: ReadyCheckItemKind[] = ['ID_SHOWN'];
  if (p.insurance !== 'NONE') items.push('INSURANCE_CARD_SHOWN');
  if (p.arrivalPathway === 'REFERRED') items.push('REFERRAL_LETTER');
  return items;
}

/** Rule: an item counts as missing unless the patient said they have it. Missing anything: cannot join yet. */
export function missingCheckInItems(p: { arrivalPathway: ArrivalPathway; insurance: InsuranceType }, have: readonly ReadyCheckItemKind[]): ReadyCheckItemKind[] {
  return checkInItems(p).filter((i) => !have.includes(i));
}
