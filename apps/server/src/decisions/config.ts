/**
 * Every number behind a decision, in one place.
 *
 * Weights are added up and turned into an estimate between 0 and 1. They are our judgement, set by reading the
 * banks' own guidance (CN-03, BC-C08 and the "ordinary activity" tables). They are not measured probabilities.
 * As CN-03 says, no single sign proves anything: no weight alone is enough to freeze.
 */
export const WEIGHTS = {
  // About the claim
  START: -1.5,
  OWNER_REPORTS: 1.2,
  NEW_RECIPIENT: 0.9,
  KNOWN_RECIPIENT: -2.2,
  UNUSUAL_AMOUNT: 0.7,
  LOSS_EXPLAINED: 0.5,
  PURCHASE_DISPUTE: -4,
  TRADE_MEMO_TO_BUSINESS: -1,
  AMOUNT_CONTRADICTED: -0.8,
  FILE_CONTRADICTS_RECORDS: -1.2,
  FILE_MATCHES_RECORDS: 0.4,
  NOT_CALLERS_TRANSFER: -1.5,
  MANIPULATIVE_TEXT: -1,

  // About the account that holds the money
  FAST_PASS_THROUGH: 1.4,
  FAR_ABOVE_OWN_HISTORY: 1,
  SEVERAL_NEW_SENDERS: 1,
  SEVERAL_VICTIMS: 1.5,
  RECENT_SIM_CHANGE: 0.4,
  SHARED_PHONE: 0.4,
  ESTABLISHED_BUSINESS: -2.5,
  AGENT: -1.5,
  SENDER_PAID_BEFORE: -2,
} as const;

/** About a frozen amount that its owner wants back. Positive means that it looks honest. */
export const RELEASE_WEIGHTS = {
  START: -0.5,
  SENDER_PAYS_REGULARLY: 2.5,
  SENDER_IS_NEW: -1,
  FITS_OWN_HISTORY: 0.7,
  ABOVE_OWN_HISTORY: -0.7,
  NAMED_SOURCE_DIFFERS: -1.5,
  FILE_MATCHES_RECORDS: 0.4,
  FILE_CONTRADICTS_RECORDS: -1.2,
  MANIPULATIVE_TEXT: -1,
  AMBIGUOUS_PROVENANCE: -1.5,
  REPORTED_AS_STOLEN: -3,
} as const;

/** How much a wrong freeze hurts, per Taka, beside 1 for a Taka that escapes. A temporary one ends by itself. */
export const HARM_OF_WRONG_FREEZE = { PERMANENT: 1.2, TEMPORARY: 0.6 } as const;

export const ESCAPE_CHANCE = {
  USUAL: 0.7,
  /** The account has passed stolen money on already, or is a wallet, where cash leaves sooner (CN-03, 1.3). */
  HIGH: 0.9,
} as const;

/** Estimates above this, but too low to freeze, mean: keep watching. */
export const WATCH_FROM = 0.3;
export const RELEASE_FROM = 0.65;

export const SIGNS = {
  /** Payments this close together belong to the same night. They don't make two accounts old acquaintances. */
  sameNightMinutes: 12 * 60,
  passThroughMinutes: 60,
  passThroughShare: 0.8,
  farAboveHistory: 1.5,
  largeNewPayment: 3_000,
  simChangeHours: 72,
  businessMinMonths: 3,
  businessMinPaymentsAMonth: 5,
  regularPayments: 2,
} as const;
