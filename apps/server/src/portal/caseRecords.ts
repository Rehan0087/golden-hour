import type { ActionRequest } from '../actions/actionTypes.ts';
import type { Investigation } from '../cases/investigator.ts';
import type { Database } from '../db/database.ts';
import type { MessageReceived } from '../events/types.ts';
import { toCityTime } from '../runs/cityClock.ts';

/** A case as our records hold it. Never send this to a browser: visibility.ts turns it into what a bank may see. */
export interface StoredCase {
  caseUid: string;
  parentCaseUid: string | null;
  kind: 'THEFT' | 'RELEASE';
  ownerName: string | null;
  openedAt: string;
  closedAt: string | null;
  outcome: string | null;
  messageToCaller: string | null;
  reportToBank: string | null;
  run: { runUid: string; runId: string; status: string; endsAt: string | null };
  result: Investigation | null;
  messages: { message: MessageReceived; method: string; reply: string | null; givesOrders: boolean }[];
  freezes: { freezeId: string; accountId: string; amount: number; kind: string; basis: string; status: string; expiresAt: string | null }[];
  actions: {
    key: string;
    type: string;
    status: string;
    request: ActionRequest;
    resultStatus: string | null;
    reason: string | null;
    supersededReason: string | null;
    error: string | null;
  }[];
  steps: { at: string; kind: string; text: string; key: string | null }[];
  evidence: { id: string; info: string | null; text: string | null }[];
  corrections: { id: number; accountId: string; verdict: string; reason: string; by: string }[];
  ruleQuotes: Map<string, string>;
  /** Estimated LLM cost in US dollars. */
  cost: number;
}

export interface StoredFreezeRow {
  freezeId: string;
  accountId: string;
  amount: number;
  kind: string;
  basis: string;
  status: string;
  expiresAt: string | null;
  caseUid: string;
  run: string;
}

const BANK_PREFIX: Record<string, string> = { BCB: 'BC', DOEL: 'DW', NEON: 'NB', OHB: 'OH', SKY: 'SK' };
const time = (value: Date | null) => value && toCityTime(value);

const VISIBLE_CASE_PREDICATE = `
  ($3::text IS NULL
    OR EXISTS (SELECT 1 FROM case_messages cm JOIN events e ON e.run_uid = cm.run_uid AND e.kind = 'MESSAGE' AND e.payload->>'id' = cm.message_id
               WHERE cm.case_uid = c.case_uid AND e.payload->>'bank' = $3)
    OR left(coalesce(i.result->>'sourceAccount', ''), 2) = $4
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(i.result->'accounts', '[]'::jsonb)) a WHERE a->>'bank' = $3)
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(i.result->'freezes', '[]'::jsonb)) f WHERE f->>'bank' = $3)
    OR EXISTS (SELECT 1 FROM case_accounts ca WHERE ca.case_uid = c.case_uid AND left(ca.account_id, 2) = $4)
    OR EXISTS (SELECT 1 FROM freezes f WHERE f.case_uid = c.case_uid AND left(f.account_id, 2) = $4))
`;

/** Total number of cases visible to `viewerBank` (or all for admin), computed before pagination. */
export async function countVisibleCases(db: Database, viewerBank?: string | null): Promise<number> {
  const bank = viewerBank ?? null;
  const prefix = bank ? (BANK_PREFIX[bank] ?? '') : null;
  const row = (await db.query(
    `SELECT count(*)::int AS total
     FROM cases c
     LEFT JOIN LATERAL (SELECT result FROM investigations i WHERE i.case_uid = c.case_uid ORDER BY id DESC LIMIT 1) i ON true
     WHERE ($1::uuid[] IS NULL OR c.case_uid = ANY($1)) AND ${VISIBLE_CASE_PREDICATE} AND $2::int >= 0`,
    [null, 0, bank, prefix],
  )).rows[0];
  return row?.total ?? 0;
}

/** Loads cases in deterministic newest-first order with bank visibility applied BEFORE limit/offset. */
export async function loadStoredCases(
  db: Database, filter: { caseUids?: string[]; limit?: number; offset?: number; viewerBank?: string | null }, ruleQuotes: Map<string, string>,
): Promise<StoredCase[]> {
  const bank = filter.viewerBank ?? null;
  const prefix = bank ? (BANK_PREFIX[bank] ?? '') : null;
  const cases = (await db.query(
    `SELECT c.*, r.run_id, r.status AS run_status, r.ends_at, i.result
     FROM cases c JOIN runs r USING (run_uid)
     LEFT JOIN LATERAL (SELECT result FROM investigations i WHERE i.case_uid = c.case_uid ORDER BY id DESC LIMIT 1) i ON true
     WHERE ($1::uuid[] IS NULL OR c.case_uid = ANY($1)) AND ${VISIBLE_CASE_PREDICATE}
     ORDER BY c.opened_at DESC, c.case_uid DESC LIMIT $2 OFFSET $5`,
    [filter.caseUids ?? null, filter.limit ?? 200, bank, prefix, filter.offset ?? 0],
  )).rows;
  const ids = cases.map((row) => row.case_uid);
  if (!ids.length) return [];
  const group = async (sql: string) => Map.groupBy((await db.query(sql, [ids])).rows, (row) => row.case_uid as string);
  const [messages, freezes, actions, steps, evidence, corrections, costs] = await Promise.all([
    group(`SELECT m.case_uid, e.payload AS message, g.method, coalesce((g.reading->>'givesOrders')::boolean, false) AS "givesOrders", p.text AS reply
           FROM case_messages m
           JOIN events e ON e.run_uid = m.run_uid AND e.kind = 'MESSAGE' AND e.payload->>'id' = m.message_id
           LEFT JOIN readings g ON g.run_uid = m.run_uid AND g.source_id = m.message_id
           LEFT JOIN replies p ON p.run_uid = m.run_uid AND p.message_id = m.message_id AND p.sent_at IS NOT NULL
           WHERE m.case_uid = ANY($1) ORDER BY e.n`),
    group('SELECT * FROM freezes WHERE case_uid = ANY($1) ORDER BY accepted_at, freeze_id'),
    group('SELECT case_uid, key, type, status, request, result, superseded_reason, error FROM actions WHERE case_uid = ANY($1) ORDER BY planned_at, action_uid'),
    group(`SELECT s.case_uid, s.city_time, s.kind, s.summary, coalesce(s.detail->>'key', a.key) AS key FROM case_steps s
           LEFT JOIN actions a ON a.case_uid = s.case_uid AND s.kind = 'RESULT' AND s.summary LIKE a.key || ':%' WHERE s.case_uid = ANY($1) ORDER BY s.id`),
    group('SELECT case_uid, evidence_id, info, text FROM evidence WHERE case_uid = ANY($1) ORDER BY city_time'),
    group('SELECT c.*, u.name FROM corrections c JOIN users u USING (user_id) WHERE case_uid = ANY($1)'),
    group(`SELECT s.case_uid, sum(l.cost_usd)::float AS cost FROM (
             SELECT case_uid, run_uid, message_id AS source_id FROM case_messages
             UNION SELECT case_uid, run_uid, evidence_id FROM evidence
             UNION SELECT m.case_uid, m.run_uid, f->>'id' FROM case_messages m JOIN events e ON e.run_uid = m.run_uid AND e.kind = 'MESSAGE' AND e.payload->>'id' = m.message_id,
               jsonb_array_elements(e.payload->'attachments') f
           ) s JOIN llm_calls l USING (run_uid, source_id) WHERE s.case_uid = ANY($1) GROUP BY s.case_uid`),
  ]);
  return cases.map((row): StoredCase => {
    const of = (found: Map<string, Record<string, any>[]>) => found.get(row.case_uid) ?? [];
    return {
      caseUid: row.case_uid, parentCaseUid: row.parent_case_uid ?? null, kind: row.kind, ownerName: row.owner_name,
      closedAt: time(row.closed_at), outcome: row.closed_at ? row.outcome : null,
      messageToCaller: row.closed_at ? row.message_to_caller : null, reportToBank: row.closed_at ? row.report_to_bank : null,
      openedAt: of(messages)[0]?.message.at ?? toCityTime(row.opened_at),
      run: { runUid: row.run_uid, runId: row.run_id, status: row.run_status, endsAt: time(row.ends_at) }, result: row.result,
      messages: of(messages).map(({ message, method, reply, givesOrders }) => ({ message, method, reply, givesOrders: Boolean(givesOrders) })),
      freezes: of(freezes).map((freeze) => ({ freezeId: freeze.freeze_id, accountId: freeze.account_id, amount: freeze.amount, kind: freeze.kind, basis: freeze.basis, status: freeze.status, expiresAt: time(freeze.expires_at) })),
      actions: of(actions).map((action) => ({
        key: action.key, type: action.type, status: action.status, request: action.request,
        resultStatus: action.result?.status ?? null, reason: action.result?.reason ?? null,
        supersededReason: action.superseded_reason ?? null, error: action.error ?? null,
      })),
      steps: of(steps).map((step) => ({ at: toCityTime(step.city_time), kind: step.kind, text: step.summary, key: step.key })),
      evidence: of(evidence).map((entry) => ({ id: entry.evidence_id, info: entry.info, text: entry.text })),
      corrections: of(corrections).map((entry) => ({ id: Number(entry.id), accountId: entry.account_id, verdict: entry.verdict, reason: entry.reason, by: entry.name })),
      ruleQuotes, cost: of(costs)[0]?.cost ?? 0,
    };
  });
}

/** Loads freezes directly with bank visibility applied BEFORE pagination and deterministic ordering. */
export async function loadVisibleFreezesPage(
  db: Database, viewerBank: string | null, { limit, offset }: { limit: number; offset: number },
): Promise<{ items: StoredFreezeRow[]; total: number; totalHeld: number }> {
  const prefix = viewerBank ? (BANK_PREFIX[viewerBank] ?? '') : null;
  const [summary, rows] = await Promise.all([
    db.query(
      `SELECT count(*)::int AS total,
         coalesce(sum(CASE WHEN status IN ('STARTING', 'ACTIVE', 'UNDER_REVIEW') THEN amount ELSE 0 END), 0)::int AS "totalHeld"
       FROM freezes WHERE $1::text IS NULL OR left(account_id, 2) = $1`,
      [prefix],
    ),
    db.query(
      `SELECT f.freeze_id, f.account_id, f.amount, f.kind, f.basis, f.status, f.expires_at, f.case_uid, r.run_id
       FROM freezes f JOIN cases c USING (case_uid) JOIN runs r ON r.run_uid = f.run_uid
       WHERE $1::text IS NULL OR left(f.account_id, 2) = $1
       ORDER BY coalesce(f.accepted_at, c.opened_at) DESC, f.freeze_id DESC, f.case_uid DESC
       LIMIT $2 OFFSET $3`,
      [prefix, limit, offset],
    ),
  ]);
  return {
    total: summary.rows[0]?.total ?? 0,
    totalHeld: summary.rows[0]?.totalHeld ?? 0,
    items: rows.rows.map((row) => ({
      freezeId: row.freeze_id, accountId: row.account_id, amount: row.amount, kind: row.kind, basis: row.basis,
      status: row.status, expiresAt: time(row.expires_at), caseUid: row.case_uid, run: row.run_id,
    })),
  };
}

/** Cases of the same run whose stolen money reached one of the same accounts. */
export async function linkedCaseIds(db: Database, caseUid: string): Promise<string[]> {
  const found = await db.query(
    `SELECT DISTINCT b.case_uid FROM case_accounts a JOIN case_accounts b USING (account_id)
     JOIN cases ca ON ca.case_uid = a.case_uid JOIN cases cb ON cb.case_uid = b.case_uid
     WHERE a.case_uid = $1 AND b.case_uid <> $1 AND ca.run_uid = cb.run_uid AND cb.outcome IS DISTINCT FROM 'REJECTED'`, [caseUid]);
  return found.rows.map((row) => row.case_uid);
}
