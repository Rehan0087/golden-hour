import { readFile } from 'node:fs/promises';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { CityClient, CityDocument } from '../city/cityClient.ts';
import type { Database } from '../db/database.ts';
import { pdfText } from '../reading/pdf.ts';
import { RuleReadingSchema, type RuleDocument } from './ruleTypes.ts';

/**
 * The rules of every document that has any, prepared once and checked by a person.
 * The library is the same on both servers, so this file stays valid on both.
 */
const PREPARED_RULES = new URL('../../library/rules.json', import.meta.url);
const PreparedRules = z.array(z.object({
  id: z.string(), issuer: z.string(), title: z.string(), effective: z.string(), replaces: z.string().nullable(),
  reading: RuleReadingSchema,
}));

export async function loadPreparedRules(): Promise<RuleDocument[]> {
  return PreparedRules.parse(JSON.parse(await readFile(PREPARED_RULES, 'utf8')));
}

/** Copies documents we don't have yet from the city. Returns how many were new. */
export async function loadLibrary(db: Database, city: CityClient, log: FastifyBaseLogger): Promise<number> {
  const known = new Set((await db.query('SELECT id FROM documents')).rows.map((row) => row.id));
  const missing = (await city.documents()).filter((document) => !known.has(document.id));
  for (const document of missing) await saveDocument(db, city, document);
  if (missing.length) log.info({ added: missing.length }, 'bank documents loaded');
  return missing.length;
}

async function saveDocument(db: Database, city: CityClient, document: CityDocument): Promise<void> {
  const pdf = document.attachment && await city.libraryFile(document.attachment.url);
  const body = document.body ?? (pdf && await pdfText(pdf));
  await db.query(
    `INSERT INTO documents (id, issuer, title, issued, effective, replaces, body, pdf) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (id) DO NOTHING`,
    [document.id, document.issuer, document.title, document.issued, document.effective, document.replaces, body, pdf],
  );
}

/** The rule documents that count in a run: the library, changed by that run's rule changes. */
export async function runRules(db: Database, library: RuleDocument[], runUid: string): Promise<{ documents: RuleDocument[]; withdrawn: Set<string> }> {
  const changes = (await db.query(
    'SELECT withdrawn_id, document, reading FROM run_rule_changes WHERE run_uid = $1 ORDER BY n', [runUid])).rows;
  return {
    documents: [...library, ...changes.map(({ document, reading }) => ({ ...document, reading }) as RuleDocument)],
    withdrawn: new Set(changes.map((change) => change.withdrawn_id)),
  };
}
