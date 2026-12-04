// Staff-screen labels for fixed lists (English: staff screens are English only).
import type { ArrivalPathway, InsuranceType, ReadyCheckItemKind, ReferralReason } from '@umurongo/shared';

export const INSURANCE_LABEL: Record<InsuranceType, string> = {
  MUTUELLE: 'Mutuelle de Sante',
  RAMA: 'RAMA / RSSB',
  MMI: 'MMI',
  PRIVATE: 'Private insurance',
  NONE: 'No insurance',
};

export const PATHWAY_LABEL: Record<ArrivalPathway, string> = {
  DIRECT: 'Came directly',
  REFERRED: 'Referred',
};

export const READY_ITEM_LABEL: Record<ReadyCheckItemKind, string> = {
  ID_SHOWN: 'ID shown',
  INSURANCE_CARD_SHOWN: 'Insurance card shown',
  REFERRAL_LETTER: 'Referral letter',
};

export const REFERRAL_REASON_LABEL: Record<ReferralReason, string> = {
  SPECIALIST_CONSULTATION: 'Specialist consultation',
  LAB_TEST: 'Lab test',
  IMAGING: 'Imaging',
  MATERNITY: 'Maternity',
  OTHER: 'Other',
};
