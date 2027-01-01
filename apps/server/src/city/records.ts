import { SIGNS } from '../decisions/config.ts';
import type { Movement } from '../tracing/fifo.ts';
import type { CityClient } from './cityClient.ts';

export interface CityTransfer {
  ref: string;
  at: string;
  amount: number;
  memo: string;
  from_account: string;
  from_bank: string;
  to_account: string;
  to_bank: string;
}

export interface CityFreeze {
  freeze_id: string;
  account_id: string;
  amount: number;
  kind: 'TEMPORARY' | 'PERMANENT';
  basis: string | null;
  status: 'STARTING' | 'ACTIVE' | 'UNDER_REVIEW' | 'LAPSED' | 'RELEASED';
}

/** As the city sends it. The fields after `monthly` come only from connected banks, except own_freezes. */
export interface CityAccount {
  account_id: string;
  bank: string;
  view: 'FULL' | 'LIMITED';
  type: string;
  opened: string;
  monthly: { month: string; in: number; out: number; count: number }[];
  customer_id?: string;
  owner?: string;
  phone?: string;
  sim_changed?: string | null;
  balance?: number;
  freezes?: CityFreeze[];
  own_freezes?: CityFreeze[];
}

export interface CityAccountTransfer {
  ref: string;
  at: string;
  dir: 'IN' | 'OUT';
  amount: number;
  other_bank: string;
  other?: string;
  memo?: string;
  dealt_before?: boolean;
}

export interface Payment extends Movement {
  memo: string;
  /** Had these two accounts dealt with each other before the night of this payment? */
  dealtBefore: boolean;
}

/** What the bank records say about one account at one moment. */
export interface AccountFacts {
  id: string;
  bank: string;
  isLimited: boolean;
  type: string;
  opened: string;
  monthly: CityAccount['monthly'];
  customerId: string | null;
  owner: string | null;
  phone: string | null;
  simChanged: string | null;
  balance: number | null;
  freezes: CityFreeze[];
  /** Oldest first. A limited account shows tonight's payments only. */
  payments: Payment[];
}

const BANKS: Record<string, string> = { BC: 'BCB', DW: 'DOEL', NB: 'NEON', OH: 'OHB', SK: 'SKY' };

/** An account's id starts with its bank's letters. */
export function bankOf(accountId: string): string {
  return BANKS[accountId.slice(0, 2)] ?? '';
}

/** Reads bank records in one run. `priority` lets urgent cases pass others in the queue. */
export class Records {
  private readonly city: CityClient;
  private readonly runId: string;
  private priority: number;
  /** A transfer never changes, so one lookup is enough. Can be shared across looks in the same run. */
  private readonly transfers: Map<string, Promise<CityTransfer | null>>;

  constructor(city: CityClient, runId: string, priority = 0, transfers = new Map<string, Promise<CityTransfer | null>>()) {
    this.city = city;
    this.runId = runId;
    this.priority = priority;
    this.transfers = transfers;
  }

  raisePriority(priority: number): void {
    if (priority > this.priority) this.priority = priority;
  }

  /** Null when the id doesn't exist, which is common: callers mistype. Transient failures are not kept in cache. */
  transfer(ref: string): Promise<CityTransfer | null> {
    let found = this.transfers.get(ref);
    if (!found) {
      found = this.city.transfer(this.runId, ref, this.priority).catch((error) => {
        this.transfers.delete(ref);
        throw error;
      });
      this.transfers.set(ref, found);
    }
    return found;
  }

  async account(id: string): Promise<AccountFacts | null> {
    const [account, listed] = await Promise.all([
      this.city.account(this.runId, id, this.priority), this.city.accountTransfers(this.runId, id, this.priority)]);
    if (!account || !listed) return null;
    const payments = await Promise.all(listed.reverse().map((entry) => this.toPayment(id, entry)));
    return {
      id, bank: account.bank, isLimited: account.view === 'LIMITED', type: account.type, opened: account.opened, monthly: account.monthly,
      customerId: account.customer_id ?? null, owner: account.owner ?? null, phone: account.phone ?? null,
      simChanged: account.sim_changed ?? null, balance: account.balance ?? null,
      freezes: account.freezes ?? account.own_freezes ?? [],
      payments: account.view === 'LIMITED' ? payments : markKnownPartners(id, payments),
    };
  }

  /** A bank that isn't connected hides the other account in its list, but the transfer itself shows it. */
  private async toPayment(accountId: string, entry: CityAccountTransfer): Promise<Payment> {
    let { other, memo } = entry;
    if (other === undefined) {
      const transfer = entry.other_bank === 'CASH' ? null : await this.transfer(entry.ref);
      other = transfer ? (entry.dir === 'IN' ? transfer.from_account : transfer.to_account) : entry.other_bank;
      memo = transfer?.memo;
    }
    const [from, to] = entry.dir === 'IN' ? [other, accountId] : [accountId, other];
    return { ref: entry.ref, at: entry.at, amount: entry.amount, from, to, memo: memo ?? '', dealtBefore: entry.dealt_before ?? false };
  }
}

/** A thief often takes money in several payments, so an earlier payment of the same night doesn't count as an acquaintance. */
function markKnownPartners(accountId: string, payments: Payment[]): Payment[] {
  const firstDealing = new Map<string, number>();
  return payments.map((payment) => {
    const partner = payment.from === accountId ? payment.to : payment.from;
    const at = Date.parse(payment.at), first = firstDealing.get(partner);
    if (first === undefined) firstDealing.set(partner, at);
    const dealtBefore = payment.dealtBefore || (first !== undefined && at - first > SIGNS.sameNightMinutes * 60_000);
    return { ...payment, dealtBefore };
  });
}
