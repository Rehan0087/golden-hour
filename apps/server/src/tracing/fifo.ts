/**
 * Follows stolen money through accounts. Pure calculation: no requests, no database.
 *
 * Money leaves an account first-in, first-out, with one exception. An account holder also has money of
 * their own, and the records don't say which Taka a payment used. We ask: could they have paid this without
 * the stolen money? If their own money covers the whole payment, it counts as their own. If not, the payment
 * uses tonight's arrivals in the order they came, and only then their own money.
 */

export const CASH = 'CASH';

export interface Movement {
  ref: string;
  at: string;
  amount: number;
  from: string;
  to: string;
}

export interface Ledger {
  accountId: string;
  /** The balance now, after all movements. Null at a bank that doesn't share it. */
  balance: number | null;
  /** Every movement in and out since the first theft, or longer. */
  movements: Movement[];
  /** Stolen money that our own freezes hold here. It can't have left. */
  frozen?: number;
}

/** Stolen amounts by the theft they come from. The key is the theft's transfer id. */
export type ByTheft = Record<string, number>;

export interface Flow extends Movement {
  stolen: number;
  byTheft: ByTheft;
}

export interface Holding {
  accountId: string;
  stolen: number;
  byTheft: ByTheft;
}

export interface Trace {
  /** Movements that carried stolen money, in time order. */
  flows: Flow[];
  /** Where stolen money is now. */
  holdings: Holding[];
  cashedOut: number;
}

interface Lot {
  theft: string | null; // null: not stolen
  amount: number;
}

interface State {
  frozen: number;
  own: number | null;
  arrivals: Lot[];
}

/** When we can't see a balance, a payment this small beside the stolen money is taken to be the holder's own. */
const SMALL_SHARE = 0.05;

export function traceStolenMoney(thefts: Movement[], ledgers: Ledger[]): Trace {
  const theftRefs = new Set(thefts.map((theft) => theft.ref));
  const sinceMs = thefts.reduce((first, theft) => Math.min(first, Date.parse(theft.at)), Infinity);
  const movements = inOrder([...thefts, ...ledgers.flatMap((ledger) => ledger.movements)].filter((movement) => Date.parse(movement.at) >= sinceMs));
  const states = new Map(ledgers.map((ledger) => [ledger.accountId, openingState(ledger, sinceMs)]));
  const flows: Flow[] = [];
  const unopened = new Map<string, Lot[]>();

  for (const movement of movements) {
    const source = states.get(movement.from);
    const taken = source ? takeOut(source, movement.amount) : [{ theft: null, amount: movement.amount }];
    const lots = theftRefs.has(movement.ref) ? [{ theft: movement.ref, amount: movement.amount }] : taken;
    const target = states.get(movement.to);
    if (target) putIn(target, lots);
    else unopened.set(movement.to, [...unopened.get(movement.to) ?? [], ...lots]);
    const byTheft = sumByTheft(lots);
    if (total(byTheft)) flows.push({ ...movement, stolen: total(byTheft), byTheft });
  }

  const cash = unopened.get(CASH) ?? [];
  unopened.delete(CASH);
  const places = [...[...states].map(([accountId, state]) => [accountId, state.arrivals] as const), ...unopened];
  const holdings = places
    .map(([accountId, lots]) => ({ accountId, byTheft: sumByTheft(lots) }))
    .map((place) => ({ ...place, stolen: total(place.byTheft) }))
    .filter((holding) => holding.stolen > 0);
  return { flows, holdings, cashedOut: total(sumByTheft(cash)) };
}

/** Each movement once (both accounts list it), by time. Movements in the same minute keep the order they were given in. */
function inOrder(movements: Movement[]): Movement[] {
  return [...new Map(movements.map((movement) => [movement.ref, movement])).values()]
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function openingState({ accountId, balance, movements, frozen = 0 }: Ledger, sinceMs: number): State {
  if (balance === null) return { frozen, own: null, arrivals: [] };
  const later = [...new Map(movements.map((movement) => [movement.ref, movement])).values()].filter(({ at }) => Date.parse(at) >= sinceMs);
  const change = later.reduce((sum, { to, amount }) => sum + (to === accountId ? amount : -amount), 0);
  return { frozen, own: Math.max(0, balance - change), arrivals: [] };
}

function putIn(state: State, lots: Lot[]): void {
  const holdsStolen = state.arrivals.some((lot) => lot.theft);
  for (const lot of lots) {
    if (lot.theft || holdsStolen) state.arrivals.push({ ...lot });
    else if (state.own !== null) state.own += lot.amount;
  }
}

function takeOut(state: State, amount: number): Lot[] {
  const stolenHeld = state.arrivals.reduce((sum, lot) => sum + (lot.theft ? lot.amount : 0), 0);
  const isOwnMoney = !stolenHeld || (state.own === null ? amount <= stolenHeld * SMALL_SHARE : state.own >= amount);
  if (isOwnMoney) {
    if (state.own !== null) state.own -= amount;
    return [{ theft: null, amount }];
  }
  const taken: Lot[] = [];
  let missing = amount;
  let free = Math.max(0, stolenHeld - state.frozen);
  for (let index = 0; missing > 0 && index < state.arrivals.length;) {
    const lot = state.arrivals[index]!;
    const part = Math.min(lot.amount, missing, lot.theft ? free : Infinity);
    if (!part) {
      index++;
      continue;
    }
    if (lot.theft) free -= part;
    taken.push({ theft: lot.theft, amount: part });
    lot.amount -= part;
    missing -= part;
    if (!lot.amount) state.arrivals.splice(index, 1);
  }
  if (missing) {
    taken.push({ theft: null, amount: missing });
    if (state.own !== null) state.own = Math.max(0, state.own - missing);
  }
  return taken;
}

function sumByTheft(lots: Lot[]): ByTheft {
  const sums: ByTheft = {};
  for (const { theft, amount } of lots) if (theft && amount) sums[theft] = (sums[theft] ?? 0) + amount;
  return sums;
}

function total(byTheft: ByTheft): number {
  return Object.values(byTheft).reduce((sum, amount) => sum + amount, 0);
}
