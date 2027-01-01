import type { FastifyBaseLogger } from 'fastify';
import { CityError, type CityClient } from '../city/cityClient.ts';
import { inTransaction, type Database } from '../db/database.ts';
import { retireRuns, type SimulatorSource } from '../runs/runIdentity.ts';
import { saveEvent } from './eventStore.ts';

/**
 * Fetches events we missed in every unfinished run of the currently configured simulator source.
 * It always reads the whole inbox: the first events carry the bank tokens, which show
 * whether this run_id still means the run instance we know.
 */
export async function catchUp(db: Database, city: CityClient, source: SimulatorSource, log: FastifyBaseLogger): Promise<number> {
  const unfinished = await db.query(
    `SELECT DISTINCT run_id FROM runs WHERE city_url = $1 AND source_hash = $2 AND status IN ('JOINING', 'RUNNING')`,
    [source.cityUrl, source.sourceHash],
  );
  let recovered = 0;
  for (const { run_id: runId } of unfinished.rows) {
    try {
      for (const event of await city.inbox(runId)) if (await saveEvent(db, source, event)) recovered++;
      await closeReplacedRuns(db, source, runId);
    } catch (error) {
      if (!(error instanceof CityError)) throw error;
      if (error.code === 'RUN_NOT_FOUND') await markGone(db, source, runId);
      else log.warn({ runId, error: error.message }, 'could not read the inbox');
    }
  }
  if (recovered) log.info({ recovered }, 'caught up on missed events');
  return recovered;
}

/** An older unfinished run with the same run_id belonged to a simulator instance that no longer exists. */
async function closeReplacedRuns(db: Database, source: SimulatorSource, runId: string): Promise<void> {
  await inTransaction(db, async (tx) => {
    const older = (await tx.query(
      `SELECT run_uid FROM runs WHERE city_url = $1 AND source_hash = $2 AND run_id = $3 AND status IN ('JOINING', 'RUNNING')
         AND created_at < (SELECT max(created_at) FROM runs WHERE city_url = $1 AND source_hash = $2 AND run_id = $3)`,
      [source.cityUrl, source.sourceHash, runId],
    )).rows.map((row) => row.run_uid as string);
    if (older.length) await retireRuns(tx, older, 'Superseded by a newer run instance');
  });
}

async function markGone(db: Database, source: SimulatorSource, runId: string): Promise<void> {
  await inTransaction(db, async (tx) => {
    const gone = (await tx.query(
      `SELECT run_uid FROM runs WHERE city_url = $1 AND source_hash = $2 AND run_id = $3 AND status IN ('JOINING', 'RUNNING')`,
      [source.cityUrl, source.sourceHash, runId],
    )).rows.map((row) => row.run_uid as string);
    if (gone.length) await retireRuns(tx, gone, 'Run no longer exists on simulator (RUN_NOT_FOUND)');
  });
}
