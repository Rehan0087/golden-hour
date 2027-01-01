import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import type { FastifyBaseLogger } from 'fastify';
import pg from 'pg';
import { receiveResult, receiveUpdate } from '../src/actions/actionResults.ts';
import { ActionSender, correlateGroup } from '../src/actions/actionSender.ts';
import type { Action, ActionRequest } from '../src/actions/actionTypes.ts';
import type { CaseFile } from '../src/cases/caseFile.ts';
import { CaseManager } from '../src/cases/caseManager.ts';
import { attachToCase } from '../src/cases/caseStore.ts';
import { evaluatePoliceReports, Investigator, matchingPoliceReports, type AssessedAccount, type TheftInvestigation } from '../src/cases/investigator.ts';
import { releaseSteps, theftClosing, theftSteps } from '../src/cases/nextSteps.ts';
import { CityClient } from '../src/city/cityClient.ts';
import type { AccountFacts, CityFreeze, Payment } from '../src/city/records.ts';
import { migrate } from '../src/db/migrate.ts';
import { RELEASE_FROM } from '../src/decisions/config.ts';
import { resolveFrozenPayments, scoreReleaseResolution } from '../src/decisions/releaseScore.ts';
import { estimate } from '../src/decisions/signals.ts';
import type { RuleOption } from '../src/documents/ruleSelection.ts';
import { Llm } from '../src/llm/llm.ts';
import type { FileReading } from '../src/reading/readingTypes.ts';
import { CityClock } from '../src/runs/cityClock.ts';
import { findOrCreateRun, simulatorSource } from '../src/runs/runIdentity.ts';
import { createService } from '../src/service.ts';
import { Answerer } from '../src/writing/answerer.ts';
import { emptyDatabase, startFakeCity, until } from './helpers.ts';

const quiet = { info() {}, warn() {}, error() {} } as unknown as FastifyBaseLogger;
const AT = '2027-01-01T23:10:00+06:00';
const STARTS = '2027-01-01T22:50:00+06:00';
const ENDS = '2027-01-01T23:55:00+06:00';
const months = (income: number, count: number) => ['2026-09', '2026-10', '2026-11', '2026-12'].map((month) => ({ month, in: income, out: income, count }));
const pay = (ref: string, at: string, from: string, to: string, amount: number, memo = ''): Payment => ({ ref, at, from, to, amount, memo, dealtBefore: false });
const acct = (id: string, payments: Payment[], freezes: CityFreeze[] = []): AccountFacts => ({
  id, bank: { BC: 'BCB', DW: 'DOEL', NB: 'NEON', OH: 'OHB', SK: 'SKY' }[id.slice(0, 2)]!, isLimited: false, type: 'SALARY', opened: '2022-01-01',
  monthly: months(20_000, 6), customerId: 'C-1', owner: 'Holder', phone: null, simChanged: null, balance: 50_000, freezes, payments,
});

// ============================================================================
// PRIORITY 1.1: Bind release decisions to the money actually frozen
// ============================================================================

test('P1.1: a later salary of the same amount cannot release an earlier freeze on stolen money (own freeze provenance)', () => {
  const employerHistory = [
    pay('TX-SAL-1', '2026-10-01T10:00:00+06:00', 'BC-9000', 'NB-5000', 10_000, 'salary'),
    pay('TX-SAL-2', '2026-11-01T10:00:00+06:00', 'BC-9000', 'NB-5000', 10_000, 'salary'),
    pay('TX-SAL-3', '2026-12-01T10:00:00+06:00', 'BC-9000', 'NB-5000', 10_000, 'salary'),
  ];
  const stolen = pay('TX-THEFT', '2027-01-01T23:01:00+06:00', 'BC-1111', 'NB-5000', 10_000);
  const laterSalary = pay('TX-SAL-4', '2027-01-01T23:05:00+06:00', 'BC-9000', 'NB-5000', 10_000, 'salary');
  const freeze: CityFreeze = { freeze_id: 'FZ-1', account_id: 'NB-5000', amount: 10_000, kind: 'PERMANENT', basis: 'NB-M03', status: 'ACTIVE' };
  const holder = acct('NB-5000', [...employerHistory, stolen, laterSalary], [freeze]);

  const resolution = resolveFrozenPayments(holder, freeze, {
    provenance: { freezeId: 'FZ-1', caseUid: 'c-theft', acceptedAt: '2027-01-01T23:03:00+06:00', basis: 'NB-M03', tracedRefs: ['TX-THEFT'], theftRefs: ['TX-THEFT'], evidence: ['TX-THEFT'] },
    stolenRefs: new Set(['TX-THEFT']),
  });
  assert.equal(resolution.status, 'PROVEN');
  assert.equal(resolution.primary?.ref, 'TX-THEFT');
  const score = estimate(scoreReleaseResolution(holder, resolution, { text: 'amar salary 10,000 taka atke ache' }, new Set(['TX-THEFT'])));
  assert.ok(score < 0.2, `expected refusal score < 0.2, got ${score}`);
});

test('P1.1: external freeze with equal-amount theft and later salary is marked ambiguous and refuses release', () => {
  const employerHistory = [
    pay('TX-SAL-1', '2026-10-01T10:00:00+06:00', 'BC-9000', 'NB-5000', 10_000, 'salary'),
    pay('TX-SAL-2', '2026-11-01T10:00:00+06:00', 'BC-9000', 'NB-5000', 10_000, 'salary'),
    pay('TX-SAL-3', '2026-12-01T10:00:00+06:00', 'BC-9000', 'NB-5000', 10_000, 'salary'),
  ];
  const unfamiliar = pay('TX-SUSP', '2026-12-31T20:00:00+06:00', 'BC-2222', 'NB-5000', 10_000);
  const laterSalary = pay('TX-SAL-4', '2026-12-31T21:00:00+06:00', 'BC-9000', 'NB-5000', 10_000, 'salary');
  const freeze: CityFreeze = { freeze_id: 'FZ-EXT', account_id: 'NB-5000', amount: 10_000, kind: 'PERMANENT', basis: null, status: 'ACTIVE' };
  const holder = acct('NB-5000', [...employerHistory, unfamiliar, laterSalary], [freeze]);

  const resolution = resolveFrozenPayments(holder, freeze, { freezeBefore: STARTS });
  assert.equal(resolution.status, 'AMBIGUOUS');
  assert.ok(resolution.uncertain.length > 0);
  const signals = scoreReleaseResolution(holder, resolution, { text: 'amar salary 10,000 taka' }, new Set());
  assert.ok(estimate(signals) < RELEASE_FROM, `expected < ${RELEASE_FROM}, got ${estimate(signals)}`);

  // releaseSteps also requests PAYMENT_PROOF when provenance is ambiguous
  const steps = releaseSteps(
    { caseUid: 'c', runUid: 'r', runId: 'R-1', runStatus: 'RUNNING', endsAt: ENDS, kind: 'RELEASE', cityCaseId: 'K-1', isClosed: false, theftRefs: [], messages: [{ message: { id: 'MSG-1' }, reading: {}, sentToCity: true }] as unknown as CaseFile['messages'], evidence: [], files: new Map(), actions: [], freezes: [], lastResult: null },
    { kind: 'RELEASE', freezes: [{ freezeId: 'FZ-EXT', accountId: 'NB-5000', bank: 'NEON', type: 'SALARY', amount: 10_000, payment: resolution.primary, isAmbiguous: true, decision: 'KEEP', signals, basis: [], estimate: estimate(signals), rule: null }], uncertain: resolution.uncertain },
  );
  assert.ok(steps.some((step) => step.key === 'ask:PAYMENT_PROOF'));
});

test('P1.1: a valid mistaken freeze on a single regular tuition payment still releases', () => {
  const tuition = [
    pay('TX-T1', '2026-10-02T10:00:00+06:00', 'BC-7000', 'NB-5000', 8_000, 'tuition'),
    pay('TX-T2', '2026-11-02T10:00:00+06:00', 'BC-7000', 'NB-5000', 8_000, 'tuition'),
    pay('TX-T3', '2026-12-02T10:00:00+06:00', 'BC-7000', 'NB-5000', 8_000, 'tuition'),
    pay('TX-T4', '2026-12-31T19:00:00+06:00', 'BC-7000', 'NB-5000', 8_000, 'tuition'),
  ];
  const freeze: CityFreeze = { freeze_id: 'FZ-OK', account_id: 'NB-5000', amount: 8_000, kind: 'PERMANENT', basis: null, status: 'ACTIVE' };
  const holder = acct('NB-5000', tuition, [freeze]);
  const resolution = resolveFrozenPayments(holder, freeze, { freezeBefore: STARTS });
  assert.equal(resolution.status, 'SINGLE');
  assert.equal(resolution.primary?.ref, 'TX-T4');
  assert.ok(estimate(scoreReleaseResolution(holder, resolution, { text: 'tuition payment' }, new Set())) >= RELEASE_FROM);
});

// ============================================================================
// PRIORITY 1.4: Make police-report matching internally consistent
// ============================================================================

test('P1.4: police-report matching rejects mismatched ref/amount and scopes individual vs combined reports', () => {
  const tx1 = pay('TX-1', '2027-01-01T23:01:00+06:00', 'BC-1000', 'NB-2000', 5_000);
  const tx2 = pay('TX-2', '2027-01-01T23:02:00+06:00', 'BC-1000', 'NB-3000', 7_000);
  const report = (transferIds: string[], amount: number | null): FileReading => ({
    kind: 'POLICE_REPORT', text: 'GD', amount, happenedAt: null, peopleNamed: [], givesOrders: false, uncertain: [], transferIds, accountIds: [],
  });

  // Exact reproduction: TX-1 (5,000) named with TX-2's amount (7,000) must FAIL
  const mismatched = evaluatePoliceReports(new Map([['F-BAD', report(['TX-1'], 7_000)]]), [tx1, tx2]);
  assert.deepEqual(mismatched.matchedIds, []);
  assert.equal(mismatched.uncertain.length, 1);
  assert.deepEqual(matchingPoliceReports(new Map([['F-BAD', report(['TX-1'], 7_000)]]), [tx1, tx2]), []);

  // Individual report covers ONLY TX-1, not TX-2
  const indiv = new Map([['F-1', report(['TX-1'], 5_000)]]);
  assert.deepEqual(matchingPoliceReports(indiv, [tx1, tx2], ['TX-1']), ['F-1']);
  assert.deepEqual(matchingPoliceReports(indiv, [tx1, tx2], ['TX-2']), []);
  assert.deepEqual(matchingPoliceReports(indiv, [tx1, tx2], ['TX-1', 'TX-2']), []);

  // Combined report explicitly naming BOTH transfers and matching their exact sum covers both
  const combined = new Map([['F-ALL', report(['TX-1', 'TX-2'], 12_000)]]);
  assert.deepEqual(matchingPoliceReports(combined, [tx1, tx2], ['TX-1', 'TX-2']), ['F-ALL']);

  // Missing amount fails with recorded uncertainty
  const missingAmount = evaluatePoliceReports(new Map([['F-NULL', report(['TX-1'], null)]]), [tx1, tx2]);
  assert.deepEqual(missingAmount.matchedIds, []);
  assert.equal(missingAmount.uncertain.length, 1);
});

// ============================================================================
// PRIORITY 2.7: Preserve terminal refusal decisions during replanning
// ============================================================================

test('P2.7: terminally refused (HTTP FAILED) requests are not recreated unchanged, but corrected requests are', () => {
  const rule: RuleOption = { basis: 'NB-M03', freezeKind: 'PERMANENT', evidence: ['TRACE'], requestLimit: null, repeatRequests: 'ALLOWED', durationMinutes: null, channel: null, quote: '' };
  const baseAccount: AssessedAccount = {
    accountId: 'NB-2000', bank: 'NEON', type: 'PERSONAL', stolen: 20_000, arrivals: ['TX-1000'], sourceThefts: ['TX-1000'],
    signals: [], basis: [], decision: 'FREEZE', amount: 20_000, requests: [20_000], rule, evidence: ['TX-1000'], missing: [], estimate: 0.9, explanation: '',
  };
  const theft = { ...pay('TX-1000', AT, 'BC-1000', 'NB-2000', 20_000), signals: [], estimate: 0.9 };
  const inv = (account: AssessedAccount): TheftInvestigation => ({
    kind: 'THEFT', sourceAccount: 'BC-1000', ownerName: 'A', callerOwnsSource: true, claimedAmount: 20_000, isInferred: false,
    thefts: [theft], trace: { flows: [], holdings: [], cashedOut: 0 }, accounts: [account], uncertain: [],
  });
  const failedFreeze: Action = {
    action_uid: 'a1', case_uid: 'c', key: 'freeze:NB-2000:1:1', status: 'FAILED', tries: 1, city_action_id: null, ready_at: null, result: null, error: '409 refused', error_code: 'INVALID_VALUE', http_status: 400,
    request: { type: 'REQUEST_FREEZE', account_id: 'NB-2000', amount: 20_000, basis: 'NB-M03', evidence: ['TX-1000'] },
  };
  const failedWatch: Action = {
    action_uid: 'a2', case_uid: 'c', key: 'watch:NB-2000:1', status: 'FAILED', tries: 1, city_action_id: null, ready_at: null, result: null, error: 'BANK_NOT_CONNECTED', error_code: 'BANK_NOT_CONNECTED', http_status: 403,
    request: { type: 'WATCH_ACCOUNT', account_id: 'NB-2000', minutes: 30 },
  };
  const baseFile: CaseFile = {
    caseUid: 'c', runUid: 'r', runId: 'R-1', runStatus: 'RUNNING', endsAt: ENDS, kind: 'THEFT', cityCaseId: 'K-1', isClosed: false,
    theftRefs: ['TX-1000'], messages: [{ message: { id: 'MSG-1' }, reading: {}, sentToCity: true }] as unknown as CaseFile['messages'],
    evidence: [], files: new Map(), actions: [failedFreeze, failedWatch], freezes: [], lastResult: null,
  };

  const unchanged = theftSteps(baseFile, inv(baseAccount), new Map(), AT);
  assert.ok(!unchanged.some((step) => step.request.type === 'REQUEST_FREEZE'), 'unchanged FAILED freeze must not be recreated');
  assert.ok(!unchanged.some((step) => step.request.type === 'WATCH_ACCOUNT'), 'BANK_NOT_CONNECTED watch must not be recreated even if minutes differ');

  // When the amount genuinely changes, a new request IS permitted
  const changed = theftSteps(baseFile, inv({ ...baseAccount, amount: 15_000, requests: [15_000] }), new Map(), AT);
  assert.ok(changed.some((step) => step.request.type === 'REQUEST_FREEZE' && step.request.amount === 15_000));
});

// ============================================================================
// DATABASE-BACKED INTEGRATION REGRESSIONS (P1.2, P1.3, P2.5, P2.6, P3.8)
// ============================================================================

let db: pg.Pool, databaseUrl: string;
before(async () => {
  databaseUrl = await emptyDatabase('golden_hour_test_regressions');
  db = new pg.Pool({ connectionString: databaseUrl });
  await migrate(db);
});
after(async () => { await db.end(); });

test('P1.2: a queued PLANNED freeze is superseded (and never sent) when newer evidence changes decision to LEAVE', async () => {
  await db.query('TRUNCATE runs CASCADE');
  const sentActions: ActionRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url!.endsWith('/actions')) {
        sentActions.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ActionRequest);
        return res.end(JSON.stringify({ action_id: 'A-NEW', ready_at: ENDS }));
      }
      if (req.url!.endsWith('/close')) return res.end(JSON.stringify({ case_id: 'K-1', outcome: 'REJECTED' }));
      if (/\/runs\/[^/]+$/.test(req.url!)) return res.end(JSON.stringify({ at: AT, status: 'RUNNING', ends_at: ENDS, cases: [{ case_id: 'K-1', message_ids: ['MSG-1'], action_ids: [] }] }));
      res.end('{}');
    });
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const cityUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const source = simulatorSource(cityUrl, 'key-1');
    const runUid = (await db.query(`INSERT INTO runs (city_url, source_hash, run_id, status, starts_at, ends_at, seconds_per_minute) VALUES ($1, $2, 'R-1', 'RUNNING', $3, $4, 9) RETURNING run_uid`, [cityUrl, source.sourceHash, STARTS, ENDS])).rows[0].run_uid;
    const msg = { run_id: 'R-1', n: 2, kind: 'MESSAGE', at: AT, id: 'MSG-1', bank: 'BCB', customer: { id: 'C-1', name: 'Owner', accounts: ['BC-1000'] }, text: 'dispute', transfer_ref: 'TX-1', attachments: [] };
    await db.query(`INSERT INTO events (run_uid, n, kind, city_time, payload, status) VALUES ($1, 2, 'MESSAGE', $2, $3, 'DONE')`, [runUid, AT, msg]);
    await db.query(`INSERT INTO readings (run_uid, source_id, kind, reading, method) VALUES ($1, 'MSG-1', 'MESSAGE', $2, 'LLM')`, [runUid, { language: 'ENGLISH', intent: 'REPORT_LOSS', lossKind: 'PURCHASE_DISPUTE', concerns: 'OWN_ACCOUNT', otherPerson: null, amount: 50_000, summary: 'Dispute', givesOrders: false, uncertain: [], transferIds: ['TX-1'], accountIds: [] }]);
    const caseUid = (await db.query(`INSERT INTO cases (run_uid, kind, city_case_id, owner_name) VALUES ($1, 'THEFT', 'K-1', 'Owner') RETURNING case_uid`, [runUid])).rows[0].case_uid;
    await db.query(`INSERT INTO case_messages (run_uid, message_id, case_uid, sent_to_city) VALUES ($1, 'MSG-1', $2, true)`, [runUid, caseUid]);
    // Pre-existing queued PLANNED freeze that must be superseded after newer assessment says LEAVE
    await db.query(`INSERT INTO actions (case_uid, key, type, request, status) VALUES ($1, 'freeze:NB-2000:1:1', 'REQUEST_FREEZE', $2, 'PLANNED')`, [caseUid, { type: 'REQUEST_FREEZE', account_id: 'NB-2000', amount: 50_000, basis: 'NB-M03', evidence: ['TX-1'] }]);

    const city = new CityClient(cityUrl, 'key-1');
    const stubInvestigator = {
      assess: async (): Promise<TheftInvestigation> => ({
        kind: 'THEFT', sourceAccount: 'BC-1000', ownerName: 'Owner', callerOwnsSource: true, claimedAmount: 50_000, isInferred: false,
        thefts: [{ ...pay('TX-1', AT, 'BC-1000', 'NB-2000', 50_000), signals: [], estimate: 0.1 }],
        trace: { flows: [], holdings: [{ accountId: 'NB-2000', stolen: 50_000, byTheft: { 'TX-1': 50_000 } }], cashedOut: 0 },
        accounts: [{ accountId: 'NB-2000', bank: 'NEON', type: 'BUSINESS', stolen: 50_000, arrivals: ['TX-1'], sourceThefts: ['TX-1'], signals: [], basis: [], decision: 'LEAVE', amount: 50_000, requests: [], rule: null, evidence: [], missing: [], estimate: 0.1, explanation: 'Dispute' }],
        uncertain: [],
      }),
      rules: async () => [],
    } as unknown as Investigator;
    const llm = new Llm(db, null, { text: 't', vision: 'v', backup: 'b' });
    const manager = new CaseManager({ db, city, source, clock: new CityClock(db, city), investigator: stubInvestigator, answerer: new Answerer(db, city, llm), llm, log: quiet });

    manager.look(caseUid);
    await manager.stop();

    assert.ok(!sentActions.some((req) => req.type === 'REQUEST_FREEZE'), 'superseded freeze must never be dispatched');
    const actionRow = (await db.query(`SELECT status, superseded_reason FROM actions WHERE case_uid = $1 AND key = 'freeze:NB-2000:1:1'`, [caseUid])).rows[0];
    assert.equal(actionRow.status, 'SUPERSEDED');
    assert.match(actionRow.superseded_reason, /LEAVE/);
    const steps = (await db.query(`SELECT kind, summary FROM case_steps WHERE case_uid = $1 AND kind = 'SUPERSEDED'`, [caseUid])).rows;
    assert.equal(steps.length, 1);
  } finally {
    server.close();
  }
});

test('P1.3: two concurrent timed-out REQUEST_FREEZE actions never swap IDs, even when results arrive in reverse order', async () => {
  await db.query('TRUNCATE runs CASCADE');
  let cityActions: Record<string, object> = {
    'A-1': { action_id: 'A-1', type: 'REQUEST_FREEZE', ready_at: ENDS, result: null },
    'A-2': { action_id: 'A-2', type: 'REQUEST_FREEZE', ready_at: ENDS, result: null },
  };
  const cityFreezes: Record<string, CityFreeze> = {
    'FZ-DW': { freeze_id: 'FZ-DW', account_id: 'DW-2000', amount: 35_000, kind: 'PERMANENT', basis: 'DW-C11', status: 'ACTIVE' },
    'FZ-NB': { freeze_id: 'FZ-NB', account_id: 'NB-1000', amount: 20_000, kind: 'PERMANENT', basis: 'NB-M03', status: 'ACTIVE' },
  };
  const server: Server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (/\/runs\/[^/]+$/.test(req.url!)) return res.end(JSON.stringify({ at: AT, status: 'RUNNING', ends_at: ENDS, cases: [{ case_id: 'K-1', message_ids: [], action_ids: Object.keys(cityActions) }] }));
    if (/\/actions\/[^/]+$/.test(req.url!)) return res.end(JSON.stringify(cityActions[req.url!.split('/').at(-1)!]));
    if (/\/freezes\/[^/]+$/.test(req.url!)) return res.end(JSON.stringify(cityFreezes[req.url!.split('/').at(-1)!]));
    if (req.url!.endsWith('/actions')) return res.end(JSON.stringify({ action_id: 'A-LIST', ready_at: ENDS }));
    res.end('{}');
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const cityUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const runUid = (await db.query(`INSERT INTO runs (city_url, run_id) VALUES ($1, 'R-1') RETURNING run_uid`, [cityUrl])).rows[0].run_uid;
    const caseUid = (await db.query(`INSERT INTO cases (run_uid, kind) VALUES ($1, 'THEFT') RETURNING case_uid`, [runUid])).rows[0].case_uid;
    // Local order: NB-1000 first, DW-2000 second. City action order is REVERSED: A-1 = DW-2000, A-2 = NB-1000!
    await db.query(`INSERT INTO actions (case_uid, key, type, request, status) VALUES
      ($1, 'freeze:NB-1000:1:1', 'REQUEST_FREEZE', $2, 'UNKNOWN'),
      ($1, 'freeze:DW-2000:1:1', 'REQUEST_FREEZE', $3, 'UNKNOWN')`,
      [caseUid, { type: 'REQUEST_FREEZE', account_id: 'NB-1000', amount: 20_000, basis: 'NB-M03', evidence: ['TX-1'] },
        { type: 'REQUEST_FREEZE', account_id: 'DW-2000', amount: 35_000, basis: 'DW-C11', evidence: ['TX-2'] }]);

    const sender = new ActionSender(db, new CityClient(cityUrl, 'key'), quiet);
    // Step 1: While results are null, reconciliation must NOT guess/swap
    await sender.reconcileUnknown(caseUid, { runId: 'R-1', cityCaseId: 'K-1' });
    const beforeResults = (await db.query(`SELECT key, status, city_action_id FROM actions WHERE case_uid = $1 AND type = 'REQUEST_FREEZE' ORDER BY key`, [caseUid])).rows;
    assert.deepEqual(beforeResults.map((r) => [r.status, r.city_action_id]), [['UNKNOWN', null], ['UNKNOWN', null]]);

    // Step 2: Results arrive in reverse order (A-1 -> FZ-DW, A-2 -> FZ-NB)
    cityActions = {
      'A-1': { action_id: 'A-1', type: 'REQUEST_FREEZE', ready_at: ENDS, result: { status: 'ACCEPTED', freeze_id: 'FZ-DW', kind: 'PERMANENT' } },
      'A-2': { action_id: 'A-2', type: 'REQUEST_FREEZE', ready_at: ENDS, result: { status: 'ACCEPTED', freeze_id: 'FZ-NB', kind: 'PERMANENT' } },
    };
    await db.query(`UPDATE actions SET next_try_at = now() WHERE case_uid = $1`, [caseUid]);
    await sender.reconcileUnknown(caseUid, { runId: 'R-1', cityCaseId: 'K-1' });

    const afterResults = new Map((await db.query(`SELECT key, status, city_action_id FROM actions WHERE case_uid = $1 AND type = 'REQUEST_FREEZE'`, [caseUid])).rows.map((r) => [r.key, r]));
    assert.equal(afterResults.get('freeze:DW-2000:1:1').city_action_id, 'A-1');
    assert.equal(afterResults.get('freeze:NB-1000:1:1').city_action_id, 'A-2');
    assert.equal(afterResults.get('freeze:DW-2000:1:1').status, 'STARTED');
    assert.equal(afterResults.get('freeze:NB-1000:1:1').status, 'STARTED');
  } finally {
    server.close();
  }
});

test('P2.5: changing CITY_URL/CITY_KEY isolates old pending work from the new simulator while preserving archives', async () => {
  await db.query('TRUNCATE runs CASCADE');
  const oldCity = await startFakeCity();
  const newCity = await startFakeCity();
  try {
    // Run 1 on oldCity leaves a pending BANK_JOINED event and an open RUNNING case
    const oldSource = simulatorSource(oldCity.url, 'old-key');
    const oldRunUid = (await db.query(`INSERT INTO runs (city_url, source_hash, run_id, status, ends_at) VALUES ($1, $2, 'R-1', 'RUNNING', $3) RETURNING run_uid`, [oldCity.url, oldSource.sourceHash, ENDS])).rows[0].run_uid;
    await db.query(`INSERT INTO events (run_uid, n, kind, city_time, payload, status) VALUES ($1, 1, 'BANK_JOINED', $2, $3, 'PENDING')`,
      [oldRunUid, AT, { run_id: 'R-1', n: 1, kind: 'BANK_JOINED', at: AT, bank: 'BCB', name: 'BCB', token: 'old-tok' }]);
    const oldCase = (await db.query(`INSERT INTO cases (run_uid, kind) VALUES ($1, 'THEFT') RETURNING case_uid`, [oldRunUid])).rows[0].case_uid;
    await db.query(`INSERT INTO actions (case_uid, key, type, request, status) VALUES ($1, 'freeze:NB-1:1:1', 'REQUEST_FREEZE', $2, 'PLANNED')`,
      [oldCase, { type: 'REQUEST_FREEZE', account_id: 'NB-1', amount: 5_000, basis: 'NB-M03', evidence: ['TX-1'] }]);

    // Now start service configured for newCity + new-key sharing the SAME database
    const service = await createService({
      cityUrl: newCity.url, cityKey: 'new-key', databaseUrl, port: 0, llmKey: null,
      llmModels: { text: 't', vision: 'v', backup: 'b' }, firstLogins: [], isProduction: false,
    });
    try {
      // Send a brand-new R-1 event on newCity; oldCity's pending event must NEVER reach newCity
      await service.inject({
        method: 'POST', url: '/events', headers: { authorization: 'Bearer new-key' },
        payload: { run_id: 'R-1', n: 1, kind: 'BANK_JOINED', at: AT, bank: 'NEON', name: 'Neon', token: 'new-tok' },
      });
      await until(async () => newCity.connected.length === 1);
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(newCity.connected, ['/v1/runs/R-1/banks/NEON/connect']);
      assert.equal(newCity.started.length, 0, 'old simulator planned actions must not dispatch to new simulator');
      // Old archived records remain preserved in DB
      assert.equal((await db.query(`SELECT status FROM events WHERE run_uid = $1 AND n = 1`, [oldRunUid])).rows[0].status, 'PENDING');
    } finally {
      await service.close();
    }
  } finally {
    oldCity.close();
    newCity.close();
  }
});

test('P2.6: new report after a case closes opens a linked follow-up case, avoids duplicate freezes, and separates unrelated same-name owners', async () => {
  await db.query('TRUNCATE runs CASCADE');
  const runUid = (await db.query(`INSERT INTO runs (city_url, run_id, status) VALUES ('x', 'R-1', 'RUNNING') RETURNING run_uid`)).rows[0].run_uid;

  // 1. Relative opens a case (no customerId), which closes
  const rel = await attachToCase(db, { runUid, messageId: 'MSG-REL', kind: 'THEFT', ownerName: 'Rahima Khatun', customerId: null, sourceAccount: 'BC-1029', isForSomeoneElse: true, claimedAmount: 50_000, theftRefs: ['TX-1'] });
  await db.query(`UPDATE cases SET closed_at = $2, outcome = 'RECOVERED' WHERE case_uid = $1`, [rel.caseUid, AT]);
  await db.query(`INSERT INTO freezes (run_uid, freeze_id, case_uid, account_id, amount, kind, basis, status) VALUES ($1, 'FZ-1', $2, 'NB-4471', 50000, 'PERMANENT', 'NB-M03', 'ACTIVE')`, [runUid, rel.caseUid]);

  // 2. Owner reports the same theft AFTER the relative's case closed -> must open a follow-up case, NOT attach to closed case
  const owner = await attachToCase(db, { runUid, messageId: 'MSG-OWN', kind: 'THEFT', ownerName: 'Rahima Khatun', customerId: 'C-118', sourceAccount: 'BC-1029', isForSomeoneElse: false, claimedAmount: 50_000, theftRefs: ['TX-1'] });
  assert.equal(owner.reason, 'FOLLOW_UP');
  assert.equal(owner.parentCaseUid, rel.caseUid);
  assert.notEqual(owner.caseUid, rel.caseUid);

  // Follow-up case closes as DUPLICATE when parent already secured the stolen money (no duplicate freeze)
  const closing = theftClosing(
    {
      caseUid: owner.caseUid, runUid, runId: 'R-1', runStatus: 'RUNNING', endsAt: ENDS, kind: 'THEFT', cityCaseId: 'K-2', isClosed: false,
      parentCaseUid: rel.caseUid, parentOutcome: 'RECOVERED', parentFreezes: [{ freeze_id: 'FZ-1', account_id: 'NB-4471', amount: 50_000, kind: 'PERMANENT', basis: 'NB-M03', status: 'ACTIVE', expires_at: null, accepted_at: AT }],
      theftRefs: ['TX-1'], messages: [{ message: { id: 'MSG-OWN' }, reading: {}, sentToCity: true }] as unknown as CaseFile['messages'], evidence: [], files: new Map(), actions: [], freezes: [], lastResult: null,
    },
    {
      kind: 'THEFT', sourceAccount: 'BC-1029', ownerName: 'Rahima Khatun', callerOwnsSource: true, claimedAmount: 50_000, isInferred: false,
      thefts: [{ ...pay('TX-1', AT, 'BC-1029', 'NB-4471', 50_000), signals: [], estimate: 0.9 }],
      trace: { flows: [], holdings: [{ accountId: 'NB-4471', stolen: 50_000, byTheft: { 'TX-1': 50_000 } }], cashedOut: 0 },
      accounts: [{ accountId: 'NB-4471', bank: 'NEON', type: 'PERSONAL', stolen: 50_000, arrivals: ['TX-1'], signals: [], basis: [], decision: 'FROZEN', amount: 0, requests: [], rule: null, evidence: [], missing: [], estimate: 0.9, explanation: '' }],
      uncertain: [],
    },
    AT,
  );
  assert.equal(closing?.outcome, 'DUPLICATE');

  // 3. Two unrelated logged-in customers with the same name do NOT merge
  const personA = await attachToCase(db, { runUid, messageId: 'MSG-A', kind: 'THEFT', ownerName: 'Karim Uddin', customerId: 'C-501', sourceAccount: 'BC-5001', claimedAmount: 20_000, theftRefs: [] });
  const personB = await attachToCase(db, { runUid, messageId: 'MSG-B', kind: 'THEFT', ownerName: 'Karim Uddin', customerId: 'C-502', sourceAccount: 'BC-5002', claimedAmount: 20_000, theftRefs: [] });
  assert.notEqual(personA.caseUid, personB.caseUid);
});

test('P3.8: bank visibility is applied before pagination across >200 cases and freezes, and bank reports hide foreign account history', async () => {
  await db.query('TRUNCATE runs, users, sessions CASCADE');
  const city = await startFakeCity();
  const pw = 'strong-test-password';
  const service = await createService({
    cityUrl: city.url, cityKey: 'k', databaseUrl, port: 0, llmKey: null,
    llmModels: { text: 't', vision: 'v', backup: 'b' }, isProduction: false,
    firstLogins: [
      { email: 'admin@p3.test', name: 'Admin', bank: null, password: pw },
      { email: 'neon@p3.test', name: 'Neon Officer', bank: 'NEON', password: pw },
      { email: 'bcb@p3.test', name: 'BCB Officer', bank: 'BCB', password: pw },
      { email: 'sky@p3.test', name: 'Sky Officer', bank: 'SKY', password: pw },
    ],
  });
  try {
    const runUid = (await db.query(`INSERT INTO runs (city_url, run_id, status, ends_at) VALUES ($1, 'R-1', 'ENDED', $2) RETURNING run_uid`, [city.url, ENDS])).rows[0].run_uid;
    // Insert 5 older NEON cases FIRST, then 205 newer BCB cases (>200 global limit!)
    const neonIds: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const opened = new Date(Date.parse('2027-01-01T20:00:00+06:00') + i * 60_000);
      const c = (await db.query(`INSERT INTO cases (run_uid, kind, owner_name, opened_at) VALUES ($1, 'THEFT', $2, $3) RETURNING case_uid`, [runUid, `Neon Victim ${i}`, opened])).rows[0].case_uid;
      neonIds.push(c);
      await db.query(`INSERT INTO events (run_uid, n, kind, city_time, payload, status) VALUES ($1, $2, 'MESSAGE', $3, $4, 'DONE')`,
        [runUid, i, opened, { run_id: 'R-1', n: i, kind: 'MESSAGE', at: opened.toISOString(), id: `MSG-N${i}`, bank: 'NEON', customer: { id: `CN-${i}`, name: `Neon Victim ${i}`, accounts: [`NB-100${i}`] }, text: 'help', transfer_ref: null, attachments: [] }]);
      await db.query(`INSERT INTO case_messages (run_uid, message_id, case_uid) VALUES ($1, $2, $3)`, [runUid, `MSG-N${i}`, c]);
      await db.query(`INSERT INTO freezes (run_uid, freeze_id, case_uid, account_id, amount, kind, basis, status, accepted_at) VALUES ($1, $2, $3, $4, 10000, 'PERMANENT', 'NB-M03', 'ACTIVE', $5)`,
        [runUid, `FZ-N${i}`, c, `NB-200${i}`, opened]);
    }
    for (let i = 1; i <= 205; i++) {
      const opened = new Date(Date.parse('2027-01-01T21:00:00+06:00') + i * 1000);
      const n = 100 + i;
      const c = (await db.query(`INSERT INTO cases (run_uid, kind, owner_name, opened_at) VALUES ($1, 'THEFT', $2, $3) RETURNING case_uid`, [runUid, `BCB Victim ${i}`, opened])).rows[0].case_uid;
      await db.query(`INSERT INTO events (run_uid, n, kind, city_time, payload, status) VALUES ($1, $2, 'MESSAGE', $3, $4, 'DONE')`,
        [runUid, n, opened, { run_id: 'R-1', n, kind: 'MESSAGE', at: opened.toISOString(), id: `MSG-B${i}`, bank: 'BCB', customer: { id: `CB-${i}`, name: `BCB Victim ${i}`, accounts: ['BC-1000'] }, text: 'help', transfer_ref: null, attachments: [] }]);
      await db.query(`INSERT INTO case_messages (run_uid, message_id, case_uid) VALUES ($1, $2, $3)`, [runUid, `MSG-B${i}`, c]);
    }

    const login = async (email: string) => String((await service.inject({ method: 'POST', url: '/api/login', payload: { email, password: pw } })).headers['set-cookie'] ?? '').split(';')[0]!;
    const neonCookie = await login('neon@p3.test');
    const skyCookie = await login('sky@p3.test');

    // NEON officer reaches ALL 5 older NEON cases across pages even though 205 newer BCB cases exist
    const p1 = (await service.inject({ method: 'GET', url: '/api/cases?paged=1&limit=2&offset=0', headers: { cookie: neonCookie } })).json();
    const p2 = (await service.inject({ method: 'GET', url: '/api/cases?paged=1&limit=2&offset=2', headers: { cookie: neonCookie } })).json();
    const p3 = (await service.inject({ method: 'GET', url: '/api/cases?paged=1&limit=2&offset=4', headers: { cookie: neonCookie } })).json();
    assert.deepEqual([p1.total, p1.items.length, p1.hasMore], [5, 2, true]);
    assert.deepEqual([p2.items.length, p2.hasMore], [2, true]);
    assert.deepEqual([p3.items.length, p3.hasMore], [1, false]);
    const collected = [...p1.items, ...p2.items, ...p3.items].map((c: { caseUid: string }) => c.caseUid);
    assert.deepEqual(collected, [...neonIds].reverse(), 'deterministic newest-first ordering across pages');

    // Freezes pagination for NEON reaches all 5 NEON freezes with accurate totalHeld
    const f1 = (await service.inject({ method: 'GET', url: '/api/freezes?paged=1&limit=2&offset=0', headers: { cookie: neonCookie } })).json();
    assert.deepEqual([f1.total, f1.totalHeld, f1.items.length, f1.hasMore], [5, 50_000, 2, true]);

    // Unrelated bank (SKY) sees zero cases and zero freezes
    const skyCases = (await service.inject({ method: 'GET', url: '/api/cases?paged=1&limit=50&offset=0', headers: { cookie: skyCookie } })).json();
    assert.deepEqual([skyCases.total, skyCases.items.length], [0, 0]);
    const skyFreezes = (await service.inject({ method: 'GET', url: '/api/freezes?paged=1&limit=50&offset=0', headers: { cookie: skyCookie } })).json();
    assert.deepEqual([skyFreezes.total, skyFreezes.items.length], [0, 0]);

    // Pending and suspended officers stay blocked on paginated endpoints
    await service.inject({ method: 'POST', url: '/api/signup', payload: { email: 'pending@p3.test', name: 'Pending', bank: 'NEON', password: pw } });
    const pendingCookie = await login('pending@p3.test');
    assert.equal((await service.inject({ method: 'GET', url: '/api/cases?paged=1&limit=20&offset=0', headers: { cookie: pendingCookie } })).statusCode, 403);
    assert.equal((await service.inject({ method: 'GET', url: '/api/freezes?paged=1&limit=20&offset=0', headers: { cookie: pendingCookie } })).statusCode, 403);

    const adminCookie = await login('admin@p3.test');
    await service.inject({ method: 'POST', url: '/api/admin/banks/NEON/suspend', headers: { cookie: adminCookie } });
    assert.equal((await service.inject({ method: 'GET', url: '/api/cases?paged=1&limit=20&offset=0', headers: { cookie: neonCookie } })).statusCode, 403);
    assert.equal((await service.inject({ method: 'GET', url: '/api/freezes?paged=1&limit=20&offset=0', headers: { cookie: neonCookie } })).statusCode, 403);
  } finally {
    await service.close();
    city.close();
  }
});

test('P1.1 (mixed funds): freeze covering mixed stolen and clean funds refuses release', () => {
  const employer = [
    pay('TX-S1', '2026-10-01T10:00:00+06:00', 'BC-9000', 'NB-5000', 10_000, 'salary'),
    pay('TX-S2', '2026-11-01T10:00:00+06:00', 'BC-9000', 'NB-5000', 10_000, 'salary'),
    pay('TX-S3', '2026-12-01T10:00:00+06:00', 'BC-9000', 'NB-5000', 10_000, 'salary'),
  ];
  const stolen = pay('TX-STOLEN', '2026-12-31T21:00:00+06:00', 'BC-1111', 'NB-5000', 6_000);
  const salary = pay('TX-S4', '2026-12-31T21:30:00+06:00', 'BC-9000', 'NB-5000', 10_000, 'salary');
  const freeze: CityFreeze = { freeze_id: 'FZ-MIX', account_id: 'NB-5000', amount: 10_000, kind: 'PERMANENT', basis: null, status: 'ACTIVE' };
  const holder = acct('NB-5000', [...employer, stolen, salary], [freeze]);

  const resolution = resolveFrozenPayments(holder, freeze, { stolenRefs: new Set(['TX-STOLEN']), freezeBefore: STARTS });
  assert.equal(resolution.status, 'AMBIGUOUS');
  assert.ok(resolution.payments.some((p) => p.ref === 'TX-STOLEN'));
  const score = estimate(scoreReleaseResolution(holder, resolution, { text: 'salary' }, new Set(['TX-STOLEN'])));
  assert.ok(score < RELEASE_FROM, `mixed funds must refuse release, got ${score}`);
});

test('P1.2 (policy/amount change & UNKNOWN guard): lower amount supersedes PLANNED freeze and UNKNOWN blocks duplicate', async () => {
  await db.query('TRUNCATE runs CASCADE');
  const sent: { request: ActionRequest; key: string }[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url!.endsWith('/actions')) {
        sent.push({ request: JSON.parse(Buffer.concat(chunks).toString('utf8')) as ActionRequest, key: String(req.headers['idempotency-key'] ?? '') });
        return res.end(JSON.stringify({ action_id: `A-${sent.length}`, ready_at: ENDS }));
      }
      if (/\/runs\/[^/]+$/.test(req.url!)) return res.end(JSON.stringify({ at: AT, status: 'RUNNING', ends_at: ENDS, cases: [{ case_id: 'K-1', message_ids: ['MSG-1'], action_ids: ['A-STRANGER-1', 'A-STRANGER-2'] }] }));
      if (/\/actions\/A-STRANGER/.test(req.url!)) return res.end(JSON.stringify({ action_id: req.url!.split('/').at(-1), type: 'REQUEST_FREEZE', ready_at: ENDS, result: null }));
      res.end('{}');
    });
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const cityUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const source = simulatorSource(cityUrl, 'k');
    const runUid = (await db.query(`INSERT INTO runs (city_url, source_hash, run_id, status, starts_at, ends_at, seconds_per_minute) VALUES ($1, $2, 'R-1', 'RUNNING', $3, $4, 9) RETURNING run_uid`, [cityUrl, source.sourceHash, STARTS, ENDS])).rows[0].run_uid;
    const msg = { run_id: 'R-1', n: 2, kind: 'MESSAGE', at: AT, id: 'MSG-1', bank: 'BCB', customer: { id: 'C-1', name: 'Owner', accounts: ['BC-1000'] }, text: 'stolen', transfer_ref: 'TX-1', attachments: [] };
    await db.query(`INSERT INTO events (run_uid, n, kind, city_time, payload, status) VALUES ($1, 2, 'MESSAGE', $2, $3, 'DONE')`, [runUid, AT, msg]);
    await db.query(`INSERT INTO readings (run_uid, source_id, kind, reading, method) VALUES ($1, 'MSG-1', 'MESSAGE', $2, 'LLM')`, [runUid, { language: 'ENGLISH', intent: 'REPORT_LOSS', lossKind: 'UNAUTHORIZED', concerns: 'OWN_ACCOUNT', otherPerson: null, amount: 50_000, summary: 'Theft', givesOrders: false, uncertain: [], transferIds: ['TX-1'], accountIds: [] }]);
    const caseUid = (await db.query(`INSERT INTO cases (run_uid, kind, city_case_id, owner_name) VALUES ($1, 'THEFT', 'K-1', 'Owner') RETURNING case_uid`, [runUid])).rows[0].case_uid;
    await db.query(`INSERT INTO case_messages (run_uid, message_id, case_uid, sent_to_city) VALUES ($1, 'MSG-1', $2, true)`, [runUid, caseUid]);
    // Stale PLANNED freeze on NB-2000 for 50,000 under NB-M03, plus an unresolved UNKNOWN freeze on DW-3000
    await db.query(`INSERT INTO actions (case_uid, key, type, request, status) VALUES
      ($1, 'freeze:NB-2000:1:1', 'REQUEST_FREEZE', $2, 'PLANNED'),
      ($1, 'freeze:DW-3000:1:1', 'REQUEST_FREEZE', $3, 'UNKNOWN')`,
      [caseUid, { type: 'REQUEST_FREEZE', account_id: 'NB-2000', amount: 50_000, basis: 'NB-M03', evidence: ['TX-1'] },
        { type: 'REQUEST_FREEZE', account_id: 'DW-3000', amount: 20_000, basis: 'DW-C11', evidence: ['TX-2'] }]);

    const newRule: RuleOption = { basis: 'NB-C99', freezeKind: 'PERMANENT', evidence: ['TRACE'], requestLimit: null, repeatRequests: 'ALLOWED', durationMinutes: null, channel: null, quote: '' };
    const dwRule: RuleOption = { basis: 'DW-C11', freezeKind: 'PERMANENT', evidence: ['TRACE'], requestLimit: null, repeatRequests: 'ALLOWED', durationMinutes: null, channel: null, quote: '' };
    const stubInvestigator = {
      assess: async (): Promise<TheftInvestigation> => ({
        kind: 'THEFT', sourceAccount: 'BC-1000', ownerName: 'Owner', callerOwnsSource: true, claimedAmount: 70_000, isInferred: false,
        thefts: [{ ...pay('TX-1', AT, 'BC-1000', 'NB-2000', 50_000), signals: [], estimate: 0.9 }],
        trace: { flows: [], holdings: [{ accountId: 'NB-2000', stolen: 30_000, byTheft: { 'TX-1': 30_000 } }, { accountId: 'DW-3000', stolen: 20_000, byTheft: { 'TX-1': 20_000 } }], cashedOut: 0 },
        accounts: [
          { accountId: 'NB-2000', bank: 'NEON', type: 'PERSONAL', stolen: 30_000, arrivals: ['TX-1'], sourceThefts: ['TX-1'], signals: [], basis: [], decision: 'FREEZE', amount: 30_000, requests: [30_000], rule: newRule, evidence: ['TX-1'], missing: [], estimate: 0.9, explanation: 'Lower amount & new policy' },
          { accountId: 'DW-3000', bank: 'DOEL', type: 'PERSONAL', stolen: 20_000, arrivals: ['TX-2'], sourceThefts: ['TX-1'], signals: [], basis: [], decision: 'FREEZE', amount: 20_000, requests: [20_000], rule: dwRule, evidence: ['TX-2'], missing: [], estimate: 0.9, explanation: 'Still unknown' },
        ],
        uncertain: [],
      }),
      rules: async () => [],
    } as unknown as Investigator;
    const city = new CityClient(cityUrl, 'k');
    const llm = new Llm(db, null, { text: 't', vision: 'v', backup: 'b' });
    const manager = new CaseManager({ db, city, source, clock: new CityClock(db, city), investigator: stubInvestigator, answerer: new Answerer(db, city, llm), llm, log: quiet });

    manager.look(caseUid);
    await manager.stop();

    // Old NB-2000 50,000 NB-M03 plan was superseded; new NB-2000 30,000 NB-C99 plan was sent; NO duplicate DW-3000 freeze was sent!
    const oldRow = (await db.query(`SELECT status, superseded_reason FROM actions WHERE case_uid = $1 AND key = 'freeze:NB-2000:1:1'`, [caseUid])).rows[0];
    assert.equal(oldRow.status, 'SUPERSEDED');
    assert.match(oldRow.superseded_reason, /30,000|NB-C99/);
    assert.ok(sent.some(({ request }) => request.type === 'REQUEST_FREEZE' && request.account_id === 'NB-2000' && request.amount === 30_000 && request.basis === 'NB-C99'));
    assert.ok(!sent.some(({ request }) => request.type === 'REQUEST_FREEZE' && request.account_id === 'DW-3000'), 'UNKNOWN freeze must block duplicate freeze');
  } finally {
    server.close();
  }
});

test('P1.3 (LIST_REQUESTS, parallel approvals, duplicate/early ACTION_RESULT): unambiguous recovery and idempotent results', async () => {
  await db.query('TRUNCATE runs CASCADE');
  // Pure correlation on parallel ESCALATE and CONFIRM_FREEZE arriving out of order
  const esc1 = { action_uid: 'e1', case_uid: 'c', key: 'approve:BC-1:120000', status: 'UNKNOWN', tries: 1, city_action_id: null, ready_at: null, result: null, error: null, request: { type: 'ESCALATE', account_id: 'BC-1', amount: 120_000, evidence: ['TX-1'] } } as Action;
  const esc2 = { action_uid: 'e2', case_uid: 'c', key: 'approve:BC-2:150000', status: 'UNKNOWN', tries: 1, city_action_id: null, ready_at: null, result: null, error: null, request: { type: 'ESCALATE', account_id: 'BC-2', amount: 150_000, evidence: ['TX-2'] } } as Action;
  const escCorr = correlateGroup([esc1, esc2], [
    { action_id: 'A-E2', type: 'ESCALATE', ready_at: ENDS, result: { status: 'APPROVED', account_id: 'BC-2', amount: 150_000, evidence_id: 'AP-2' } },
    { action_id: 'A-E1', type: 'ESCALATE', ready_at: ENDS, result: { status: 'APPROVED', account_id: 'BC-1', amount: 120_000, evidence_id: 'AP-1' } },
  ]);
  assert.equal(escCorr.matched.find((m) => m.action.action_uid === 'e1')?.stranger.action_id, 'A-E1');
  assert.equal(escCorr.matched.find((m) => m.action.action_uid === 'e2')?.stranger.action_id, 'A-E2');

  // LIST_REQUESTS resolves two concurrent timed-out REQUEST_FREEZE actions even when one was REJECTED (no freeze_id)
  const server: Server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (/\/runs\/[^/]+$/.test(req.url!)) return res.end(JSON.stringify({ at: AT, status: 'RUNNING', ends_at: ENDS, cases: [{ case_id: 'K-1', message_ids: [], action_ids: ['A-REJ', 'A-PEND'] }] }));
    if (req.url!.endsWith('/actions/A-REJ')) return res.end(JSON.stringify({ action_id: 'A-REJ', type: 'REQUEST_FREEZE', started_at: '2027-01-01T23:05:00+06:00', ready_at: ENDS, result: { status: 'REJECTED', reason: 'OVER_LIMIT' } }));
    if (req.url!.endsWith('/actions/A-PEND')) return res.end(JSON.stringify({ action_id: 'A-PEND', type: 'REQUEST_FREEZE', started_at: '2027-01-01T23:06:00+06:00', ready_at: ENDS, result: null }));
    if (req.url!.endsWith('/freezes/FZ-OK')) return res.end(JSON.stringify({ freeze_id: 'FZ-OK', account_id: 'NB-2000', amount: 25_000, kind: 'PERMANENT', basis: 'NB-M03', status: 'ACTIVE' }));
    res.end('{}');
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const cityUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const runUid = (await db.query(`INSERT INTO runs (city_url, run_id) VALUES ($1, 'R-1') RETURNING run_uid`, [cityUrl])).rows[0].run_uid;
    const caseUid = (await db.query(`INSERT INTO cases (run_uid, kind) VALUES ($1, 'THEFT') RETURNING case_uid`, [runUid])).rows[0].case_uid;
    await db.query(`INSERT INTO actions (case_uid, key, type, request, status) VALUES
      ($1, 'freeze:DW-1:1:1', 'REQUEST_FREEZE', $2, 'UNKNOWN'),
      ($1, 'freeze:NB-2000:1:1', 'REQUEST_FREEZE', $3, 'UNKNOWN')`,
      [caseUid, { type: 'REQUEST_FREEZE', account_id: 'DW-1', amount: 60_000, basis: 'DW-C11', evidence: ['TX-1'] },
        { type: 'REQUEST_FREEZE', account_id: 'NB-2000', amount: 25_000, basis: 'NB-M03', evidence: ['TX-2'] }]);
    // Completed LIST_REQUESTS result is present on the case
    await db.query(`INSERT INTO actions (case_uid, key, type, request, status, result) VALUES ($1, 'list_requests:1', 'LIST_REQUESTS', '{"type":"LIST_REQUESTS"}'::jsonb, 'DONE', $2)`,
      [caseUid, {
        requests: [
          { sent_at: '2027-01-01T23:05:00+06:00', account_id: 'DW-1', amount: 60_000, basis: 'DW-C11', status: 'REJECTED', reason: 'OVER_LIMIT' },
          { sent_at: '2027-01-01T23:06:00+06:00', account_id: 'NB-2000', amount: 25_000, basis: 'NB-M03', status: 'PENDING' },
        ],
      }]);
    // Early-arriving ACTION_RESULT for A-REJ sits backed-off in PENDING
    await db.query(`INSERT INTO events (run_uid, n, kind, city_time, payload, status, next_attempt_at) VALUES ($1, 10, 'ACTION_RESULT', $2, $3, 'PENDING', now() + interval '5 minutes')`,
      [runUid, AT, { run_id: 'R-1', n: 10, kind: 'ACTION_RESULT', at: AT, action_id: 'A-REJ', result: { status: 'REJECTED', reason: 'OVER_LIMIT' } }]);

    const city = new CityClient(cityUrl, 'k');
    const sender = new ActionSender(db, city, quiet);
    await sender.reconcileUnknown(caseUid, { runId: 'R-1', cityCaseId: 'K-1' });
    const rows = new Map((await db.query(`SELECT key, status, city_action_id FROM actions WHERE case_uid = $1 AND type = 'REQUEST_FREEZE'`, [caseUid])).rows.map((r) => [r.key, r]));
    assert.equal(rows.get('freeze:DW-1:1:1').city_action_id, 'A-REJ');
    assert.equal(rows.get('freeze:NB-2000:1:1').city_action_id, 'A-PEND');
    // Early backed-off ACTION_RESULT was woken immediately
    const ev = (await db.query(`SELECT next_attempt_at <= now() + interval '1 second' AS ready FROM events WHERE run_uid = $1 AND n = 10`, [runUid])).rows[0];
    assert.equal(ev.ready, true);

    // Duplicate ACTION_RESULT delivery produces one DONE result and one RESULT step
    const looked: string[] = [];
    const stubTools = {
      db, city, reader: {} as never,
      investigator: { rules: async () => [] } as unknown as Investigator,
      cases: { look: (id: string) => looked.push(id) } as unknown as CaseManager,
    };
    const evPayload = { run_id: 'R-1', n: 11, kind: 'ACTION_RESULT' as const, at: AT, action_id: 'A-PEND', result: { status: 'ACCEPTED' as const, freeze_id: 'FZ-OK', kind: 'PERMANENT' as const } };
    await receiveResult(stubTools, runUid, evPayload);
    await receiveResult(stubTools, runUid, evPayload);
    const steps = (await db.query(`SELECT count(*)::int AS n FROM case_steps WHERE case_uid = $1 AND kind = 'RESULT'`, [caseUid])).rows[0].n;
    assert.equal(steps, 1, 'duplicate ACTION_RESULT must add only one RESULT step');
    const freezes = (await db.query(`SELECT freeze_id, traced_refs FROM freezes WHERE run_uid = $1`, [runUid])).rows;
    assert.equal(freezes.length, 1);
    assert.deepEqual(freezes[0].traced_refs, ['TX-2']);
  } finally {
    server.close();
  }
});

test('P2.5 (run instance reuse & overlapping runs): new R-1 retires old R-1 pending work without touching overlapping R-2', async () => {
  await db.query('TRUNCATE runs CASCADE');
  const source = simulatorSource('http://sim.test:12027', 'same-key');
  const r1Old = await findOrCreateRun(db, source, { run_id: 'R-1', n: 1, kind: 'BANK_JOINED', at: AT, bank: 'BCB', token: 'old-tok-1' });
  await db.query(`INSERT INTO events (run_uid, n, kind, city_time, payload, status) VALUES ($1, 1, 'BANK_JOINED', $2, $3, 'DONE'), ($1, 2, 'MESSAGE', $2, '{}'::jsonb, 'PENDING')`,
    [r1Old, AT, { run_id: 'R-1', n: 1, kind: 'BANK_JOINED', at: AT, bank: 'BCB', token: 'old-tok-1' }]);
  const oldCase = (await db.query(`INSERT INTO cases (run_uid, kind) VALUES ($1, 'THEFT') RETURNING case_uid`, [r1Old])).rows[0].case_uid;
  await db.query(`INSERT INTO actions (case_uid, key, type, request, status) VALUES ($1, 'freeze:NB-1:1:1', 'REQUEST_FREEZE', '{"type":"REQUEST_FREEZE"}'::jsonb, 'PLANNED')`, [oldCase]);

  const r2 = await findOrCreateRun(db, source, { run_id: 'R-2', n: 1, kind: 'BANK_JOINED', at: AT, bank: 'NEON', token: 'r2-tok-1' });
  await db.query(`UPDATE runs SET status = 'RUNNING' WHERE run_uid = ANY($1)`, [[r1Old, r2]]);
  await db.query(`INSERT INTO events (run_uid, n, kind, city_time, payload, status) VALUES ($1, 2, 'MESSAGE', $2, '{}'::jsonb, 'PENDING')`, [r2, AT]);

  // A new Test Runner instance reuses R-1 with a new token
  const r1New = await findOrCreateRun(db, source, { run_id: 'R-1', n: 1, kind: 'BANK_JOINED', at: AT, bank: 'BCB', token: 'new-tok-1' });
  assert.notEqual(r1New, r1Old);
  assert.equal((await db.query(`SELECT status FROM runs WHERE run_uid = $1`, [r1Old])).rows[0].status, 'GONE');
  assert.equal((await db.query(`SELECT status FROM events WHERE run_uid = $1 AND n = 2`, [r1Old])).rows[0].status, 'FAILED');
  assert.equal((await db.query(`SELECT status FROM actions WHERE case_uid = $1`, [oldCase])).rows[0].status, 'SUPERSEDED');
  // Overlapping R-2 stays RUNNING with its PENDING event untouched
  assert.equal((await db.query(`SELECT status FROM runs WHERE run_uid = $1`, [r2])).rows[0].status, 'RUNNING');
  assert.equal((await db.query(`SELECT status FROM events WHERE run_uid = $1 AND n = 2`, [r2])).rows[0].status, 'PENDING');
});

test('P2.6 (late CALLER_UPDATE after closure): persists evidence, logs reassessment, and wakes case', async () => {
  await db.query('TRUNCATE runs CASCADE');
  const runUid = (await db.query(`INSERT INTO runs (city_url, run_id, status) VALUES ('x', 'R-1', 'RUNNING') RETURNING run_uid`)).rows[0].run_uid;
  const caseUid = (await db.query(`INSERT INTO cases (run_uid, kind, closed_at, outcome) VALUES ($1, 'THEFT', $2, 'PARTIAL') RETURNING case_uid`, [runUid, AT])).rows[0].case_uid;
  await db.query(`INSERT INTO case_messages (run_uid, message_id, case_uid) VALUES ($1, 'MSG-1', $2)`, [runUid, caseUid]);

  const looked: string[] = [];
  await receiveUpdate(
    {
      db, city: {} as CityClient,
      reader: { message: async () => ({ reading: { language: 'ENGLISH', intent: 'OTHER', lossKind: 'UNAUTHORIZED', concerns: 'OWN_ACCOUNT', otherPerson: null, amount: null, summary: 'Late GD', givesOrders: false, uncertain: [], transferIds: [], accountIds: [] } }) } as never,
      investigator: {} as Investigator,
      cases: { look: (id: string) => looked.push(id) } as unknown as CaseManager,
    },
    runUid,
    { run_id: 'R-1', n: 9, kind: 'CALLER_UPDATE', at: AT, message_id: 'MSG-1', info: 'POLICE_REPORT', evidence_id: 'ST-LATE', text: 'Here is the GD copy', attachments: [] },
    9,
  );
  assert.deepEqual(looked, [caseUid]);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM evidence WHERE case_uid = $1 AND evidence_id = 'ST-LATE'`, [caseUid])).rows[0].n, 1);
  const step = (await db.query(`SELECT summary FROM case_steps WHERE case_uid = $1 AND kind = 'RESULT'`, [caseUid])).rows[0];
  assert.match(step.summary, /after case closed/i);
});

test('Live notices: creating, replacing, and deleting a notice immediately changes Answerer replies', async () => {
  await db.query('TRUNCATE runs, notices CASCADE');
  const city = await startFakeCity();
  try {
    const runUid = (await db.query(`INSERT INTO runs (city_url, run_id, status) VALUES ($1, 'R-1', 'RUNNING') RETURNING run_uid`, [city.url])).rows[0].run_uid;
    const provider = {
      ask: async ({ text }: { text: string }) => {
        if (text.startsWith('Documents:')) {
          return { json: JSON.stringify({ documentIds: [], needsOwnAccounts: false }), inputTokens: 10, outputTokens: 5 };
        }
        const raw = text.slice('Sources:\n'.length, text.indexOf('\n\nThe customer'));
        const sources = JSON.parse(raw) as { notices: { body: string }[] };
        const answer = sources.notices[0]?.body ?? 'No current outage notice is posted.';
        return { json: JSON.stringify({ answer }), inputTokens: 20, outputTokens: 10 };
      },
    };
    const llm = new Llm(db, provider, { text: 't', vision: 'v', backup: 'b' });
    const answerer = new Answerer(db, new CityClient(city.url, 'k'), llm);
    const msg = { run_id: 'R-1', n: 1, kind: 'MESSAGE' as const, at: AT, id: 'M-1', bank: 'NEON', customer: { id: 'C-1', name: 'A', accounts: ['NB-1'] }, text: 'Is the mobile app down?', transfer_ref: null, attachments: [] };
    const reading = { language: 'ENGLISH' as const, intent: 'QUESTION' as const, lossKind: null, concerns: 'OWN_ACCOUNT' as const, otherPerson: null, amount: null, summary: 'App outage question', givesOrders: false, uncertain: [], transferIds: [], accountIds: [] };

    const noticeId = (await db.query(`INSERT INTO notices (bank, title, body) VALUES ('NEON', 'App maintenance', 'NEON app maintenance ends at 02:00 AM.') RETURNING id`)).rows[0].id;
    const first = await answerer.answer(runUid, msg, reading, AT);
    assert.match(first.text, /02:00 AM/);
    assert.ok(first.documents.includes(`NOTICE-${noticeId}`));

    await db.query(`UPDATE notices SET body = 'NEON app maintenance is extended until 03:30 AM.' WHERE id = $1`, [noticeId]);
    const second = await answerer.answer(runUid, msg, reading, AT);
    assert.match(second.text, /03:30 AM/);

    await db.query(`DELETE FROM notices WHERE id = $1`, [noticeId]);
    const third = await answerer.answer(runUid, msg, reading, AT);
    assert.match(third.text, /No current outage notice/);
    assert.ok(!third.documents.includes(`NOTICE-${noticeId}`));
  } finally {
    city.close();
  }
});
