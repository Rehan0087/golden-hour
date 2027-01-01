import type { AccountFacts, Payment } from '../city/records.ts';
import type { FileReading, MessageReading } from '../reading/readingTypes.ts';
import type { Flow } from '../tracing/fifo.ts';
import { isEstablishedBusiness, isIn, largestBefore, minutesBetween, usualMonthlyIncome } from './accountHistory.ts';
import { SIGNS, WEIGHTS } from './config.ts';
import { signal, taka, type Signal } from './signals.ts';

export interface Claim {
  reading: Pick<MessageReading, 'lossKind' | 'givesOrders' | 'amount'>;
  callerOwnsSource: boolean;
  /** A relative or friend reports for the owner. Anyone may do that (CN-02, 2.2). */
  isForSomeoneElse: boolean;
  /** Receipts, SMS photos and police reports. They are claims too, so they are compared with the records. */
  files: Pick<FileReading, 'kind' | 'amount' | 'transferIds'>[];
}

/** Was this payment really a theft? `source` is the account it left, `receiver` the one it reached first. */
export function scoreClaim(claim: Claim, theft: Payment, claimedTotal: number, source: AccountFacts, receiver: AccountFacts): Signal[] {
  const add = (code: keyof typeof WEIGHTS, text: string) => signals.push(signal(WEIGHTS, code, text));
  const signals: Signal[] = [signal(WEIGHTS, 'START', 'Most payments are honest, so doubt comes first')];
  const { lossKind, givesOrders, amount } = claim.reading;

  if (claim.callerOwnsSource) add('OWNER_REPORTS', `The caller owns ${source.id}, and ${taka(theft.amount)} really left it (${theft.ref})`);
  else if (!claim.isForSomeoneElse) add('NOT_CALLERS_TRANSFER', `The caller says it is their money, but ${theft.ref} left ${source.id}, which isn't theirs`);

  const earlier = source.payments.filter((payment) => minutesBetween(payment.at, theft.at) > SIGNS.sameNightMinutes && (payment.to === theft.to || payment.from === theft.to));
  if (earlier.length) add('KNOWN_RECIPIENT', `${source.id} and ${theft.to} dealt with each other ${earlier.length} times before`);
  else if (theft.dealtBefore) add('KNOWN_RECIPIENT', `${source.id} and ${theft.to} dealt with each other before`);
  else add('NEW_RECIPIENT', `${source.id} had never paid ${theft.to} before`);

  const largest = largestBefore(source, 'OUT', theft.at);
  if (largest !== null && theft.amount > largest) add('UNUSUAL_AMOUNT', `It is the largest payment ${source.id} has made in our records (before: ${taka(largest)})`);

  if (lossKind === 'PURCHASE_DISPUTE') add('PURCHASE_DISPUTE', 'The message describes a quarrel over goods or delivery, which is not theft');
  else if (lossKind === 'TRICKED' || lossKind === 'TAKEN') {
    add('LOSS_EXPLAINED', lossKind === 'TRICKED' ? 'The message describes how the owner was tricked' : 'The message says the money left without permission');
  }
  if (theft.memo && isEstablishedBusiness(receiver, theft.amount, theft.at)) add('TRADE_MEMO_TO_BUSINESS', `The payment to this business carried the note "${theft.memo}"`);
  if (amount !== null && amount !== claimedTotal) add('AMOUNT_CONTRADICTED', `The caller says ${taka(amount)}, but the records show ${taka(claimedTotal)}`);
  for (const file of claim.files.filter((entry) => entry.transferIds.includes(theft.ref) && entry.amount !== null)) {
    const name = file.kind.toLowerCase().replace('_', ' ');
    if (file.amount === theft.amount || file.amount === claimedTotal) add('FILE_MATCHES_RECORDS', `The caller's ${name} agrees with the records on ${theft.ref}`);
    else add('FILE_CONTRADICTS_RECORDS', `The caller's ${name} says ${taka(file.amount!)} for ${theft.ref}, but the records show ${taka(theft.amount)}`);
  }
  if (givesOrders) add('MANIPULATIVE_TEXT', 'The message tries to give orders to the system or poses as an authority');
  return signals;
}

export interface HoldingContext {
  /** Stolen money that came in, in time order. */
  arrivals: Flow[];
  now: string;
  /** Other cases in this run whose stolen money reached this account. */
  otherVictims: number;
  /** Other accounts in this trace with the same registered phone. */
  samePhone: string[];
}

/** Is this account part of the crime, or an honest receiver? */
export function scoreHolding(account: AccountFacts, { arrivals, now, otherVictims, samePhone }: HoldingContext): Signal[] {
  const signals: Signal[] = [];
  const add = (code: keyof typeof WEIGHTS, text: string) => signals.push(signal(WEIGHTS, code, text));
  const first = arrivals[0];
  if (!first) return signals;
  const received = arrivals.reduce((sum, arrival) => sum + arrival.amount, 0);

  const passed = passedOnQuickly(account, now);
  if (passed) add('FAST_PASS_THROUGH', `After ${taka(passed.in)} arrived, ${taka(passed.out)} left ${account.id} within ${passed.minutes} minutes`);

  const usual = usualMonthlyIncome(account, now);
  if (usual === null || received > usual * SIGNS.farAboveHistory) {
    add('FAR_ABOVE_OWN_HISTORY', `${taka(received)} came in tonight; ${usual === null ? 'the account has no earlier history' : `a whole month usually brings ${taka(usual)}`}`);
  }

  const traced = new Set(arrivals.map((arrival) => arrival.ref));
  const strangers = new Set(tonight(account, now).filter((payment) => isIn(account, payment) && !payment.dealtBefore && !traced.has(payment.ref)
    && payment.amount >= SIGNS.largeNewPayment).map((payment) => payment.from));
  if (strangers.size) add('SEVERAL_NEW_SENDERS', `${strangers.size} more first-time sender(s) paid large amounts into it tonight`);

  if (otherVictims) add('SEVERAL_VICTIMS', `Money from ${otherVictims} other reported theft(s) reached it too`);
  if (account.simChanged && minutesBetween(account.simChanged, now) <= SIGNS.simChangeHours * 60) add('RECENT_SIM_CHANGE', 'Its SIM was changed in the last 72 hours. Alone, that means little');
  if (samePhone.length) add('SHARED_PHONE', `It shares a phone number with ${samePhone.join(', ')}. Alone, that means little`);

  if (isEstablishedBusiness(account, received, now)) add('ESTABLISHED_BUSINESS', `A business since ${account.opened} with steady months; ${taka(received)} fits its usual ${taka(usual ?? 0)} a month`);
  if (account.type === 'AGENT') add('AGENT', 'An agent takes and pays out strangers\' money all day (DW-M02, section 3)');
  const known = account.payments.find((payment) => traced.has(payment.ref) && payment.dealtBefore);
  if (known) add('SENDER_PAID_BEFORE', `${known.from} had dealt with this account before tonight`);
  return signals;
}

/** The clearest case tonight of money coming in and most of it leaving soon after. */
function passedOnQuickly(account: AccountFacts, now: string): { in: number; out: number; minutes: number } | null {
  const recent = tonight(account, now);
  const incoming = recent.filter((payment) => isIn(account, payment) && !payment.dealtBefore && payment.amount >= SIGNS.largeNewPayment)
    .sort((a, b) => b.amount - a.amount);
  for (const arrival of incoming) {
    const leaving = recent.filter((payment) => {
      const minutes = minutesBetween(arrival.at, payment.at);
      return !isIn(account, payment) && minutes >= 0 && minutes <= SIGNS.passThroughMinutes;
    });
    const out = leaving.reduce((sum, payment) => sum + payment.amount, 0);
    if (out >= arrival.amount * SIGNS.passThroughShare) return { in: arrival.amount, out, minutes: Math.max(1, Math.round(minutesBetween(arrival.at, leaving.at(-1)!.at))) };
  }
  return null;
}

function tonight(account: AccountFacts, now: string): Payment[] {
  return account.payments.filter((payment) => minutesBetween(payment.at, now) <= SIGNS.sameNightMinutes);
}
