import type { Queryable } from '../db/database.ts';
import type { CityEvent } from '../events/types.ts';

interface KnownRun {
  run_uid: string;
  status: string;
}

/**
 * Finds which run an event belongs to, creating the run when it is new.
 *
 * run_id alone is not enough: a new Test Runner container starts again at R-1 with the same key.
 * Bank tokens are made for one run only, so a BANK_JOINED that doesn't fit the latest run
 * with this run_id means that a new run has begun.
 */
export async function findOrCreateRun(tx: Queryable, cityUrl: string, event: CityEvent): Promise<string> {
  const latest = await latestRun(tx, cityUrl, event.run_id);
  if (latest && (event.kind !== 'BANK_JOINED' || await fitsRun(tx, latest, event.n, event.token))) return latest.run_uid;
  const created = await tx.query('INSERT INTO runs (city_url, run_id) VALUES ($1, $2) RETURNING run_uid', [cityUrl, event.run_id]);
  return created.rows[0].run_uid;
}

async function latestRun(tx: Queryable, cityUrl: string, runId: string): Promise<KnownRun | undefined> {
  const found = await tx.query(
    'SELECT run_uid, status FROM runs WHERE city_url = $1 AND run_id = $2 ORDER BY created_at DESC LIMIT 1',
    [cityUrl, runId],
  );
  return found.rows[0];
}

async function fitsRun(tx: Queryable, run: KnownRun, n: number, token: string): Promise<boolean> {
  const stored = await tx.query(`SELECT payload->>'token' AS token FROM events WHERE run_uid = $1 AND n = $2`, [run.run_uid, n]);
  if (stored.rowCount) return stored.rows[0].token === token;
  return run.status === 'JOINING';
}
