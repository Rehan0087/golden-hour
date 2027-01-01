import type { Database } from '../db/database.ts';
import type { Signal } from './signals.ts';

/** How strongly one correction moves a later decision. It can tip a close case, but not a clear one. */
const WEIGHT = 1.5;
/** Two decisions are similar when at least this share of their reasons is the same. */
const SIMILAR = 0.5;

interface Query {
  bank: string;
  kind: 'THEFT' | 'RELEASE';
  accountType: string;
  /** The codes of the reasons behind the decision. */
  basis: string[];
  caseUid: string;
}

/**
 * Looks for the officer's correction that fits best: the same bank, kind of case and type of account, with similar reasons.
 * It becomes one more reason, shown like all others. For a theft, "stolen" raises the estimate; for a release, "honest" does.
 */
export async function learnFromCorrections(db: Database, { bank, kind, accountType, basis, caseUid }: Query): Promise<Signal[]> {
  const found = (await db.query(
    `SELECT id, verdict, reason, signals FROM corrections WHERE bank = $1 AND kind = $2 AND account_type = $3 AND case_uid <> $4 ORDER BY created_at DESC LIMIT 100`,
    [bank, kind, accountType, caseUid])).rows;
  const best = found.map((row) => ({ ...row, similarity: overlap(row.signals, basis) })).filter((row) => row.similarity >= SIMILAR)
    .sort((a, b) => b.similarity - a.similarity)[0];
  if (!best) return [];
  const raises = best.verdict === (kind === 'THEFT' ? 'STOLEN' : 'HONEST');
  return [{
    code: 'OFFICER_CORRECTION', weight: raises ? WEIGHT : -WEIGHT,
    text: `An officer corrected a similar earlier decision (no. ${best.id}): the money was ${best.verdict === 'HONEST' ? 'honest' : 'stolen'}. They wrote: "${best.reason}"`,
  }];
}

export function overlap(a: string[], b: string[]): number {
  const all = new Set([...a, ...b]);
  return all.size ? [...all].filter((code) => a.includes(code) && b.includes(code)).length / all.size : 0;
}
