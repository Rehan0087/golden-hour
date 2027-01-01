import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { createService } from '../src/service.ts';
import { emptyDatabase, startFakeCity, until, type FakeCity } from './helpers.ts';

const KEY = 'test-key';
const AT = '2027-01-01T23:10:00+06:00';
let city: FakeCity, db: pg.Pool, service: FastifyInstance, databaseUrl: string;

const start = () => createService({ cityUrl: city.url, cityKey: KEY, databaseUrl, port: 0, llmKey: null, llmModels: { text: 't', vision: 'v', backup: 'b' }, firstLogins: [], isProduction: false });
const send = (event: object, key = KEY) =>
  service.inject({ method: 'POST', url: '/events', headers: { authorization: `Bearer ${key}` }, payload: event });
const joined = (n: number, token: string, run_id = 'R-1') => ({ run_id, n, kind: 'BANK_JOINED', at: AT, bank: 'BCB', name: 'Byte City Bank', token });
const message = (n: number, run_id = 'R-1') => ({ run_id, n, kind: 'MESSAGE', at: AT, id: `MSG-${n}`, bank: 'BCB', customer: { id: 'C-1', name: 'Test', accounts: [] }, text: 'help', transfer_ref: null, attachments: [] });
const started = (n: number, run_id = 'R-1') => ({ run_id, n, kind: 'RUN_STARTED', at: AT, starts_at: AT, ends_at: AT, seconds_per_minute: 9 });
const count = async (sql: string) => Number((await db.query(sql)).rows[0].count);

before(async () => {
  city = await startFakeCity();
  databaseUrl = await emptyDatabase('golden_hour_test');
  db = new pg.Pool({ connectionString: databaseUrl });
  service = await start();
});
after(async () => { await service.close(); await db.end(); city.close(); });
beforeEach(async () => {
  await until(async () => await count(`SELECT count(*) FROM events WHERE status = 'PENDING'`) === 0);
  await db.query('TRUNCATE runs CASCADE');
  Object.assign(city, { connected: [], inbox: [], failures: [] });
});

test('refuses a wrong key and a malformed event', async () => {
  assert.equal((await send(message(1), 'wrong')).statusCode, 401);
  assert.equal((await send({ hello: 1 })).statusCode, 400);
  assert.equal(await count('SELECT count(*) FROM events'), 0);
});

test('answers a connection check without storing it', async () => {
  assert.equal((await send({ run_id: 'R-0', n: 0, kind: 'CONNECTION_CHECK', at: AT })).statusCode, 200);
  assert.equal(await count('SELECT count(*) FROM runs'), 0);
});

test('an event sent many times at once is stored and handled once', async () => {
  const answers = await Promise.all(Array.from({ length: 8 }, () => send(joined(1, 'token-a'))));
  assert.ok(answers.every((answer) => answer.statusCode === 200));
  await until(async () => await count('SELECT count(*) FROM run_banks') === 1);
  assert.equal(city.connected.length, 1);
  assert.equal(await count('SELECT count(*) FROM runs'), 1);
});

test('retries connecting when the bank is down', async () => {
  city.failures = [503, 503];
  await send(joined(1, 'token-a'));
  await until(async () => await count('SELECT count(*) FROM run_banks') === 1);
  assert.equal(city.connected.length, 1);
});

test('a second R-1 with new tokens is a different run', async () => {
  await send(joined(1, 'old-token')); await send(started(2)); await send(message(3));
  await send(joined(1, 'new-token')); await send(started(2)); await send(message(3));
  const perRun = await db.query('SELECT count(*)::int AS n FROM events GROUP BY run_uid');
  assert.deepEqual(perRun.rows.map((row) => row.n), [3, 3]);
});

test('two active runs stay apart', async () => {
  await Promise.all([send(joined(1, 'a', 'R-1')), send(joined(1, 'b', 'R-2'))]);
  await Promise.all([send(message(2, 'R-1')), send(message(2, 'R-2'))]);
  const perRun = await db.query('SELECT count(*)::int AS n FROM events GROUP BY run_uid');
  assert.deepEqual(perRun.rows.map((row) => row.n), [2, 2]);
});

test('after a restart it recovers missed events, in the right run', async () => {
  await send(joined(1, 'token-a'));
  await service.close();
  city.inbox = [joined(1, 'token-a'), started(2), message(3)];
  service = await start();
  await until(async () => await count(`SELECT count(*) FROM events WHERE status = 'DONE'`) === 3);
  assert.equal(await count(`SELECT count(*) FROM runs WHERE status = 'RUNNING'`), 1);
});

test('work interrupted by a crash is finished after a restart', async () => {
  await send(joined(1, 'token-a'));
  await until(async () => await count('SELECT count(*) FROM run_banks') === 1);
  await service.close();
  await db.query(`UPDATE events SET status = 'PENDING', next_attempt_at = now() + interval '1 hour'`);
  city.inbox = [joined(1, 'token-a')];
  service = await start();
  await until(async () => await count(`SELECT count(*) FROM events WHERE status = 'DONE'`) === 1);
});
