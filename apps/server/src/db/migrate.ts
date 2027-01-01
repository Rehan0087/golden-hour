import { readdir, readFile } from 'node:fs/promises';
import { inTransaction, type Database } from './database.ts';

const MIGRATIONS = new URL('./migrations/', import.meta.url);

/** Applies each .sql file once, in name order. The lock stops two starting servers from racing. */
export async function migrate(db: Database): Promise<void> {
  const files = (await readdir(MIGRATIONS)).filter((name) => name.endsWith('.sql')).sort();
  await inTransaction(db, async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('golden-hour-migrations'))`);
    await tx.query('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const applied = new Set((await tx.query('SELECT name FROM migrations')).rows.map((row) => row.name));
    for (const file of files.filter((name) => !applied.has(name))) {
      await tx.query(await readFile(new URL(file, MIGRATIONS), 'utf8'));
      await tx.query('INSERT INTO migrations (name) VALUES ($1)', [file]);
    }
  });
}
