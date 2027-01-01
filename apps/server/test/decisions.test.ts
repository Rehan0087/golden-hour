import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findThefts } from '../src/cases/findThefts.ts';
import type { AccountFacts, Payment } from '../src/city/records.ts';
import { planFreeze } from '../src/decisions/freezePlan.ts';
import { scoreRelease } from '../src/decisions/releaseScore.ts';
import { estimate } from '../src/decisions/signals.ts';
import { scoreClaim, scoreHolding, type Claim } from '../src/decisions/theftScore.ts';
import { loadPreparedRules } from '../src/documents/library.ts';
import { findRules } from '../src/documents/ruleSelection.ts';

const library = await loadPreparedRules();
const NOW = '2027-01-01T23:10:00+06:00';
const TONIGHT = (minute: number) => `2027-01-01T23:${String(minute).padStart(2, '0')}:00+06:00`;
const months = (income: number, payments: number) => ['2026-09', '2026-10', '2026-11', '2026-12'].map((month) => ({ month, in: income, out: income, count: payments }));
let count = 0;
const pay = (at: string, from: string, to: string, amount: number, more: Partial<Payment> = {}): Payment => ({ ref: `TX-${++count}`, at, from, to, amount, memo: '', dealtBefore: false, ...more });
const account = (id: string, more: Partial<AccountFacts> = {}): AccountFacts => ({
  id, bank: { BC: 'BCB', DW: 'DOEL', NB: 'NEON', OH: 'OHB', SK: 'SKY' }[id.slice(0, 2)]!, isLimited: false, type: 'PERSONAL', opened: '2022-01-01',
  monthly: months(20_000, 6), customerId: 'C', owner: 'Owner', phone: null, simChanged: null, balance: 100_000, freezes: [], payments: [], ...more,
});
const claim = (more: Partial<Claim> & { lossKind?: Claim['reading']['lossKind']; amount?: number | null } = {}): Claim =>
  ({ callerOwnsSource: true, isForSomeoneElse: false, files: [], ...more, reading: { lossKind: more.lossKind ?? 'TAKEN', amount: more.amount ?? null, givesOrders: false } });
const likelihood = (c: Claim, theft: Payment, source: AccountFacts, receiver: AccountFacts, now = NOW) => estimate([
  ...scoreClaim(c, theft, theft.amount, source, receiver),
  ...scoreHolding(receiver, { arrivals: [{ ...theft, stolen: theft.amount, byTheft: { [theft.ref]: theft.amount } }], now, otherVictims: 0, samePhone: [] })]);

const theft = pay(TONIGHT(1), 'BC-1000', 'NB-2000', 50_000);
const victim = account('BC-1000', { payments: [pay('2026-12-05T10:00:00+06:00', 'BC-1000', 'OH-9000', 9_000), theft] });
const mule = account('NB-2000', { monthly: months(9_000, 6), payments: [theft] });

test('a real theft into an account that never saw such money is clearly likely', () => {
  assert.ok(likelihood(claim(), theft, victim, mule) > 0.85);
});

test('a caller who bought something from a shop they know is not believed', () => {
  const purchase = pay(TONIGHT(1), 'BC-1000', 'BC-3000', 18_500, { memo: 'phone baki' });
  const buyer = account('BC-1000', { payments: [pay('2026-12-10T10:00:00+06:00', 'BC-1000', 'BC-3000', 5_000, { memo: 'phone advance' }), purchase] });
  const shop = account('BC-3000', { type: 'BUSINESS', monthly: months(48_000, 9), payments: [{ ...purchase, dealtBefore: true }] });
  assert.ok(likelihood(claim(), purchase, buyer, shop) < 0.1);
});

test('a file is compared with the records: a receipt with another amount counts against the claim', () => {
  const receipt = (amount: number) => claim({ files: [{ kind: 'RECEIPT', amount, transferIds: [theft.ref] }] });
  assert.ok(likelihood(receipt(50_000), theft, victim, mule) > likelihood(receipt(95_000), theft, victim, mule) + 0.1);
});

test('a quarrel over goods is not theft, even when everything else looks bad', () => {
  assert.ok(likelihood(claim({ lossKind: 'PURCHASE_DISPUTE' }), theft, victim, mule) < 0.5);
});

test('an honest shop that received stolen money in a normal payment is not frozen', () => {
  const shop = account('NB-2000', { type: 'BUSINESS', monthly: months(200_000, 60), payments: [theft] });
  const p = likelihood(claim(), theft, victim, shop);
  const rules = findRules(library, { bank: 'NEON', action: 'FREEZE', amount: 50_000, at: NOW });
  assert.notEqual(planFreeze({ account: shop, stolen: 50_000, estimate: p, hasPassedMoneyOn: false }, rules, { TRACE: [theft.ref], STATEMENT: ['ST-1'] }).decision, 'FREEZE');
});

test('no single sign about an account is enough to freeze', () => {
  for (const weight of [1.5, 1.4, 1]) assert.ok(estimate([{ code: 'START', weight: -1.5, text: '' }, { code: 'X', weight, text: '' }]) <= 0.5);
});

const plan = (id: string, stolen: number, atHand: Parameters<typeof planFreeze>[2], more: Partial<AccountFacts> = {}, p = 0.9) => {
  const held = account(id, more);
  return planFreeze({ account: held, stolen, estimate: p, hasPassedMoneyOn: true }, findRules(library, { bank: held.bank, action: 'FREEZE', amount: stolen, at: NOW }), { ACCOUNT_CHECK: [id], ...atHand });
};

test('Neon above 25,000: a temporary freeze once there is a statement', () => {
  const waiting = plan('NB-2000', 50_000, { TRACE: ['TX-1'] });
  assert.deepEqual([waiting.decision, waiting.missing, waiting.rule!.basis], ['GATHER', ['STATEMENT'], 'NB-C14']);
  const ready = plan('NB-2000', 50_000, { TRACE: ['TX-1'], STATEMENT: ['ST-1'] });
  assert.deepEqual([ready.decision, ready.evidence], ['FREEZE', ['TX-1', 'ST-1']]);
  assert.equal(plan('NB-2000', 50_000, { TRACE: ['TX-1'], STATEMENT: ['ST-1'], POLICE_REPORT: ['F-1'] }).rule!.freezeKind, 'PERMANENT');
});

test('Neon up to 25,000: permanent at once with a trace', () => {
  const ready = plan('NB-2000', 20_000, { TRACE: ['TX-1'] });
  assert.deepEqual([ready.decision, ready.rule!.basis], ['FREEZE', 'NB-M03']);
});

test('amounts follow each bank\'s rule: split at Doel, approval at Byte City Bank', () => {
  assert.deepEqual(plan('DW-1000', 120_000, { TRACE: ['TX-1'] }, { balance: 130_000 }).requests, [50_000, 50_000, 20_000]);
  assert.deepEqual(plan('BC-1000', 130_000, { TRACE: ['TX-1'] }, { balance: 200_000 }).missing, ['APPROVAL']);
});

test('never more than the unfrozen balance, and nothing when the money is gone', () => {
  const frozen = { freeze_id: 'FZ-1', account_id: 'OH-1000', amount: 5_000, kind: 'PERMANENT', basis: null, status: 'ACTIVE' } as const;
  assert.equal(plan('OH-1000', 50_000, { TRACE: ['TX-1'] }, { balance: 12_000, freezes: [frozen] }).amount, 7_000);
  assert.equal(plan('OH-1000', 50_000, { TRACE: ['TX-1'] }, { balance: 0 }).decision, 'LEAVE');
});

test('finds the other stolen payments when the caller names one of several, or none', () => {
  const parts = [pay(TONIGHT(3), 'DW-1000', 'NB-1', 20_000), pay(TONIGHT(4), 'DW-1000', 'DW-2', 22_000), pay(TONIGHT(5), 'DW-1000', 'NB-3', 18_000)];
  const source = account('DW-1000', { payments: [...parts, pay(TONIGHT(6), 'DW-1000', 'DW-9', 120)] });
  assert.equal(findThefts(source, [parts[0]!.ref], 60_000, NOW).thefts.length, 3);
  assert.equal(findThefts(source, [], 60_000, NOW).thefts.length, 3);
  assert.deepEqual(findThefts(source, [parts[1]!.ref], 22_000, NOW).thefts, [parts[1]]);
  const wrong = findThefts(source, [], 99_000, NOW);
  assert.deepEqual([wrong.thefts, wrong.uncertain.length], [[], 1]);
});

const released = (payments: Payment[], text: string, stolen = false) => {
  const holder = account('NB-5000', { payments });
  return estimate(scoreRelease(holder, payments.at(-1)!, { text }, stolen));
};

test('a release request is judged by the records, not by the story', () => {
  const tuition = ['2026-10', '2026-11', '2026-12'].map((month) => pay(`${month}-02T10:00:00+06:00`, 'BC-7', 'NB-5000', 8_000, { memo: 'tuition' }));
  const salary = ['2026-07', '2026-08', '2026-09'].map((month) => pay(`${month}-03T10:00:00+06:00`, 'BC-9', 'NB-5000', 16_000, { memo: 'salary' }));
  assert.ok(released([...tuition, pay('2026-12-31T19:00:00+06:00', 'BC-7', 'NB-5000', 8_000)], 'eta tuition er beton') >= 0.65);
  assert.ok(released([...salary, pay('2026-12-31T20:00:00+06:00', 'BC-2', 'NB-5000', 28_000)], 'Amar salary 28,000 taka') < 0.1);
  assert.ok(released([...tuition, pay('2026-12-31T19:00:00+06:00', 'BC-7', 'NB-5000', 8_000)], 'eta tuition er beton', true) < 0.65);
});
