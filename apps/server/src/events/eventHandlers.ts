import type { Investigator } from '../cases/investigator.ts';
import type { CityClient, CityFile } from '../city/cityClient.ts';
import type { Database } from '../db/database.ts';
import type { Reader } from '../reading/reader.ts';
import type { MessageReading } from '../reading/readingTypes.ts';
import type { StoredEvent } from './eventStore.ts';
import type { MessageReceived, RuleChanged } from './types.ts';

export interface HandlerTools {
  db: Database;
  city: CityClient;
  reader: Reader;
  investigator: Investigator;
}

/** Handlers can run more than once for one event (after a crash or retry), so each must be repeatable. */
export async function handleEvent(tools: HandlerTools, { run_uid: runUid, payload }: StoredEvent): Promise<void> {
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
      return saveRuleChange(tools, runUid, payload);
    default:
      // Action results, watched transfers and lapsed freezes are stored. Their handlers come with the next phases.
      return;
  }
}

async function handleMessage(tools: HandlerTools, runUid: string, message: MessageReceived): Promise<void> {
  await readMessage(tools, runUid, message);
  const found = await tools.db.query('SELECT reading FROM readings WHERE run_uid = $1 AND source_id = $2', [runUid, message.id]);
  await tools.investigator.investigate(runUid, message, found.rows[0].reading as MessageReading);
}

async function readMessage({ db, city, reader }: HandlerTools, runUid: string, message: MessageReceived): Promise<void> {
  const readText = async () => {
    if (await isRead(db, runUid, message.id)) return;
    const { reading, method } = await reader.message(runUid, message.id, message.text);
    await saveReading(db, runUid, message.id, 'MESSAGE', reading, method);
  };
  const readFile = async (file: CityFile) => {
    if (await isRead(db, runUid, file.id)) return;
    const { reading, method } = await reader.file(runUid, file.id, await city.callerFile(message.run_id, file));
    await saveReading(db, runUid, file.id, 'FILE', reading, method);
  };
  await Promise.all([readText(), ...message.attachments.map(readFile)]);
}

async function saveRuleChange({ db, city, reader }: HandlerTools, runUid: string, change: RuleChanged): Promise<void> {
  const { document } = change;
  const pdf = document.attachment ? await city.callerFile(change.run_id, document.attachment) : undefined;
  const { reading, method } = await reader.document(runUid, document, document.body, pdf);
  await db.query(
    `INSERT INTO run_rule_changes (run_uid, n, bank, withdrawn_id, document, reading, method) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (run_uid, n) DO NOTHING`,
    [runUid, change.n, change.bank, change.withdrawn, document, reading, method],
  );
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
