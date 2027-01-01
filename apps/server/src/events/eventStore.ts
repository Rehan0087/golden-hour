import { inTransaction, type Database } from '../db/database.ts';
import { findOrCreateRun } from '../runs/runIdentity.ts';
import type { CityEvent } from './types.ts';

export interface StoredEvent {
  run_uid: string;
  n: number;
  attempts: number;
  payload: CityEvent;
}

const MAX_ATTEMPTS = 8;

/** Saves an event once. Returns false when we already had it. */
export async function saveEvent(db: Database, cityUrl: string, event: CityEvent): Promise<boolean> {
  return inTransaction(db, async (tx) => {
    // Events of one run arrive in parallel. Without this lock, two could each create the run.
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${cityUrl} ${event.run_id}`]);
    const runUid = await findOrCreateRun(tx, cityUrl, event);
    const saved = await tx.query(
      `INSERT INTO events (run_uid, n, kind, city_time, payload) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (run_uid, n) DO NOTHING`,
      [runUid, event.n, event.kind, event.at, event],
    );
    return saved.rowCount === 1;
  });
}

/** Takes due events for `leaseSeconds`. If the process dies, they become due again after that. */
export async function claimEvents(db: Database, limit: number, leaseSeconds = 300): Promise<StoredEvent[]> {
  const claimed = await db.query(
    `UPDATE events SET attempts = attempts + 1, next_attempt_at = now() + make_interval(secs => $2)
     WHERE (run_uid, n) IN (
       SELECT run_uid, n FROM events WHERE status = 'PENDING' AND next_attempt_at <= now()
       ORDER BY received_at, n LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING run_uid, n, attempts, payload`,
    [limit, leaseSeconds],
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

/** Only for startup: this service runs as one process, so any lease left over belongs to a dead one. */
export async function releaseLeases(db: Database): Promise<void> {
  await db.query(`UPDATE events SET next_attempt_at = now() WHERE status = 'PENDING'`);
}
