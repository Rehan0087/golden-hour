import type pg from 'pg';
import { inTransaction, type Database } from '../db/database.ts';
import type { FileReading } from '../reading/readingTypes.ts';

export interface CaseMatter {
  runUid: string;
  messageId: string;
  kind: 'THEFT' | 'RELEASE';
  ownerName: string | null;
  claimedAmount: number | null;
  theftRefs: string[];
}

export interface AttachedCase {
  caseUid: string;
  /** Why the message went here. */
  reason: 'NEW' | 'SAME_MESSAGE' | 'SAME_THEFT' | 'SAME_OWNER';
}

/** Puts a message into the case it belongs to, or opens one. Several people may report one theft. */
export async function attachToCase(db: Database, matter: CaseMatter): Promise<AttachedCase> {
  return inTransaction(db, async (tx) => {
    // Two messages about one theft can be read at the same moment. One at a time, they can't open two cases.
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`cases ${matter.runUid}`]);
    const found = await findCase(tx, matter);
    const caseUid = found?.caseUid ?? (await tx.query(
      'INSERT INTO cases (run_uid, kind, owner_name, claimed_amount) VALUES ($1, $2, $3, $4) RETURNING case_uid',
      [matter.runUid, matter.kind, matter.ownerName, matter.claimedAmount])).rows[0].case_uid;
    await tx.query('INSERT INTO case_messages (run_uid, message_id, case_uid) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [matter.runUid, matter.messageId, caseUid]);
    for (const ref of matter.theftRefs) {
      await tx.query('INSERT INTO case_thefts (run_uid, transfer_ref, case_uid) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [matter.runUid, ref, caseUid]);
    }
    return found ?? { caseUid, reason: 'NEW' };
  });
}

async function findCase(tx: pg.PoolClient, matter: CaseMatter): Promise<AttachedCase | null> {
  const one = async (reason: AttachedCase['reason'], sql: string, values: unknown[]): Promise<AttachedCase | null> => {
    const caseUid = (await tx.query(sql, values)).rows[0]?.case_uid;
    return caseUid ? { caseUid, reason } : null;
  };
  return await one('SAME_MESSAGE', 'SELECT case_uid FROM case_messages WHERE run_uid = $1 AND message_id = $2', [matter.runUid, matter.messageId])
    ?? await one('SAME_THEFT', 'SELECT case_uid FROM case_thefts WHERE run_uid = $1 AND transfer_ref = ANY($2) LIMIT 1', [matter.runUid, matter.theftRefs])
    // A relative knows the owner's name but rarely the transfer. Either of them may write first,
    // so one side must still be without a transfer: two known thefts from one owner stay apart.
    ?? (matter.kind === 'THEFT' && matter.ownerName ? await one('SAME_OWNER',
      `SELECT case_uid FROM cases c WHERE run_uid = $1 AND kind = 'THEFT' AND lower(trim(owner_name)) = lower(trim($2))
         AND (claimed_amount IS NULL OR $3::int IS NULL OR claimed_amount = $3)
         AND ($4 OR NOT EXISTS (SELECT 1 FROM case_thefts t WHERE t.case_uid = c.case_uid))
       ORDER BY opened_at DESC LIMIT 1`,
      [matter.runUid, matter.ownerName, matter.claimedAmount, matter.theftRefs.length === 0]) : null);
}

export async function caseTheftRefs(db: Database, caseUid: string): Promise<string[]> {
  return (await db.query('SELECT transfer_ref FROM case_thefts WHERE case_uid = $1', [caseUid])).rows.map((row) => row.transfer_ref);
}

export async function saveInvestigation(db: Database, caseUid: string, cityTime: string, result: object, reached: Map<string, number>): Promise<void> {
  await inTransaction(db, async (tx) => {
    await tx.query('INSERT INTO investigations (case_uid, city_time, result) VALUES ($1, $2, $3)', [caseUid, cityTime, result]);
    for (const [accountId, received] of reached) {
      await tx.query(
        `INSERT INTO case_accounts (case_uid, account_id, received) VALUES ($1, $2, $3)
         ON CONFLICT (case_uid, account_id) DO UPDATE SET received = excluded.received`, [caseUid, accountId, received]);
    }
  });
}

export async function addStep(db: Database, caseUid: string, cityTime: string, kind: string, summary: string, detail?: object): Promise<void> {
  await db.query('INSERT INTO case_steps (case_uid, city_time, kind, summary, detail) VALUES ($1, $2, $3, $4, $5)', [caseUid, cityTime, kind, summary, detail ?? null]);
}

/** For each account, how many other cases of this run had stolen money reach it. */
export async function otherVictims(db: Database, runUid: string, caseUid: string, accountIds: string[]): Promise<Map<string, number>> {
  const found = await db.query(
    `SELECT a.account_id, count(*)::int AS cases FROM case_accounts a JOIN cases c USING (case_uid)
     WHERE c.run_uid = $1 AND a.case_uid <> $2 AND a.account_id = ANY($3) GROUP BY a.account_id`, [runUid, caseUid, accountIds]);
  return new Map(found.rows.map((row) => [row.account_id, row.cases]));
}

/** Was this transfer traced as stolen in any case of this run? */
export async function isTracedAsStolen(db: Database, runUid: string, ref: string): Promise<boolean> {
  const found = await db.query(
    `SELECT 1 FROM investigations i JOIN cases c USING (case_uid)
     WHERE c.run_uid = $1 AND c.kind = 'THEFT' AND i.result->'trace'->'flows' @> $2::jsonb LIMIT 1`, [runUid, JSON.stringify([{ ref }])]);
  return Boolean(found.rowCount);
}

export async function fileReadings(db: Database, runUid: string, fileIds: string[]): Promise<Map<string, FileReading>> {
  const found = await db.query(`SELECT source_id, reading FROM readings WHERE run_uid = $1 AND kind = 'FILE' AND source_id = ANY($2)`, [runUid, fileIds]);
  return new Map(found.rows.map((row) => [row.source_id, row.reading]));
}
