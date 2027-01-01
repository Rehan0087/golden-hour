import type { AccountFacts, Payment } from '../city/records.ts';
import { SIGNS } from './config.ts';

/** The middle month's total received, leaving out the current month and empty ones. Null without any history. */
export function usualMonthlyIncome(account: AccountFacts, at: string): number | null {
  const totals = fullMonths(account, at).map((month) => month.in).sort((a, b) => a - b);
  return totals.length ? totals[Math.floor(totals.length / 2)]! : null;
}

/** The largest earlier payment in one direction, or null when the records show none. */
export function largestBefore(account: AccountFacts, direction: 'IN' | 'OUT', at: string): number | null {
  const amounts = account.payments.filter((payment) => payment.at < at && isIn(account, payment) === (direction === 'IN')).map(({ amount }) => amount);
  return amounts.length ? Math.max(...amounts) : null;
}

export function isIn(account: AccountFacts, payment: Payment): boolean {
  return payment.to === account.id;
}

/** A shop with a real past, for which this amount is normal. Being called a business is not enough. */
export function isEstablishedBusiness(account: AccountFacts, amount: number, at: string): boolean {
  const busyMonths = fullMonths(account, at).filter((month) => month.count >= SIGNS.businessMinPaymentsAMonth);
  return account.type === 'BUSINESS' && busyMonths.length >= SIGNS.businessMinMonths && amount <= (usualMonthlyIncome(account, at) ?? 0);
}

export function minutesBetween(earlier: string, later: string): number {
  return (Date.parse(later) - Date.parse(earlier)) / 60_000;
}

function fullMonths(account: AccountFacts, at: string): AccountFacts['monthly'] {
  return account.monthly.filter((month) => month.month < at.slice(0, 7) && month.count > 0);
}
