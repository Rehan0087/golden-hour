import type pg from 'pg';
import { inTransaction, type Database } from '../db/database.ts';
import type { FreezeProvenance } from '../decisions/releaseScore.ts';
import { toCityTime } from '../runs/cityClock.ts';

export interface CaseMatter {
  runUid: string;
  messageId: string;
  kind: 'THEFT' | 'RELEASE';
  ownerName: string | null;
  customerId?: string | null;
  sourceAccount?: string | null;
  isForSomeoneElse?: boolean;
  claimedAmount: number | null;
  theftRefs: string[];
}

export interface AttachedCase {
  caseUid: string;
  /** Why the message went here. */
  reason: 'NEW' | 'SAME_MESSAGE' | 'SAME_THEFT' | 'SAME_OWNER' | 'FOLLOW_UP';
  parentCaseUid?: string | null;
}

/**
 * Puts a message into the open case it belongs to, opens a linked follow-up case when the matching
 * case is already closed (the City API treats closed cases as final), or opens a brand-new case.
 */
export async function attachToCase(db: Database, matter: CaseMatter): Promise<AttachedCase> {
  return inTransaction(db, async (tx) => {
    // Two messages about one theft can be read at the same moment. One at a time, they can't open two cases.
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`cases ${matter.runUid}`]);
    const sameMessage = (await tx.query(
      'SELECT case_uid, parent_case_uid FROM case_messages JOIN cases USING (case_uid) WHERE case_messages.run_uid = $1 AND message_id = $2',
      [matter.runUid, matter.messageId],
    )).rows[0];
    if (sameMessage) return { caseUid: sameMessage.case_uid, reason: 'SAME_MESSAGE', parentCaseUid: sameMessage.parent_case_uid };

    const matched = await findMatchingCase(tx, matter);
    if (matched && !matched.isClosed) {
      // Attach to the open case and enrich missing owner/account metadata when the owner joins after a relative.
      await tx.query(
        `UPDATE cases SET
           customer_id = coalesce(customer_id, $2),
           source_account = coalesce(source_account, $3),
           owner_name = coalesce(owner_name, $4),
           claimed_amount = coalesce(claimed_amount, $5)
         WHERE case_uid = $1`,
        [matched.caseUid, matter.customerId ?? null, matter.sourceAccount ?? null, matter.ownerName, matter.claimedAmount],
      );
      await tx.query('INSERT INTO case_messages (run_uid, message_id, case_uid) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [matter.runUid, matter.messageId, matched.caseUid]);
      for (const ref of matter.theftRefs) {
        await tx.query('INSERT INTO case_thefts (run_uid, transfer_ref, case_uid) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [matter.runUid, ref, matched.caseUid]);
      }
      return { caseUid: matched.caseUid, reason: matched.reason };
    }

    // Either brand-new or a follow-up to an already-closed case (City API rejects adding messages to closed cases).
    const parentCaseUid = matched?.isClosed ? matched.caseUid : null;
    const caseUid = (await tx.query(
      `INSERT INTO cases (run_uid, kind, owner_name, claimed_amount, parent_case_uid, customer_id, source_account)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING case_uid`,
      [matter.runUid, matter.kind, matter.ownerName, matter.claimedAmount, parentCaseUid, matter.customerId ?? null, matter.sourceAccount ?? null],
    )).rows[0].case_uid as string;
    await tx.query('INSERT INTO case_messages (run_uid, message_id, case_uid) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [matter.runUid, matter.messageId, caseUid]);
    for (const ref of matter.theftRefs) {
      await tx.query('INSERT INTO case_thefts (run_uid, transfer_ref, case_uid) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [matter.runUid, ref, caseUid]);
    }
    return { caseUid, reason: parentCaseUid ? 'FOLLOW_UP' : 'NEW', parentCaseUid };
  });
}

async function findMatchingCase(
  tx: pg.PoolClient, matter: CaseMatter,
): Promise<{ caseUid: string; isClosed: boolean; reason: 'SAME_THEFT' | 'SAME_OWNER' } | null> {
  const pick = async (reason: 'SAME_THEFT' | 'SAME_OWNER', sql: string, values: unknown[]) => {
    const row = (await tx.query(sql, values)).rows[0];
    return row ? { caseUid: row.case_uid as string, isClosed: row.closed_at !== null, reason } : null;
  };

  if (matter.theftRefs.length) {
    const byTheft = await pick(
      'SAME_THEFT',
      `SELECT c.case_uid, c.closed_at FROM case_thefts t JOIN cases c USING (case_uid)
       WHERE t.run_uid = $1 AND t.transfer_ref = ANY($2)
       ORDER BY (c.closed_at IS NULL) DESC, c.opened_at DESC LIMIT 1`,
      [matter.runUid, matter.theftRefs],
    );
    if (byTheft) return byTheft;
  }

  if (matter.kind !== 'THEFT') return null;

  // Prefer authoritative identity matches (same source account or same logged-in customer) before name-based fallback.
  if (matter.sourceAccount) {
    const byAccount = await pick(
      'SAME_OWNER',
      `SELECT c.case_uid, c.closed_at FROM cases c
       WHERE c.run_uid = $1 AND c.kind = 'THEFT' AND c.source_account = $2
         AND (c.claimed_amount IS NULL OR $3::int IS NULL OR c.claimed_amount = $3)
         AND ($4 OR NOT EXISTS (SELECT 1 FROM case_thefts t WHERE t.case_uid = c.case_uid))
       ORDER BY (c.closed_at IS NULL) DESC, c.opened_at DESC LIMIT 1`,
      [matter.runUid, matter.sourceAccount, matter.claimedAmount, matter.theftRefs.length === 0],
    );
    if (byAccount) return byAccount;
  }

  if (matter.customerId) {
    const byCustomer = await pick(
      'SAME_OWNER',
      `SELECT c.case_uid, c.closed_at FROM cases c
       WHERE c.run_uid = $1 AND c.kind = 'THEFT' AND c.customer_id = $2
         AND (c.claimed_amount IS NULL OR $3::int IS NULL OR c.claimed_amount = $3)
         AND ($4 OR NOT EXISTS (SELECT 1 FROM case_thefts t WHERE t.case_uid = c.case_uid))
       ORDER BY (c.closed_at IS NULL) DESC, c.opened_at DESC LIMIT 1`,
      [matter.runUid, matter.customerId, matter.claimedAmount, matter.theftRefs.length === 0],
    );
    if (byCustomer) return byCustomer;
  }

  // Name-only fallback: ONLY when at least one side lacks a customer_id (e.g., a relative reporting by name)
  // AND their known customer_ids / source_accounts do not conflict, so two unrelated people sharing a name never merge.
  if (matter.ownerName) {
    return pick(
      'SAME_OWNER',
      `SELECT c.case_uid, c.closed_at FROM cases c
       WHERE c.run_uid = $1 AND c.kind = 'THEFT' AND lower(trim(c.owner_name)) = lower(trim($2))
         AND (c.customer_id IS NULL OR $5::text IS NULL OR c.customer_id = $5)
         AND (c.source_account IS NULL OR $6::text IS NULL OR c.source_account = $6)
         AND (c.customer_id IS NULL OR $5::text IS NULL)
         AND (c.claimed_amount IS NULL OR $3::int IS NULL OR c.claimed_amount = $3)
         AND ($4 OR NOT EXISTS (SELECT 1 FROM case_thefts t WHERE t.case_uid = c.case_uid))
       ORDER BY (c.closed_at IS NULL) DESC, c.opened_at DESC LIMIT 1`,
      [matter.runUid, matter.ownerName, matter.claimedAmount, matter.theftRefs.length === 0, matter.customerId ?? null, matter.sourceAccount ?? null],
    );
  }
  return null;
}

export async function saveInvestigation(db: Database, caseUid: string, cityTime: string, result: object, reached: Map<string, number>, theftRefs: string[]): Promise<void> {
  await inTransaction(db, async (tx) => {
    await tx.query('INSERT INTO investigations (case_uid, city_time, result) VALUES ($1, $2, $3)', [caseUid, cityTime, result]);
    await tx.query(
      `INSERT INTO case_thefts (run_uid, transfer_ref, case_uid) SELECT run_uid, unnest($2::text[]), case_uid FROM cases WHERE case_uid = $1 ON CONFLICT DO NOTHING`, [caseUid, theftRefs]);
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

/** For each account, how many other believed theft cases of this run had stolen money reach it. */
export async function otherVictims(db: Database, runUid: string, caseUid: string, accountIds: string[]): Promise<Map<string, number>> {
  const found = await db.query(
    `SELECT a.account_id, count(*)::int AS cases
     FROM case_accounts a
     JOIN cases c USING (case_uid)
     LEFT JOIN LATERAL (SELECT result FROM investigations i WHERE i.case_uid = c.case_uid ORDER BY id DESC LIMIT 1) latest ON true
     WHERE c.run_uid = $1 AND a.case_uid <> $2 AND a.account_id = ANY($3)
       AND c.kind = 'THEFT' AND c.outcome IS DISTINCT FROM 'REJECTED'
       AND c.parent_case_uid IS DISTINCT FROM $2
       AND (SELECT parent_case_uid FROM cases WHERE case_uid = $2) IS DISTINCT FROM c.case_uid
       AND (latest.result IS NULL OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(coalesce(latest.result->'thefts', '[]'::jsonb)) t
         WHERE (t->>'estimate')::float >= 0.5
       ))
     GROUP BY a.account_id`, [runUid, caseUid, accountIds]);
  return new Map(found.rows.map((row) => [row.account_id, row.cases]));
}

/** Other open cases of this run whose traced money reached one of these accounts. */
export async function openLinkedCases(db: Database, runUid: string, caseUid: string, accountIds: string[]): Promise<string[]> {
  if (!accountIds.length) return [];
  const found = await db.query(
    `SELECT DISTINCT a.case_uid FROM case_accounts a JOIN cases c USING (case_uid)
     WHERE c.run_uid = $1 AND a.case_uid <> $2 AND c.closed_at IS NULL AND a.account_id = ANY($3)`,
    [runUid, caseUid, accountIds]);
  return found.rows.map((row) => row.case_uid);
}

/** Was this transfer traced as stolen in a believed (non-rejected) theft case of this run? */
export async function isTracedAsStolen(db: Database, runUid: string, ref: string): Promise<boolean> {
  const found = await db.query(
    `SELECT 1 FROM cases c
     JOIN LATERAL (SELECT result FROM investigations i WHERE i.case_uid = c.case_uid ORDER BY id DESC LIMIT 1) i ON true
     WHERE c.run_uid = $1 AND c.kind = 'THEFT' AND c.outcome IS DISTINCT FROM 'REJECTED'
       AND i.result->'trace'->'flows' @> $2::jsonb
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(coalesce(i.result->'thefts', '[]'::jsonb)) t
         WHERE (t->>'estimate')::float >= 0.5
       )
     LIMIT 1`, [runUid, JSON.stringify([{ ref }])]);
  return Boolean(found.rowCount);
}

/** All incoming transfer refs on `accountId` traced as stolen in believed theft cases of this run. */
export async function tracedStolenRefsForAccount(db: Database, runUid: string, accountId: string): Promise<Set<string>> {
  const found = await db.query(
    `SELECT DISTINCT flow->>'ref' AS ref
     FROM cases c
     JOIN LATERAL (SELECT result FROM investigations i WHERE i.case_uid = c.case_uid ORDER BY id DESC LIMIT 1) i ON true,
     jsonb_array_elements(coalesce(i.result->'trace'->'flows', '[]'::jsonb)) flow
     WHERE c.run_uid = $1 AND c.kind = 'THEFT' AND c.outcome IS DISTINCT FROM 'REJECTED'
       AND flow->>'to' = $2
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(coalesce(i.result->'thefts', '[]'::jsonb)) t
         WHERE (t->>'estimate')::float >= 0.5
       )`,
    [runUid, accountId],
  );
  return new Set(found.rows.map((row) => row.ref as string).filter(Boolean));
}

/** Loads stored provenance for freezes placed by our service in this run. */
export async function freezeProvenanceById(db: Database, runUid: string, freezeIds: string[]): Promise<Map<string, FreezeProvenance>> {
  if (!freezeIds.length) return new Map();
  const found = await db.query(
    `SELECT f.freeze_id, f.case_uid, f.accepted_at, f.basis, f.evidence, f.traced_refs, f.theft_refs,
       a.request->'evidence' AS action_evidence
     FROM freezes f
     LEFT JOIN actions a ON a.action_uid = f.action_uid
     WHERE f.run_uid = $1 AND f.freeze_id = ANY($2)`,
    [runUid, freezeIds],
  );
  return new Map(found.rows.map((row) => {
    const evidence = (row.evidence?.length ? row.evidence : Array.isArray(row.action_evidence) ? row.action_evidence : []) as string[];
    const tracedRefs = (row.traced_refs?.length ? row.traced_refs : evidence.filter((id) => id.startsWith('TX-'))) as string[];
    return [row.freeze_id as string, {
      freezeId: row.freeze_id as string,
      caseUid: row.case_uid as string,
      acceptedAt: row.accepted_at ? toCityTime(row.accepted_at) : null,
      basis: row.basis ?? null,
      tracedRefs,
      theftRefs: (row.theft_refs ?? []) as string[],
      evidence,
    }];
  }));
}

export function describeAttachment(messageId: string, reason: AttachedCase['reason']): string {
  const why = {
    NEW: 'opened this case',
    SAME_MESSAGE: 'was looked at again',
    SAME_THEFT: 'reports the same transfer, so it joined this case',
    SAME_OWNER: 'is about the same owner and loss, so it joined this case',
    FOLLOW_UP: 'opened a follow-up case because the earlier case for this matter was already closed',
  };
  return `${messageId} ${why[reason]}`;
}
