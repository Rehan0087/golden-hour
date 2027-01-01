import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Action, ActionResult, ActionRequest } from '../src/actions/actionTypes.ts';
import type { CaseFile, OurFreeze } from '../src/cases/caseFile.ts';
import type { AssessedAccount, TheftInvestigation } from '../src/cases/investigator.ts';
import { theftClosing, theftSteps } from '../src/cases/nextSteps.ts';
import type { RuleOption } from '../src/documents/ruleSelection.ts';
import { namesOthers } from '../src/writing/callerMessage.ts';
import { inventedFacts } from '../src/writing/checkFacts.ts';

const NOW = '2027-01-01T23:10:00+06:00';
const THEFT = { ref: 'TX-1000', at: NOW, amount: 50_000, from: 'BC-1000', to: 'NB-2000', memo: '', dealtBefore: false, signals: [], estimate: 0.9 };
const rule = (more: Partial<RuleOption> = {}): RuleOption => ({ basis: 'NB-C14', freezeKind: 'TEMPORARY', evidence: ['TRACE', 'STATEMENT'], requestLimit: null, repeatRequests: 'ALLOWED', durationMinutes: 30, channel: null, quote: '', ...more });
const account = (more: Partial<AssessedAccount> = {}): AssessedAccount => ({
  accountId: 'NB-2000', bank: 'NEON', type: 'PERSONAL', stolen: 50_000, arrivals: ['TX-1000'], signals: [], basis: [], decision: 'FREEZE', amount: 50_000,
  requests: [50_000], rule: rule(), evidence: ['TX-1000', 'ST-1'], missing: [], estimate: 0.9, explanation: '', ...more,
});
const result = (accounts: AssessedAccount[], more: Partial<TheftInvestigation> = {}): TheftInvestigation => ({
  kind: 'THEFT', sourceAccount: 'BC-1000', ownerName: 'A', callerOwnsSource: true, claimedAmount: 50_000, isInferred: false, thefts: [THEFT],
  trace: { flows: [], holdings: [], cashedOut: 0 }, accounts, uncertain: [], ...more,
});
const done = (key: string, request: ActionRequest, answer: ActionResult | null, status: Action['status'] = 'DONE'): Action =>
  ({ action_uid: key, case_uid: 'c', key, request, status, tries: 1, city_action_id: 'A', ready_at: NOW, result: answer, error: null });
const freeze = (more: Partial<OurFreeze> = {}): OurFreeze => ({ freeze_id: 'FZ-1', account_id: 'NB-2000', amount: 50_000, kind: 'TEMPORARY', basis: 'NB-C14', status: 'ACTIVE', accepted_at: '2027-01-01T23:08:00+06:00', expires_at: '2027-01-01T23:38:00+06:00', ...more });
const file = (more: Partial<CaseFile> = {}): CaseFile => ({
  caseUid: 'c', runUid: 'r', runId: 'R-1', runStatus: 'RUNNING', endsAt: '2027-01-01T23:55:00+06:00', kind: 'THEFT', cityCaseId: 'K-1', isClosed: false,
  theftRefs: ['TX-1000'], messages: [{ message: { id: 'MSG-1' }, reading: {}, sentToCity: true }] as unknown as CaseFile['messages'], evidence: [], files: new Map(), actions: [], freezes: [], lastResult: null, ...more,
});
const keys = (f: CaseFile, r: TheftInvestigation, rules = new Map<string, RuleOption[]>(), now = NOW) => theftSteps(f, r, rules, now).map((step) => step.key);
const request = { type: 'REQUEST_FREEZE', account_id: 'NB-2000', amount: 50_000, basis: 'NB-C14', evidence: ['TX-1000', 'ST-1'] } as const;
const freezeRequest: ActionRequest = { ...request, evidence: [...request.evidence] };
const CONFIRM = new Map([['FZ-1', [rule({ freezeKind: null, evidence: ['TRACE', 'POLICE_REPORT'] })]]]);
const report = { evidence_id: 'F-1', kind: 'FILE', info: 'POLICE_REPORT', account_id: null, amount: null, text: null, reading: null } as const;
const matching = new Map([['F-1', { kind: 'POLICE_REPORT', transferIds: ['TX-1000'], amount: 50_000 }]]) as unknown as CaseFile['files'];

test('a new theft: ask for the story, freeze and watch, all at once', () => {
  assert.deepEqual(keys(file(), result([account()])), ['ask:HOW_IT_HAPPENED', 'ask:POLICE_REPORT', 'freeze:NB-2000:1:1', 'watch:NB-2000:1']);
});

test('nothing is done twice', () => {
  const f = file();
  const first = theftSteps(f, result([account()]), new Map(), NOW);
  const later = file({ actions: first.map((step) => done(step.key, step.request, null, 'STARTED')) });
  assert.deepEqual(keys(later, result([account()])), []);
});

test('a refused freeze is repeated only when something changed', () => {
  const refused = file({ actions: [done('freeze:NB-2000:1:1', freezeRequest, { status: 'REJECTED', reason: 'INSUFFICIENT_BALANCE' })] });
  assert.ok(!keys(refused, result([account()])).some((key) => key.startsWith('freeze:')));
  assert.ok(keys(refused, result([account({ amount: 30_000, requests: [30_000] })])).includes('freeze:NB-2000:2:1'));
});

test('a wrong channel is corrected from the bank\'s answer', () => {
  const refused = file({ actions: [done('freeze:NB-2000:1:1', freezeRequest, { status: 'REJECTED', reason: 'WRONG_CHANNEL' })] });
  const step = theftSteps(refused, result([account()]), new Map(), NOW).find(({ key }) => key.startsWith('freeze:'))!;
  assert.equal((step.request as { channel?: string }).channel, 'NIGHT');
});

test('a temporary freeze is confirmed with a matching police report, and renewed without one', () => {
  const f = file({ freezes: [freeze()], actions: [done('freeze:NB-2000:1:1', freezeRequest, { status: 'ACCEPTED', freeze_id: 'FZ-1' })] });
  const frozen = result([account({ decision: 'FROZEN', requests: [] })]);
  assert.ok(!keys(f, frozen, CONFIRM).some((key) => key.startsWith('renew')), 'too early to renew');
  assert.ok(keys(f, frozen, CONFIRM, '2027-01-01T23:18:00+06:00').includes('renew:FZ-1:23:38'));
  assert.ok(keys({ ...f, evidence: [report], files: matching }, frozen, CONFIRM).includes('confirm:FZ-1:1'));
  const wrong = new Map([['F-1', { kind: 'POLICE_REPORT', transferIds: ['TX-1000'], amount: 99_000 }]]) as unknown as CaseFile['files'];
  assert.ok(!keys({ ...f, files: wrong }, frozen, CONFIRM).some((key) => key.startsWith('confirm')), 'the amount must match');
});

test('a renewal refused for its channel is sent again through the other one, once', () => {
  const late = '2027-01-01T23:20:00+06:00';
  const original = done('freeze:NB-2000:1:1', freezeRequest, { status: 'ACCEPTED', freeze_id: 'FZ-1' });
  const first = done('renew:FZ-1:23:38', freezeRequest, { status: 'REJECTED', reason: 'WRONG_CHANNEL' });
  const frozen = result([account({ decision: 'FROZEN', requests: [] })]);
  const renewal = (actions: Action[]) => theftSteps(file({ freezes: [freeze()], actions }), frozen, CONFIRM, late).find(({ key }) => key.startsWith('renew'));
  const second = renewal([original, first]);
  assert.equal(second?.key, 'renew:FZ-1:23:38:2');
  assert.equal((second.request as { channel?: string }).channel, 'NIGHT');
  assert.equal(renewal([original, first, done(second.key, second.request, { status: 'REJECTED', reason: 'WRONG_CHANNEL' })]), undefined, 'both channels were refused');
  assert.equal(renewal([original, first, done(second.key, second.request, { status: 'ACCEPTED', freeze_id: 'FZ-2' })]), undefined, 'an accepted renewal is not repeated');
});

test('a freeze whose rule changed is confirmed under the new rule', () => {
  const f = file({ freezes: [freeze({ kind: 'PERMANENT', status: 'UNDER_REVIEW', expires_at: null })], evidence: [{ ...report, evidence_id: 'ST-1', kind: 'STATEMENT', info: 'HOW_IT_HAPPENED' }] });
  assert.ok(keys(f, result([account({ decision: 'FROZEN', requests: [] })]), new Map([['FZ-1', [rule({ basis: 'DW-C12' })]]])).includes('confirm:FZ-1:1'));
});

test('a freeze that now looks wrong is lifted', () => {
  assert.ok(keys(file({ freezes: [freeze()] }), result([account({ estimate: 0.1, decision: 'LEAVE' })])).includes('release:FZ-1'));
});

const closing = (f: CaseFile, r: TheftInvestigation, now = NOW) => theftClosing(f, r, now)?.outcome ?? null;
const FROZEN = result([account({ decision: 'FROZEN' })]);
test('closing: only permanent, active freezes count as saved', () => {
  assert.equal(closing(file({ freezes: [freeze({ kind: 'PERMANENT' })] }), FROZEN), 'RECOVERED');
  assert.equal(closing(file({ freezes: [freeze({ kind: 'PERMANENT', amount: 20_000 })] }), FROZEN), 'PARTIAL');
  assert.equal(closing(file({ freezes: [freeze()] }), FROZEN), null, 'a temporary freeze still needs work');
  assert.equal(closing(file({ freezes: [freeze()] }), FROZEN, '2027-01-01T23:54:00+06:00'), 'LOST', 'at the end it does not count');
  assert.equal(closing(file(), result([account({ decision: 'LEAVE', stolen: 0 })], { trace: { flows: [], holdings: [], cashedOut: 50_000 } })), 'LOST');
  assert.equal(closing(file(), result([account({ decision: 'LEAVE', estimate: 0.05 })], { thefts: [{ ...THEFT, estimate: 0.05 }] })), 'REJECTED');
  assert.equal(closing(file({ actions: [done('ask:HOW_IT_HAPPENED', { type: 'ASK_CALLER', info: 'HOW_IT_HAPPENED', message_id: 'M' }, null, 'STARTED')] }), FROZEN), null, 'an answer is on its way');
});

test('a report that fits no payment is asked about once, and then closed', () => {
  const nothing = result([], { thefts: [], claimedAmount: null });
  const asked = theftSteps(file(), nothing, new Map(), NOW);
  assert.deepEqual(asked.map((step) => step.key), ['ask:TRANSACTION_ID', 'ask:AMOUNT_AND_TIME']);
  const answered = file({ actions: asked.map((step) => done(step.key, step.request, { status: 'NONE' })) });
  assert.deepEqual(keys(answered, nothing), []);
  assert.equal(closing(answered, nothing), 'REJECTED');
});

test('the LLM may not add amounts or ids to a message', () => {
  const facts = '{"lost":"85,000 Tk","id":"TX-7043816"}';
  assert.deepEqual(inventedFacts('আপনার ৮৫,০০০ টাকা ফ্রিজ হয়েছে (TX-7043816), রাত ১১:৩০-এ', facts), []);
  assert.deepEqual(inventedFacts('85 hajar taka freeze hoyeche', facts), []);
  assert.deepEqual(inventedFacts('We froze 95,000 Tk in NB-4471', facts), ['NB-4471', '95000']);
});

test('a message that names someone else\'s account is never sent', () => {
  assert.ok(namesOthers('BC-6471 had never paid you before', ['BC-8836']));
  assert.ok(!namesOthers('Apnar account BC-8836 e taka ache', ['BC-8836']));
});
