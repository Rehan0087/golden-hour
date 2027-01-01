import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { createService } from '../src/service.ts';
import { emptyDatabase, startFakeCity, type FakeCity } from './helpers.ts';

const AT = '2027-01-01T23:10:00+06:00';
const PASSWORD = 'a-long-password';
let city: FakeCity, db: pg.Pool, service: FastifyInstance, caseUid: string, runUid: string;

const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, cookie = '', payload?: object) =>
  service.inject({ method, url, headers: { cookie }, ...(payload && { payload }) });
const login = async (email: string, password = PASSWORD) => {
  const answer = await call('POST', '/api/login', '', { email, password });
  return String(answer.headers['set-cookie'] ?? '').split(';')[0]!;
};

/** Rahima (BCB) lost money. It went through a BCB account to one at Neon and one at Doel. Skyline has no part in it. */
const signal = (text: string) => ({ code: 'X', weight: 1, text });
const flow = (ref: string, from: string, to: string, amount: number) => ({ ref, at: AT, from, to, amount, stolen: amount, byTheft: {} });
const account = (accountId: string, bank: string, stolen: number) => ({
  accountId, bank, type: 'PERSONAL', stolen, arrivals: [], estimate: 0.9, decision: 'FREEZE', amount: stolen, requests: [], rule: null, evidence: [], missing: [], basis: ['FAR_ABOVE_OWN_HISTORY'],
  explanation: 'Reason', signals: [signal(`BC-2207 sent ${stolen} to ${accountId} in TX-200`)],
});
const RESULT = {
  kind: 'THEFT', sourceAccount: 'BC-1029', ownerName: 'Rahima Khatun', callerOwnsSource: true, claimedAmount: 85_000, uncertain: ['Unsure about NB-4471'],
  thefts: [{ ref: 'TX-100', at: AT, amount: 85_000, from: 'BC-1029', to: 'BC-2207', memo: '', dealtBefore: false, estimate: 0.9, signals: [signal('The caller owns BC-1029')] }],
  trace: { flows: [flow('TX-100', 'BC-1029', 'BC-2207', 85_000), flow('TX-200', 'BC-2207', 'NB-4471', 50_000), flow('TX-300', 'BC-2207', 'DW-0090', 35_000)], holdings: [{ accountId: 'NB-4471', stolen: 50_000, byTheft: {} }, { accountId: 'DW-0090', stolen: 35_000, byTheft: {} }], cashedOut: 0 },
  accounts: [account('BC-2207', 'BCB', 0), account('NB-4471', 'NEON', 50_000), account('DW-0090', 'DOEL', 35_000)],
};
const VICTIM_SECRETS = ['Rahima', 'BC-1029', 'BC-2207', 'DW-0090', 'my secret story', 'TX-100', 'TX-300'];

before(async () => {
  city = await startFakeCity();
  const databaseUrl = await emptyDatabase('golden_hour_test_portal');
  const logins = [['admin@x.test', null], ['bcb@x.test', 'BCB'], ['neon@x.test', 'NEON'], ['sky@x.test', 'SKY']] as const;
  service = await createService({
    cityUrl: city.url, cityKey: 'k', databaseUrl, port: 0, llmKey: null, llmModels: { text: 't', vision: 'v', backup: 'b' }, isProduction: false,
    firstLogins: logins.map(([email, bank]) => ({ email, bank, name: email, password: PASSWORD })),
  });
  db = new pg.Pool({ connectionString: databaseUrl });
  runUid = (await db.query(`INSERT INTO runs (city_url, run_id, status, ends_at) VALUES ('x', 'R-1', 'ENDED', $1) RETURNING run_uid`, [AT])).rows[0].run_uid;
  const message = { run_id: 'R-1', n: 6, kind: 'MESSAGE', at: AT, id: 'MSG-1', bank: 'BCB', customer: { id: 'C-1', name: 'Rahima Khatun', accounts: ['BC-1029'] }, text: 'my secret story', transfer_ref: 'TX-100', attachments: [] };
  await db.query(`INSERT INTO events (run_uid, n, kind, city_time, payload, status) VALUES ($1, 6, 'MESSAGE', $2, $3, 'DONE')`, [runUid, AT, message]);
  await db.query(`INSERT INTO readings (run_uid, source_id, kind, reading, method) VALUES ($1, 'MSG-1', 'MESSAGE', '{}', 'LLM')`, [runUid]);
  caseUid = (await db.query(`INSERT INTO cases (run_uid, kind, owner_name, closed_at, outcome, message_to_caller, report_to_bank) VALUES ($1, 'THEFT', 'Rahima Khatun', $2, 'PARTIAL', 'To Rahima', 'BC-1029 to NB-4471') RETURNING case_uid`, [runUid, AT])).rows[0].case_uid;
  await db.query(`INSERT INTO case_messages (run_uid, message_id, case_uid) VALUES ($1, 'MSG-1', $2)`, [runUid, caseUid]);
  await db.query('INSERT INTO investigations (case_uid, city_time, result) VALUES ($1, $2, $3)', [caseUid, AT, RESULT]);
  for (const [kind, summary] of [['MESSAGE', 'MSG-1 opened this case'], ['RESULT', 'ask:HOW_IT_HAPPENED: AVAILABLE, "my secret story NB-4471"'], ['ACTION', 'Ask for a freeze in NB-4471'], ['ACTION', 'Ask for a freeze in DW-0090'], ['CLOSED', 'Closed as PARTIAL. Told the caller: Rahima, my secret story']])
    await db.query('INSERT INTO case_steps (case_uid, city_time, kind, summary) VALUES ($1, $2, $3, $4)', [caseUid, AT, kind, summary]);
  for (const [id, accountId, amount, basis] of [['FZ-1', 'NB-4471', 50_000, 'NB-C14'], ['FZ-2', 'DW-0090', 35_000, 'DW-C11']])
    await db.query(`INSERT INTO freezes (run_uid, freeze_id, case_uid, account_id, amount, kind, basis, status) VALUES ($1, $2, $3, $4, $5, 'PERMANENT', $6, 'ACTIVE')`, [runUid, id, caseUid, accountId, amount, basis]);
  await db.query(`INSERT INTO documents (id, issuer, title, issued, effective, body) VALUES ('NB-1', 'NEON', 'Neon only', '2026-01-01', '2026-01-01', 'x'), ('CN-1', 'CITY', 'For all', '2026-01-01', '2026-01-01', 'x')`);
});
after(async () => { await service.close(); await db.end(); city.close(); });

test('password guessing is stopped', async () => {
  const codes = [];
  for (let guess = 0; guess < 11; guess++) codes.push((await call('POST', '/api/login', '', { email: 'nobody@x.test', password: `guess ${guess}` })).statusCode);
  assert.deepEqual([codes[0], codes.at(-1)], [401, 429]);
});

test('nothing opens without signing in, and a wrong password gets nowhere', async () => {
  for (const url of ['/api/cases', `/api/cases/${caseUid}`, '/api/documents', '/api/notices', '/api/admin/overview', '/api/me']) assert.equal((await call('GET', url)).statusCode, 401, url);
  assert.equal(await login('neon@x.test', 'wrong'), '');
});

test('the bank that received the money sees its own part, and nothing about the victim or other banks\' accounts', async () => {
  const answer = await call('GET', `/api/cases/${caseUid}`, await login('neon@x.test'));
  assert.equal(answer.statusCode, 200);
  const view = answer.json();
  assert.deepEqual(view.accounts.map((entry: { accountId: string }) => entry.accountId), ['NB-4471']);
  assert.deepEqual(view.freezes.map((entry: { freezeId: string }) => entry.freezeId), ['FZ-1']);
  for (const secret of VICTIM_SECRETS) assert.ok(!answer.body.includes(secret), `Neon must not see ${secret}`);
  assert.ok(view.hidden.length >= 2, 'the page explains what is hidden');
  const list = await call('GET', '/api/cases', await login('neon@x.test'));
  for (const secret of VICTIM_SECRETS) assert.ok(!list.body.includes(secret), secret);
});

test('the victim\'s bank sees the whole story, but no account numbers of other banks', async () => {
  const answer = await call('GET', `/api/cases/${caseUid}`, await login('bcb@x.test'));
  assert.ok(answer.body.includes('my secret story') && answer.body.includes('Rahima'));
  for (const secret of ['NB-4471', 'DW-0090', 'FZ-2']) assert.ok(!answer.body.includes(secret), secret);
});

test('a bank with no part in the case can\'t see that it exists; our admin sees everything', async () => {
  const sky = await login('sky@x.test');
  assert.deepEqual((await call('GET', '/api/cases', sky)).json(), []);
  assert.equal((await call('GET', `/api/cases/${caseUid}`, sky)).statusCode, 404);
  assert.ok((await call('GET', `/api/cases/${caseUid}`, await login('admin@x.test'))).body.includes('DW-0090'));
});

test('an officer waits for approval, works, and is shut out at once when the bank is suspended', async () => {
  const person = { email: 'new@doel.test', name: 'New Officer', password: PASSWORD, bank: 'DOEL' };
  assert.equal((await call('POST', '/api/signup', '', person)).statusCode, 200);
  const officer = await login(person.email), admin = await login('admin@x.test');
  assert.equal((await call('GET', '/api/cases', officer)).statusCode, 403);
  const waiting = (await call('GET', '/api/admin/overview', admin)).json().signUps[0];
  await call('POST', `/api/admin/signups/${waiting.userId}/approve`, admin);
  assert.equal((await call('GET', '/api/cases', officer)).json().length, 1);
  await call('POST', '/api/admin/banks/DOEL/suspend', admin);
  for (const url of ['/api/cases', `/api/cases/${caseUid}`, '/api/documents', '/api/notices']) assert.equal((await call('GET', url, officer)).statusCode, 403, url);
});

test('signing up for an approved bank gives no access by itself, and nobody can sign up as admin', async () => {
  await call('POST', '/api/signup', '', { email: 'spy@neon.test', name: 'Spy', password: PASSWORD, bank: 'NEON', role: 'ADMIN', is_approved: true });
  const spy = await login('spy@neon.test');
  assert.equal((await call('GET', '/api/cases', spy)).statusCode, 403);
  assert.equal((await call('GET', '/api/admin/overview', spy)).statusCode, 403);
  assert.equal((await call('POST', '/api/admin/banks/SKY/suspend', await login('neon@x.test'))).statusCode, 403);
});

test('notices and documents stay with their bank', async () => {
  const neon = await login('neon@x.test'), bcb = await login('bcb@x.test');
  await call('POST', '/api/notices', neon, { title: 'Thursday hours', body: 'On Thursday our branches close at 2 PM.' });
  const [notice] = (await call('GET', '/api/notices', neon)).json();
  assert.deepEqual((await call('GET', '/api/notices', bcb)).json(), []);
  assert.equal((await call('PUT', `/api/notices/${notice.id}`, bcb, { title: 'Changed', body: 'By another bank' })).statusCode, 404);
  assert.equal((await call('DELETE', `/api/notices/${notice.id}`, bcb)).statusCode, 404);
  assert.equal((await call('DELETE', `/api/notices/${notice.id}`, neon)).statusCode, 200);
  assert.deepEqual((await call('GET', '/api/documents', bcb)).json().map((entry: { id: string }) => entry.id), ['CN-1']);
  assert.equal((await call('GET', '/api/documents/NB-1', bcb)).statusCode, 404);
});

test('cases whose money reached the same account are linked, but only for a bank that may see both', async () => {
  const other = (await db.query(`INSERT INTO cases (run_uid, kind, owner_name) VALUES ($1, 'THEFT', 'Second Victim') RETURNING case_uid`, [runUid])).rows[0].case_uid;
  const second = { ...RESULT, sourceAccount: 'OH-5555', ownerName: 'Second Victim', accounts: [account('NB-4471', 'NEON', 9_000)], thefts: [{ ...RESULT.thefts[0], ref: 'TX-900', from: 'OH-5555', to: 'NB-4471', amount: 9_000 }], trace: { flows: [flow('TX-900', 'OH-5555', 'NB-4471', 9_000)], holdings: [], cashedOut: 0 } };
  await db.query('INSERT INTO investigations (case_uid, city_time, result) VALUES ($1, $2, $3)', [other, AT, second]);
  for (const id of [caseUid, other]) await db.query(`INSERT INTO case_accounts (case_uid, account_id, received) VALUES ($1, 'NB-4471', 9000)`, [id]);
  const seenBy = async (email: string) => (await call('GET', `/api/cases/${caseUid}`, await login(email))).json().linked;
  const [link] = await seenBy('neon@x.test');
  assert.deepEqual([link.caseUid, link.accounts], [other, ['NB-4471']]);
  assert.ok(!JSON.stringify(link).includes('Second Victim'));
  assert.deepEqual(await seenBy('bcb@x.test'), []);
});

test('a bank can correct only decisions about its own accounts', async () => {
  const neon = await login('neon@x.test');
  const correct = (accountId: string, cookie = neon) => call('POST', `/api/cases/${caseUid}/corrections`, cookie, { accountId, verdict: 'HONEST', reason: 'This is a known tuition account' });
  assert.equal((await correct('DW-0090')).statusCode, 404);
  assert.equal((await correct('NB-4471')).statusCode, 200);
  assert.equal((await call('GET', `/api/cases/${caseUid}`, neon)).json().accounts[0].correction.verdict, 'HONEST');
});
