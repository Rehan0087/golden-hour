import type { FastifyBaseLogger } from 'fastify';
import { CityError, type CityClient } from '../city/cityClient.ts';
import type { Database } from '../db/database.ts';
import { saveEvent } from './eventStore.ts';

/**
 * Fetches events we missed in every unfinished run. Returns how many were new.
 * It always reads the whole inbox: the first events carry the bank tokens, which show
 * whether this run_id still means the run we know.
 */
export async function catchUp(db: Database, city: CityClient, cityUrl: string, log: FastifyBaseLogger): Promise<number> {
  const unfinished = await db.query(
    `SELECT DISTINCT run_id FROM runs WHERE city_url = $1 AND status IN ('JOINING', 'RUNNING')`, [cityUrl]);
  let recovered = 0;
  for (const { run_id: runId } of unfinished.rows) {
    try {
      for (const event of await city.inbox(runId)) if (await saveEvent(db, cityUrl, event)) recovered++;
      await closeReplacedRuns(db, cityUrl, runId);
    } catch (error) {
      if (!(error instanceof CityError)) throw error;
      if (error.code === 'RUN_NOT_FOUND') await markGone(db, cityUrl, runId);
      else log.warn({ runId, error: error.message }, 'could not read the inbox');
    }
  }
  if (recovered) log.info({ recovered }, 'caught up on missed events');
  return recovered;
}

/** An older unfinished run with the same run_id belonged to a server that no longer exists. */
async function closeReplacedRuns(db: Database, cityUrl: string, runId: string): Promise<void> {
  await db.query(
    `UPDATE runs SET status = 'GONE' WHERE city_url = $1 AND run_id = $2 AND status IN ('JOINING', 'RUNNING')
       AND created_at < (SELECT max(created_at) FROM runs WHERE city_url = $1 AND run_id = $2)`,
    [cityUrl, runId],
  );
}

async function markGone(db: Database, cityUrl: string, runId: string): Promise<void> {
  await db.query(
    `UPDATE runs SET status = 'GONE' WHERE city_url = $1 AND run_id = $2 AND status IN ('JOINING', 'RUNNING')`, [cityUrl, runId]);
}
