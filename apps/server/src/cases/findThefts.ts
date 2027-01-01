import type { AccountFacts, Payment } from '../city/records.ts';
import { isIn, minutesBetween } from '../decisions/accountHistory.ts';
import { taka } from '../decisions/signals.ts';
import { CASH } from '../tracing/fifo.ts';

export interface FoundThefts {
  thefts: Payment[];
  uncertain: string[];
}

const COMPANION_MINUTES = 30;
const SEARCH_HOURS = 12;
const SMALLEST_SUSPICIOUS = 1_000;
const MOST_PARTS = 4;

/**
 * Decides which payments out of an account are the reported theft.
 * Callers often name one payment of several, or none, so the amount and the records fill the gap.
 */
export function findThefts(source: AccountFacts, namedRefs: string[], claimedAmount: number | null, now: string): FoundThefts {
  const named = source.payments.filter((payment) => !isIn(source, payment) && namedRefs.includes(payment.ref));
  const namedTotal = sum(named);
  const candidates = source.payments.filter((payment) => isSuspicious(source, payment, now) && !named.includes(payment));

  if (named.length) {
    if (claimedAmount !== null && claimedAmount <= namedTotal) return { thefts: named, uncertain: [] };
    const close = candidates.filter((payment) => named.some((anchor) => Math.abs(minutesBetween(anchor.at, payment.at)) <= COMPANION_MINUTES));
    if (claimedAmount === null) {
      if (!close.length) return { thefts: named, uncertain: [] };
      return { thefts: inOrder([...named, ...close]), uncertain: [`The caller named ${named[0]!.ref} only. ${refs(close)} left around the same time to a first-time receiver, so we count it too`] };
    }
    const rest = findParts(close, claimedAmount - namedTotal);
    if (rest) return { thefts: inOrder([...named, ...rest]), uncertain: [`The caller named ${named[0]!.ref} only. With ${refs(rest)}, the payments add up to the ${taka(claimedAmount)} they lost`] };
    return { thefts: named, uncertain: [`The caller says ${taka(claimedAmount)}, but only ${taka(namedTotal)} can be found`] };
  }

  if (claimedAmount === null) return { thefts: [], uncertain: ['The caller gave neither a transfer nor an amount'] };
  const parts = findParts(candidates, claimedAmount);
  return parts
    ? { thefts: inOrder(parts), uncertain: [`The caller named no transfer. We found ${refs(parts)} by the amount`] }
    : { thefts: [], uncertain: [`No payment tonight fits the ${taka(claimedAmount)} that the caller reports`] };
}

function isSuspicious(source: AccountFacts, payment: Payment, now: string): boolean {
  return !isIn(source, payment) && payment.to !== CASH && !payment.dealtBefore && payment.amount >= SMALLEST_SUSPICIOUS
    && minutesBetween(payment.at, now) <= SEARCH_HOURS * 60;
}

/** The fewest payments that add up to exactly `total`, or null. */
function findParts(payments: Payment[], total: number): Payment[] | null {
  const search = (from: number, rest: number, size: number): Payment[] | null => {
    if (size === 0) return rest === 0 ? [] : null;
    for (let index = from; index < payments.length; index++) {
      const found = search(index + 1, rest - payments[index]!.amount, size - 1);
      if (found) return [payments[index]!, ...found];
    }
    return null;
  };
  for (let size = 1; size <= Math.min(MOST_PARTS, payments.length); size++) {
    const found = search(0, total, size);
    if (found) return found;
  }
  return null;
}

const sum = (payments: Payment[]) => payments.reduce((total, { amount }) => total + amount, 0);
const refs = (payments: Payment[]) => payments.map(({ ref }) => ref).join(', ');
const inOrder = (payments: Payment[]) => [...payments].sort((a, b) => a.at.localeCompare(b.at));
