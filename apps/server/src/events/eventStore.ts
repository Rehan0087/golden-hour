import { inTransaction, type Database } from '../db/database.ts';
import { findOrCreateRun, type SimulatorSource } from '../runs/runIdentity.ts';
import type { CityEvent } from './types.ts';

export interface StoredEvent {
  run_uid: string;
  n: number;
  attempts: number;
  payload: CityEvent;
}

const MAX_ATTEMPTS = 15;

/** Saves an event once for the configured simulator source. Returns false when we already had it. */
export async function saveEvent(db: Database, source: SimulatorSource, event: CityEvent): Promise<boolean> {
  return inTransaction(db, async (tx) => {
    // Events of one run arrive in parallel. Without this lock, two could each create the run.
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${source.cityUrl} ${source.sourceHash} ${event.run_id}`]);
    const runUid = await findOrCreateRun(tx, source, event);
    const saved = await tx.query(
      `INSERT INTO events (run_uid, n, kind, city_time, payload) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (run_uid, n) DO NOTHING`,
      [runUid, event.n, event.kind, event.at, event],
    );
    return saved.rowCount === 1;
  });
}

/** Takes due events belonging ONLY to the configured simulator source and non-retired runs. */
export async function claimEvents(db: Database, source: SimulatorSource, limit: number, leaseSeconds = 300): Promise<StoredEvent[]> {
  const claimed = await db.query(
    `UPDATE events SET attempts = attempts + 1, next_attempt_at = now() + make_interval(secs => $4)
     WHERE (run_uid, n) IN (
       SELECT e.run_uid, e.n
       FROM events e JOIN runs r USING (run_uid)
       WHERE r.city_url = $1 AND r.source_hash = $2 AND r.status <> 'GONE'
         AND e.status = 'PENDING' AND e.next_attempt_at <= now()
       ORDER BY e.received_at, e.n LIMIT $3 FOR UPDATE OF e SKIP LOCKED)
     RETURNING run_uid, n, attempts, payload`,
    [source.cityUrl, source.sourceHash, limit, leaseSeconds],
  );
  return claimed.rows.sort((a, b) => a.n - b.n);
}

export async function markDone(db: Database, event: StoredEvent): Promise<void> {
  await db.query(`UPDATE events SET status = 'DONE', processed_at = now(), last_error = NULL WHERE run_uid = $1 AND n = $2`, [event.run_uid, event.n]);
}

/** Tries again later with a growing delay, and gives up after MAX_ATTEMPTS or when retrying can't help. */
export async function markFailed(db: Database, event: StoredEvent, error: Error, canRetry: boolean): Promise<void> {
  const status = canRetry && event.attempts < MAX_ATTEMPTS ? 'PENDING' : 'FAILED';
  const delaySeconds = Math.min(2 ** (event.attempts - 1), 30);
  await db.query(
    `UPDATE events SET status = $3, last_error = $4, next_attempt_at = now() + make_interval(secs => $5)
     WHERE run_uid = $1 AND n = $2`,
    [event.run_uid, event.n, status, error.message, delaySeconds],
  );
}

/** Only for startup: releases leftover leases belonging to the currently configured simulator source only. */
export async function releaseLeases(db: Database, source: SimulatorSource): Promise<void> {
  await db.query(
    `UPDATE events e SET next_attempt_at = now()
     FROM runs r
     WHERE e.run_uid = r.run_uid AND r.city_url = $1 AND r.source_hash = $2 AND r.status <> 'GONE' AND e.status = 'PENDING'`,
    [source.cityUrl, source.sourceHash],
  );
}

/** True when an earlier event of the same run has not finished yet (for example, during parallel catch-up). */
export async function hasEarlierPending(db: Database, runUid: string, n: number): Promise<boolean> {
  const found = await db.query(`SELECT 1 FROM events WHERE run_uid = $1 AND n < $2 AND status = 'PENDING' LIMIT 1`, [runUid, n]);
  return Boolean(found.rowCount);
}

/** True when event `n` arrived without `n - 1` already stored in the latest run for this source and run_id. */
export async function hasMissingPrevious(db: Database, source: SimulatorSource, runId: string, n: number): Promise<boolean> {
  if (n <= 1) return false;
  const found = await db.query(
    `SELECT 1 FROM events WHERE run_uid = (
       SELECT run_uid FROM runs WHERE city_url = $1 AND source_hash = $2 AND run_id = $3 ORDER BY created_at DESC LIMIT 1
     ) AND n = $4`,
    [source.cityUrl, source.sourceHash, runId, n - 1],
  );
  return !found.rowCount;
}
