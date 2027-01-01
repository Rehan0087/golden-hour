import { createHash } from 'node:crypto';
import type { Queryable } from '../db/database.ts';
import type { CityEvent } from '../events/types.ts';

/** Identifies one configured simulator (URL + hashed key) without ever storing the raw key. */
export interface SimulatorSource {
  cityUrl: string;
  sourceHash: string;
}

export function simulatorSource(cityUrl: string, cityKey: string): SimulatorSource {
  return {
    cityUrl,
    sourceHash: createHash('sha256').update(`${cityUrl}\n${cityKey}`).digest('hex'),
  };
}

interface KnownRun {
  run_uid: string;
  status: string;
}

/**
 * Finds which run an event belongs to for this simulator source, creating the run when it is new.
 *
 * run_id alone is not enough: a new Test Runner container starts again at R-1 with the same URL (and possibly same key).
 * Bank tokens are made for one run only, so a BANK_JOINED that doesn't fit the latest run
 * with this run_id means that a new run instance has begun; older unfinished instances are retired.
 */
export async function findOrCreateRun(tx: Queryable, source: SimulatorSource, event: CityEvent): Promise<string> {
  const latest = await latestRun(tx, source, event.run_id);
  if (latest && (event.kind !== 'BANK_JOINED' || await fitsRun(tx, latest, event.n, event.token))) return latest.run_uid;
  const created = await tx.query(
    'INSERT INTO runs (city_url, source_hash, run_id) VALUES ($1, $2, $3) RETURNING run_uid',
    [source.cityUrl, source.sourceHash, event.run_id],
  );
  const runUid = created.rows[0].run_uid as string;
  const replaced = (await tx.query(
    `SELECT run_uid FROM runs WHERE city_url = $1 AND source_hash = $2 AND run_id = $3 AND run_uid <> $4 AND status IN ('JOINING', 'RUNNING')`,
    [source.cityUrl, source.sourceHash, event.run_id, runUid],
  )).rows.map((row) => row.run_uid as string);
  if (replaced.length) await retireRuns(tx, replaced, 'Superseded by a newer run instance with the same run_id');
  return runUid;
}

/** Marks superseded or vanished run instances as GONE and retires any unfinished pending work so it never leaks. */
export async function retireRuns(tx: Queryable, runUids: string[], reason: string): Promise<void> {
  if (!runUids.length) return;
  await tx.query(`UPDATE runs SET status = 'GONE' WHERE run_uid = ANY($1) AND status IN ('JOINING', 'RUNNING')`, [runUids]);
  await tx.query(
    `UPDATE events SET status = 'FAILED', last_error = $2 WHERE run_uid = ANY($1) AND status = 'PENDING'`,
    [runUids, reason],
  );
  await tx.query(
    `UPDATE actions SET status = 'SUPERSEDED', superseded_reason = $2
     WHERE case_uid IN (SELECT case_uid FROM cases WHERE run_uid = ANY($1)) AND status = 'PLANNED'`,
    [runUids, reason],
  );
}

async function latestRun(tx: Queryable, source: SimulatorSource, runId: string): Promise<KnownRun | undefined> {
  const found = await tx.query(
    'SELECT run_uid, status FROM runs WHERE city_url = $1 AND source_hash = $2 AND run_id = $3 ORDER BY created_at DESC LIMIT 1',
    [source.cityUrl, source.sourceHash, runId],
  );
  return found.rows[0];
}

async function fitsRun(tx: Queryable, run: KnownRun, n: number, token: string): Promise<boolean> {
  const stored = await tx.query(`SELECT payload->>'token' AS token FROM events WHERE run_uid = $1 AND n = $2`, [run.run_uid, n]);
  if (stored.rowCount) return stored.rows[0].token === token;
  return run.status === 'JOINING';
}
