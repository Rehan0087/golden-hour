import type { AccountFacts, Records } from '../city/records.ts';
import { CASH, traceStolenMoney, type Movement, type Trace } from './fifo.ts';

export interface TraceResult {
  trace: Trace;
  /** Every account that stolen money reached and that we opened. */
  accounts: Map<string, AccountFacts>;
  /** Accounts that received stolen money as an ordinary payment. We don't follow the money out of them. */
  ordinary: Set<string>;
  isComplete: boolean;
}

/** Less than this is not worth following: it is shopping money, and freezing it would mostly hit shops. */
const SMALLEST_TO_FOLLOW = 500;
const MOST_ACCOUNTS = 40;

/**
 * Traces stolen money account by account until every place that holds some has been opened.
 * `isOrdinaryPayment` tells when a receiver looks like an honest shop that was simply paid (CN-03, section 3).
 */
export async function followMoney(
  records: Records, thefts: Movement[], frozenByUs: Map<string, number>, isOrdinaryPayment: (receiver: AccountFacts, payments: Movement[]) => boolean,
): Promise<TraceResult> {
  const accounts = new Map<string, AccountFacts>();
  const ordinary = new Set<string>();
  const missing = new Set<string>();
  for (;;) {
    const ledgers = [...accounts.values()].filter((account) => !ordinary.has(account.id))
      .map((account) => ({ accountId: account.id, balance: account.balance, movements: account.payments, frozen: frozenByUs.get(account.id) }));
    const trace = traceStolenMoney(thefts, ledgers);
    let reopened = false;
    for (const id of [...ordinary]) {
      const account = accounts.get(id)!;
      if (!isOrdinaryPayment(account, trace.flows.filter((flow) => flow.to === id))) {
        ordinary.delete(id);
        reopened = true;
      }
    }
    if (reopened) continue;
    const next = trace.holdings
      .filter(({ accountId, stolen }) => stolen >= SMALLEST_TO_FOLLOW && accountId !== CASH && !accounts.has(accountId) && !missing.has(accountId))
      .map((holding) => holding.accountId);
    if (!next.length || accounts.size >= MOST_ACCOUNTS) return { trace, accounts, ordinary, isComplete: !next.length && !missing.size };
    for (const [index, account] of (await Promise.all(next.map((id) => records.account(id)))).entries()) {
      if (!account) {
        missing.add(next[index]!);
        continue;
      }
      accounts.set(account.id, account);
      if (isOrdinaryPayment(account, trace.flows.filter((flow) => flow.to === account.id))) ordinary.add(account.id);
    }
  }
}
