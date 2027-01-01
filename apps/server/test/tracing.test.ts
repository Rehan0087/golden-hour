import assert from 'node:assert/strict';
import { test } from 'node:test';
import { traceStolenMoney, type Ledger, type Movement } from '../src/tracing/fifo.ts';

let count = 0;
const at = (minute: number) => `2027-01-01T23:${String(minute).padStart(2, '0')}:00+06:00`;
const move = (minute: number, from: string, to: string, amount: number): Movement => ({ ref: `TX-${++count}`, at: at(minute), amount, from, to });
/** Builds each account's view of the same movements, as the banks would show it. */
const ledgers = (movements: Movement[], opening: Record<string, number | null>): Ledger[] => Object.entries(opening).map(([accountId, own]) => {
  const mine = movements.filter((movement) => movement.from === accountId || movement.to === accountId);
  const balance = own === null ? null : mine.reduce((sum, { to, amount }) => sum + (to === accountId ? amount : -amount), own);
  return { accountId, balance, movements: mine };
});
const held = (trace: ReturnType<typeof traceStolenMoney>) => Object.fromEntries(trace.holdings.map(({ accountId, stolen }) => [accountId, stolen]));

test('a split is followed in full, and the holder\'s own money is not blamed', () => {
  const theft = move(1, 'VICTIM', 'A', 85_000);
  const all = [theft, move(4, 'A', 'B', 50_000), move(5, 'A', 'C', 35_000), move(9, 'X', 'A', 150), move(30, 'A', 'SHOP', 100), move(31, 'B', 'SHOP', 300)];
  const trace = traceStolenMoney([theft], ledgers(all, { A: 4_300, B: 8_000, C: 2_000 }));
  assert.deepEqual(held(trace), { B: 50_000, C: 35_000 });
});

test('money that merges again is added up, and cash is counted as gone', () => {
  const first = move(1, 'VICTIM', 'A', 25_000), second = move(2, 'VICTIM', 'B', 25_000);
  const all = [first, second, move(4, 'A', 'C', 25_000), move(5, 'B', 'C', 25_000), move(40, 'C', 'CASH', 50_000)];
  const before = traceStolenMoney([first, second], ledgers(all.slice(0, 4), { A: 0, B: 0, C: 900 }));
  assert.deepEqual(held(before), { C: 50_000 });
  assert.deepEqual(before.holdings[0]!.byTheft, { [first.ref]: 25_000, [second.ref]: 25_000 });
  const after = traceStolenMoney([first, second], ledgers(all, { A: 0, B: 0, C: 900 }));
  assert.deepEqual([held(after), after.cashedOut], [{}, 50_000]);
});

test('first in, first out: earlier clean arrivals leave before later stolen ones', () => {
  const one = move(1, 'V1', 'A', 10_000), clean = move(2, 'FRIEND', 'A', 4_000), two = move(3, 'V2', 'A', 20_000);
  const all = [one, clean, two, move(4, 'A', 'B', 15_000)];
  const trace = traceStolenMoney([one, two], ledgers(all, { A: 0, B: 0 }));
  assert.deepEqual(trace.holdings.find(({ accountId }) => accountId === 'B')!.byTheft, { [one.ref]: 10_000, [two.ref]: 1_000 });
  assert.deepEqual(held(trace), { A: 19_000, B: 11_000 });
});

test('money that travels in a circle is not counted twice', () => {
  const theft = move(1, 'VICTIM', 'A', 9_000);
  const all = [theft, move(2, 'A', 'B', 9_000), move(3, 'B', 'A', 9_000), move(4, 'A', 'C', 9_000)];
  assert.deepEqual(held(traceStolenMoney([theft], ledgers(all, { A: 0, B: 0, C: 0 }))), { C: 9_000 });
});

test('without a known balance, small payments are the holder\'s own and large ones are traced', () => {
  const theft = move(1, 'VICTIM', 'SK', 35_000);
  const all = [theft, move(2, 'SK', 'SHOP', 500), move(9, 'SK', 'B', 20_000)];
  assert.deepEqual(held(traceStolenMoney([theft], ledgers(all, { SK: null, B: 0 }))), { SK: 15_000, B: 20_000 });
});

test('stolen and traced amounts always add up', () => {
  const theft = move(1, 'VICTIM', 'A', 77_777);
  const all = [theft, move(2, 'A', 'B', 30_001), move(3, 'A', 'C', 40_000), move(4, 'B', 'C', 12_345), move(5, 'C', 'CASH', 50_000), move(6, 'C', 'D', 2_000)];
  const trace = traceStolenMoney([theft], ledgers(all, { A: 1_234, B: 50, C: 999, D: 0 }));
  assert.equal(trace.holdings.reduce((sum, { stolen }) => sum + stolen, trace.cashedOut), 77_777);
});

test('frozen money cannot leave: a later cash-out is the holder\'s own', () => {
  const theft = move(1, 'VICTIM', 'DW', 35_000);
  const all = [theft, move(20, 'DW', 'CASH', 3_236)];
  const [ledger] = ledgers(all, { DW: 3_100 });
  const trace = traceStolenMoney([theft], [{ ...ledger!, frozen: 35_000 }]);
  assert.deepEqual([held(trace), trace.cashedOut], [{ DW: 35_000 }, 0]);
});
