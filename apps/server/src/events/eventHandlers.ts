import { receiveLapse, receiveResult, receiveUpdate } from '../actions/actionResults.ts';
import type { CaseManager } from '../cases/caseManager.ts';
import { addStep } from '../cases/caseStore.ts';
import type { Investigator } from '../cases/investigator.ts';
import type { CityClient, CityFile } from '../city/cityClient.ts';
import type { Database } from '../db/database.ts';
import { readCallerFile } from '../reading/callerFile.ts';
import type { Reader } from '../reading/reader.ts';
import type { FileReading, MessageReading, Method } from '../reading/readingTypes.ts';
import { hasEarlierPending, type StoredEvent } from './eventStore.ts';
import type { MessageReceived, RuleChanged, TransferSeen } from './types.ts';

export interface HandlerTools {
  db: Database;
  city: CityClient;
  reader: Reader;
  investigator: Investigator;
  cases: CaseManager;
}

/** Handlers can run more than once for one event (after a crash or retry), so each must be repeatable. */
export async function handleEvent(tools: HandlerTools, { run_uid: runUid, n, payload }: StoredEvent): Promise<void> {
  const { db, city } = tools;
  switch (payload.kind) {
    case 'BANK_JOINED':
      await city.connectBank(payload.run_id, payload.bank, payload.token);
      await db.query(
        `INSERT INTO run_banks (run_uid, bank, connected_at) VALUES ($1, $2, now()) ON CONFLICT (run_uid, bank) DO NOTHING`,
        [runUid, payload.bank],
      );
      return;
    case 'RUN_STARTED':
      await db.query(
        `UPDATE runs SET status = CASE WHEN status = 'JOINING' THEN 'RUNNING' ELSE status END,
           starts_at = $2, ends_at = $3, seconds_per_minute = $4 WHERE run_uid = $1`,
        [runUid, payload.starts_at, payload.ends_at, payload.seconds_per_minute],
      );
      return;
    case 'RUN_ENDED':
      await db.query(`UPDATE runs SET status = 'ENDED' WHERE run_uid = $1`, [runUid]);
      return;
    case 'MESSAGE':
      return handleMessage(tools, runUid, payload);
    case 'RULE_CHANGE':
      return saveRuleChange(tools, runUid, payload, n);
    case 'ACTION_RESULT':
      return receiveResult(tools, runUid, payload);
    case 'CALLER_UPDATE':
      return receiveUpdate(tools, runUid, payload, n);
    case 'FREEZE_LAPSED':
      return receiveLapse(tools, runUid, payload, n);
    case 'TRANSFER_SEEN':
      return noticeTransfer(tools, runUid, payload, n);
    case 'CONNECTION_CHECK':
      return;
  }
}

async function handleMessage(tools: HandlerTools, runUid: string, message: MessageReceived): Promise<void> {
  await readMessage(tools, runUid, message);
  const ids = [message.id, ...message.attachments.map((file) => file.id)];
  const rows = (await tools.db.query('SELECT source_id, reading, method FROM readings WHERE run_uid = $1 AND source_id = ANY($2)', [runUid, ids])).rows;
  const readings = new Map(rows.map((row) => [row.source_id, row.reading]));
  const method = (rows.find((row) => row.source_id === message.id)?.method ?? 'LLM') as Method;
  const reading = readings.get(message.id) as MessageReading;
  readings.delete(message.id);
  await tools.cases.receive(runUid, message, reading, readings as Map<string, FileReading>, method);
}

/** Small payments into or out of a watched account don't change a case. */
const SMALLEST_TO_NOTICE = 500;

async function noticeTransfer({ db, cases }: HandlerTools, runUid: string, { action_id, account_id, transfer, at }: TransferSeen, n: number): Promise<void> {
  if (transfer.amount < SMALLEST_TO_NOTICE) return;
  const found = (await db.query('SELECT case_uid FROM actions a JOIN cases c USING (case_uid) WHERE c.run_uid = $1 AND a.city_action_id = $2', [runUid, action_id])).rows[0];
  if (!found) {
    if (await hasEarlierPending(db, runUid, n)) throw new Error(`Watch action ${action_id} is not recorded yet`);
    return;
  }
  await addStep(db, found.case_uid, at, 'TRANSFER', `${transfer.amount.toLocaleString('en-IN')} Tk went ${transfer.dir === 'OUT' ? 'out of' : 'into'} ${account_id} (${transfer.ref})`);
  cases.look(found.case_uid);
}

async function readMessage({ db, city, reader }: HandlerTools, runUid: string, message: MessageReceived): Promise<void> {
  const readText = async () => {
    if (await isRead(db, runUid, message.id)) return;
    const { reading, method } = await reader.message(runUid, message.id, message.text);
    await saveReading(db, runUid, message.id, 'MESSAGE', reading, method);
  };
  const readFile = async (file: CityFile) => {
    if (await isRead(db, runUid, file.id)) return;
    const { reading, method } = await readCallerFile(city, reader, runUid, message.run_id, file);
    await saveReading(db, runUid, file.id, 'FILE', reading, method);
  };
  await Promise.all([readText(), ...message.attachments.map(readFile)]);
}

async function saveRuleChange({ db, city, reader, cases }: HandlerTools, runUid: string, change: RuleChanged, n: number): Promise<void> {
  const { document } = change;
  const alreadySaved = Boolean((await db.query('SELECT 1 FROM run_rule_changes WHERE run_uid = $1 AND n = $2', [runUid, change.n])).rowCount);
  if (!alreadySaved) {
    const pdf = document.attachment ? await city.callerFile(change.run_id, document.attachment) : undefined;
    const { reading, method } = await reader.document(runUid, document, document.body, pdf);
    await db.query(
      `INSERT INTO run_rule_changes (run_uid, n, bank, withdrawn_id, document, reading, method) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (run_uid, n) DO NOTHING`,
      [runUid, change.n, change.bank, change.withdrawn, document, reading, method],
    );
  }
  if (change.freezes_under_review.length) {
    const known = (await db.query(`SELECT freeze_id FROM freezes WHERE run_uid = $1 AND freeze_id = ANY($2)`, [runUid, change.freezes_under_review])).rowCount ?? 0;
    if (known < change.freezes_under_review.length && await hasEarlierPending(db, runUid, n)) {
      throw new Error(`Freezes under review for ${document.id} are not recorded yet`);
    }
  }
  await db.query(`UPDATE freezes SET status = 'UNDER_REVIEW' WHERE run_uid = $1 AND freeze_id = ANY($2)`, [runUid, change.freezes_under_review]);
  // Every open case may now need another rule, and closed ones with a freeze under review must confirm it.
  const affected = await db.query(
    `SELECT case_uid FROM cases c WHERE run_uid = $1 AND (closed_at IS NULL OR EXISTS (SELECT 1 FROM freezes f WHERE f.case_uid = c.case_uid AND f.status = 'UNDER_REVIEW'))`, [runUid]);
  for (const { case_uid } of affected.rows) {
    await addStep(db, case_uid, change.at, 'RULE', `${change.bank} replaced ${change.withdrawn} with ${document.id}`);
    cases.look(case_uid);
  }
}

async function isRead(db: Database, runUid: string, sourceId: string): Promise<boolean> {
  return Boolean((await db.query('SELECT 1 FROM readings WHERE run_uid = $1 AND source_id = $2', [runUid, sourceId])).rowCount);
}

async function saveReading(db: Database, runUid: string, sourceId: string, kind: 'MESSAGE' | 'FILE', reading: object, method: string): Promise<void> {
  await db.query(
    `INSERT INTO readings (run_uid, source_id, kind, reading, method) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (run_uid, source_id) DO NOTHING`,
    [runUid, sourceId, kind, reading, method],
  );
}
