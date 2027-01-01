import type { AccountFacts, CityFreeze, Payment } from '../city/records.ts';
import { isIn, largestBefore } from './accountHistory.ts';
import { RELEASE_WEIGHTS, SIGNS } from './config.ts';
import { signal, taka, type Signal } from './signals.ts';

/** A payment counts as the same kind when its amount is this close. */
const SIMILAR = 0.3;

/** The payment that was most likely frozen: the latest one of exactly this amount, or else the latest that is large enough. */
export function findFrozenPayment(account: AccountFacts, freeze: CityFreeze): Payment | null {
  const incoming = account.payments.filter((payment) => isIn(account, payment));
  return incoming.findLast(({ amount }) => amount === freeze.amount) ?? incoming.findLast(({ amount }) => amount >= freeze.amount) ?? null;
}

/** Does the frozen money look honest? Owning the account is no reason at all (BC-M04, 2.2). */
export function scoreRelease(account: AccountFacts, payment: Payment, claim: { text: string }, isReportedStolen: boolean): Signal[] {
  const add = (code: keyof typeof RELEASE_WEIGHTS, text: string) => signals.push(signal(RELEASE_WEIGHTS, code, text));
  const signals: Signal[] = [signal(RELEASE_WEIGHTS, 'START', 'A bank froze this for a reason, so the records must speak for it')];
  const before = account.payments.filter((earlier) => isIn(account, earlier) && earlier.at < payment.at);
  const regular = before.filter((earlier) => earlier.from === payment.from && Math.abs(earlier.amount - payment.amount) <= payment.amount * SIMILAR);

  if (regular.length >= SIGNS.regularPayments) {
    add('SENDER_PAYS_REGULARLY', `${payment.from} paid about ${taka(payment.amount)} ${regular.length} times before${regular.at(-1)!.memo ? `, noted "${regular.at(-1)!.memo}"` : ''}`);
  } else if (!before.some((earlier) => earlier.from === payment.from)) {
    add('SENDER_IS_NEW', `${payment.from} had never paid this account before ${payment.ref}`);
  }

  const usualSalary = before.filter((earlier) => /salary|beton|বেতন/i.test(earlier.memo));
  if (/salary|beton|বেতন/i.test(claim.text) && usualSalary.length && !usualSalary.some((earlier) => earlier.from === payment.from)) {
    add('NAMED_SOURCE_DIFFERS', `The caller says it is pay, but their pay came from ${usualSalary.at(-1)!.from} (${taka(usualSalary.at(-1)!.amount)}), not from ${payment.from}`);
  }

  const largest = largestBefore(account, 'IN', payment.at);
  if (largest !== null && payment.amount <= largest) add('FITS_OWN_HISTORY', `The account has received ${taka(largest)} at once before`);
  else add('ABOVE_OWN_HISTORY', `The account had never received this much at once before${largest === null ? '' : ` (largest: ${taka(largest)})`}`);

  if (isReportedStolen) add('REPORTED_AS_STOLEN', 'This money was traced from a theft that its owner reported tonight');
  return signals;
}
