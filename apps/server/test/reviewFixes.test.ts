import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { findThefts } from '../src/cases/findThefts.ts';
import { CityClient } from '../src/city/cityClient.ts';
import { CaseManager } from '../src/cases/caseManager.ts';
import type { CaseFile } from '../src/cases/caseFile.ts';
import { Records, type CityAccount, type CityAccountTransfer } from '../src/city/records.ts';
import { estimate } from '../src/decisions/signals.ts';
import { scoreClaim, scoreHolding } from '../src/decisions/theftScore.ts';
import { findRules } from '../src/documents/ruleSelection.ts';
import type { RuleDocument } from '../src/documents/ruleTypes.ts';
import { createService } from '../src/service.ts';
import { emptyDatabase, startFakeCity, until, type FakeCity } from './helpers.ts';

const NOW = '2027-01-01T23:20:00+06:00';
const tonight = (minute: number) => `2027-01-01T23:${String(minute).padStart(2, '0')}:00+06:00`;

/** Bank records as a connected bank sends them: newest first, without saying who dealt with whom before. */
function recordsOf(lists: Record<string, CityAccountTransfer[]>): Records {
  const monthly = ['2026-10', '2026-11', '2026-12'].map((month) => ({ month, in: 9_000, out: 9_000, count: 4 }));
  return new Records({
    account: async (_run: string, id: string): Promise<CityAccount> => ({ account_id: id, bank: '', view: 'FULL', type: 'PERSONAL', opened: '2022-01-01', monthly, balance: 90_000, freezes: [] }),
    accountTransfers: async (_run: string, id: string) => [...lists[id]!].reverse(),
  } as unknown as CityClient, 'R-1');
}
const line = (ref: string, at: string, dir: 'IN' | 'OUT', amount: number, other: string): CityAccountTransfer => ({ ref, at, dir, amount, other, other_bank: '', memo: '' });
const claim = { reading: { lossKind: 'TRICKED', givesOrders: false, amount: 80_000 }, callerOwnsSource: true, isForSomeoneElse: false, files: [] } as const;

test('two payments to the same thief: the first one does not make the second look honest', async () => {
  const records = recordsOf({
    'BC-1000': [line('TX-1001', tonight(1), 'OUT', 30_000, 'NB-2000'), line('TX-1002', tonight(6), 'OUT', 50_000, 'NB-2000')],
    'NB-2000': [line('TX-1001', tonight(1), 'IN', 30_000, 'BC-1000'), line('TX-1002', tonight(6), 'IN', 50_000, 'BC-1000')],
  });
  const source = (await records.account('BC-1000'))!, receiver = (await records.account('NB-2000'))!;
  assert.deepEqual(findThefts(source, ['TX-1001'], 80_000, NOW).thefts.map(({ ref }) => ref), ['TX-1001', 'TX-1002'], 'both payments are found');

  const second = source.payments[1]!;
  const arrivals = receiver.payments.map((payment) => ({ ...payment, stolen: payment.amount, byTheft: { [payment.ref]: payment.amount } }));
  const signals = [...scoreClaim({ ...claim, files: [] }, second, 80_000, source, receiver), ...scoreHolding(receiver, { arrivals, now: NOW, otherVictims: 0, samePhone: [] })];
  assert.deepEqual(signals.filter(({ code }) => ['KNOWN_RECIPIENT', 'SENDER_PAID_BEFORE'].includes(code)), []);
  assert.ok(estimate(signals) > 0.8, `got ${estimate(signals)}`);
});

test('a receiver from an earlier day still counts as known', async () => {
  const records = recordsOf({
    'BC-1000': [line('TX-1000', '2026-12-20T10:00:00+06:00', 'OUT', 5_000, 'NB-2000'), line('TX-1001', tonight(1), 'OUT', 30_000, 'NB-2000')],
    'NB-2000': [line('TX-1000', '2026-12-20T10:00:00+06:00', 'IN', 5_000, 'BC-1000'), line('TX-1001', tonight(1), 'IN', 30_000, 'BC-1000')],
  });
  const source = (await records.account('BC-1000'))!, receiver = (await records.account('NB-2000'))!;
  assert.ok(source.payments[1]!.dealtBefore);
  assert.ok(scoreClaim({ ...claim, files: [] }, source.payments[1]!, 30_000, source, receiver).some(({ code }) => code === 'KNOWN_RECIPIENT'));
});

test('withdrawing a document does not bring back the older one that it had replaced', () => {
  const document = (id: string, effective: string, replaces: string | null, amountUpTo: number | null): RuleDocument => ({
    id, issuer: 'NEON', title: `Circular ${id}`, effective, replaces,
    reading: { rules: [{ action: 'FREEZE', freezeKind: 'TEMPORARY', amountAbove: null, amountUpTo, evidence: ['TRACE'], approvalAbove: null, requestLimit: null, repeatRequests: 'NOT_STATED', durationMinutes: 30, quote: '' }], nightChannel: null, uncertain: [] },
  } as RuleDocument);
  const documents = [document('NB-C09', '2026-06-01', null, 40_000), document('NB-C14', '2026-12-01', 'NB-C09', null), document('NB-C15', '2027-01-01', 'NB-C14', 20_000)];
  const query = { bank: 'NEON', action: 'FREEZE', at: NOW, withdrawn: new Set(['NB-C14']) } as const;
  assert.deepEqual(findRules(documents, { ...query, amount: 10_000 }).map(({ basis }) => basis), ['NB-C15']);
  assert.deepEqual(findRules(documents, { ...query, amount: 30_000 }).map(({ basis }) => basis), []);
});

let city: FakeCity, db: pg.Pool, service: FastifyInstance;
before(async () => {
  city = await startFakeCity();
  const databaseUrl = await emptyDatabase('golden_hour_test_review');
  service = await createService({ cityUrl: city.url, cityKey: 'k', databaseUrl, port: 0, llmKey: null, llmModels: { text: 't', vision: 'v', backup: 'b' }, firstLogins: [], isProduction: false });
  db = new pg.Pool({ connectionString: databaseUrl });
});
after(async () => { await service.close(); await db.end(); city.close(); });

test('a file that the city no longer has does not stop the message from being handled', async () => {
  city.missingFiles = true;
  const event = {
    run_id: 'R-1', n: 1, kind: 'MESSAGE', at: NOW, id: 'MSG-1', bank: 'BCB', customer: { id: 'C-1', name: 'Rahima', accounts: ['BC-1000'] },
    text: 'amar account theke 30,000 taka churi hoyeche', transfer_ref: 'TX-1001', attachments: [{ id: 'F-1', name: 'gd.pdf', url: '/v1/files/F-1' }],
  };
  assert.equal((await service.inject({ method: 'POST', url: '/events', headers: { authorization: 'Bearer k' }, payload: event })).statusCode, 200);
  await until(async () => (await db.query(`SELECT 1 FROM events WHERE status <> 'PENDING'`)).rowCount === 1);
  assert.deepEqual((await db.query('SELECT status, last_error FROM events')).rows, [{ status: 'DONE', last_error: null }]);
  assert.match(JSON.stringify((await db.query(`SELECT reading FROM readings WHERE source_id = 'F-1'`)).rows), /could not be opened/);
});

test('a reply that the city refuses does not stop the work on a case', async () => {
  const quiet = { info() {}, warn() {}, error() {} };
  const manager = new CaseManager({ db, city: new CityClient(city.url, 'k'), log: quiet } as unknown as ConstructorParameters<typeof CaseManager>[0]);
  const runUid = (await db.query('SELECT run_uid FROM runs')).rows[0].run_uid;
  const entry = (id: string, concerns: string) => ({ message: { id, run_id: 'R-1' }, reading: { concerns, language: 'ENGLISH' }, sentToCity: true });
  const file = { runUid, runId: 'R-1', cityCaseId: 'K-1', isClosed: false, messages: [entry('MSG-7', 'SELF'), entry('MSG-8', 'SOMEONE_ELSE')] } as unknown as CaseFile;
  city.failures = [409];
  await (manager as unknown as { sendMessagesToCity(file: CaseFile): Promise<void> }).sendMessagesToCity(file);
  assert.equal((await db.query(`SELECT sent_at FROM replies WHERE message_id = 'MSG-8'`)).rows[0].sent_at, null, 'it is tried again later');
});
