import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyBaseLogger } from 'fastify';
import pg from 'pg';
import { ActionSender, markInterruptedActions } from '../src/actions/actionSender.ts';
import { CityClient } from '../src/city/cityClient.ts';
import { migrate } from '../src/db/migrate.ts';
import { emptyDatabase, startFakeCity, type FakeCity } from './helpers.ts';

const quiet = { info() {}, warn() {}, error() {} } as unknown as FastifyBaseLogger;
const FREEZE = { type: 'REQUEST_FREEZE', account_id: 'NB-1', amount: 5_000, basis: 'NB-M03', evidence: ['TX-1'] };
let city: FakeCity, db: pg.Pool, sender: ActionSender, caseUid: string;

before(async () => {
  city = await startFakeCity();
  db = new pg.Pool({ connectionString: await emptyDatabase('golden_hour_test_actions') });
  await migrate(db);
  sender = new ActionSender(db, new CityClient(city.url, 'key'), quiet);
});
after(async () => { await db.end(); city.close(); });
beforeEach(async () => {
  await db.query('TRUNCATE runs CASCADE');
  const run = (await db.query(`INSERT INTO runs (city_url, run_id) VALUES ('x', 'R-1') RETURNING run_uid`)).rows[0].run_uid;
  caseUid = (await db.query(`INSERT INTO cases (run_uid, kind) VALUES ($1, 'THEFT') RETURNING case_uid`, [run])).rows[0].case_uid;
  await db.query(`INSERT INTO actions (case_uid, key, type, request) VALUES ($1, 'freeze:NB-1:1:1', 'REQUEST_FREEZE', $2)`, [caseUid, FREEZE]);
  Object.assign(city, { cases: [{ case_id: 'K-1', message_ids: [], action_ids: [] }], actions: {}, started: [], failures: [] });
});
const send = async () => {
  await db.query('UPDATE actions SET next_try_at = now()');
  await sender.sendDue(caseUid, { runId: 'R-1', cityCaseId: 'K-1' });
  return (await db.query('SELECT status, city_action_id, tries FROM actions')).rows[0];
};

test('a bank that is down: the same request goes out again later', async () => {
  city.failures = [503];
  assert.equal((await send()).status, 'PLANNED');
  assert.equal((await send()).status, 'STARTED');
  assert.equal(city.started.length, 1);
});

test('no answer, but the bank did get it: we adopt the action and never send a second one', async () => {
  city.failures = [504];
  assert.equal((await send()).status, 'UNKNOWN');
  city.cases[0]!.action_ids = ['A-77'];
  city.actions = { 'A-77': { action_id: 'A-77', type: 'REQUEST_FREEZE', ready_at: '2027-01-01T23:16:00+06:00', result: null } };
  const action = await send();
  assert.deepEqual([action.status, action.city_action_id], ['STARTED', 'A-77']);
  assert.equal(city.started.length, 0);
});

test('no answer, and the bank never got it: it is sent again with the same key', async () => {
  city.failures = [504];
  await send();
  const action = await send();
  assert.deepEqual([action.status, action.tries], ['STARTED', 2]);
  assert.equal(city.started[0], (await db.query('SELECT action_uid FROM actions')).rows[0].action_uid);
});

test('an answer that breaks off counts as unknown, so the action is not stuck', async () => {
  const broken = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100' });
    response.write('{"action_id":', () => response.destroy());
  });
  await new Promise<void>((ready) => broken.listen(0, '127.0.0.1', ready));
  const url = `http://127.0.0.1:${(broken.address() as AddressInfo).port}`;
  try {
    await new ActionSender(db, new CityClient(url, 'key'), quiet).sendPlanned(caseUid, { runId: 'R-1', cityCaseId: 'K-1' }).catch(() => undefined);
  } finally {
    broken.close();
  }
  assert.equal((await db.query('SELECT status FROM actions')).rows[0].status, 'UNKNOWN');
});

test('a crash while sending counts as unknown, so the next start looks before it sends', async () => {
  await db.query(`UPDATE actions SET status = 'SENDING', tries = 1`);
  await markInterruptedActions(db);
  city.cases[0]!.action_ids = ['A-9'];
  city.actions = { 'A-9': { action_id: 'A-9', type: 'REQUEST_FREEZE', ready_at: '2027-01-01T23:16:00+06:00', result: null } };
  assert.equal((await send()).city_action_id, 'A-9');
});

test('a request that the city refuses is not repeated', async () => {
  city.failures = [409];
  assert.equal((await send()).status, 'FAILED');
  assert.equal((await send()).tries, 1);
});
