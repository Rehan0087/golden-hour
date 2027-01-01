import type { Investigation } from '../cases/investigator.ts';
import type { Database } from '../db/database.ts';
import type { MessageReceived } from '../events/types.ts';
import { toCityTime } from '../runs/cityClock.ts';

/** A case as our records hold it. Never send this to a browser: visibility.ts turns it into what a bank may see. */
export interface StoredCase {
  caseUid: string;
  kind: 'THEFT' | 'RELEASE';
  ownerName: string | null;
  openedAt: string;
  closedAt: string | null;
  outcome: string | null;
  messageToCaller: string | null;
  reportToBank: string | null;
  run: { runUid: string; runId: string; status: string; endsAt: string | null };
  result: Investigation | null;
  messages: { message: MessageReceived; method: string; reply: string | null }[];
  freezes: { freezeId: string; accountId: string; amount: number; kind: string; basis: string; status: string; expiresAt: string | null }[];
  steps: { at: string; kind: string; text: string; key: string | null }[];
  evidence: { id: string; info: string | null; text: string | null }[];
  corrections: { id: number; accountId: string; verdict: string; reason: string; by: string }[];
  ruleQuotes: Map<string, string>;
  /** Estimated LLM cost in US dollars. */
  cost: number;
}

const time = (value: Date | null) => value && toCityTime(value);

/** Loads cases, newest first. Without ids, it takes the newest ones. */
export async function loadStoredCases(db: Database, filter: { caseUids?: string[]; limit?: number }, ruleQuotes: Map<string, string>): Promise<StoredCase[]> {
  const cases = (await db.query(
    `SELECT c.*, r.run_id, r.status AS run_status, r.ends_at, i.result
     FROM cases c JOIN runs r USING (run_uid)
     LEFT JOIN LATERAL (SELECT result FROM investigations i WHERE i.case_uid = c.case_uid ORDER BY id DESC LIMIT 1) i ON true
     WHERE $1::uuid[] IS NULL OR c.case_uid = ANY($1) ORDER BY c.opened_at DESC LIMIT $2`, [filter.caseUids ?? null, filter.limit ?? 200])).rows;
  const ids = cases.map((row) => row.case_uid);
  const group = async (sql: string) => Map.groupBy((await db.query(sql, [ids])).rows, (row) => row.case_uid as string);
  const [messages, freezes, steps, evidence, corrections, costs] = await Promise.all([
    group(`SELECT m.case_uid, e.payload AS message, g.method, p.text AS reply FROM case_messages m
           JOIN events e ON e.run_uid = m.run_uid AND e.kind = 'MESSAGE' AND e.payload->>'id' = m.message_id
           LEFT JOIN readings g ON g.run_uid = m.run_uid AND g.source_id = m.message_id
           LEFT JOIN replies p ON p.run_uid = m.run_uid AND p.message_id = m.message_id AND p.sent_at IS NOT NULL
           WHERE m.case_uid = ANY($1) ORDER BY e.n`),
    group('SELECT * FROM freezes WHERE case_uid = ANY($1) ORDER BY accepted_at, freeze_id'),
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
      caseUid: row.case_uid, kind: row.kind, ownerName: row.owner_name, closedAt: time(row.closed_at), outcome: row.closed_at ? row.outcome : null,
      messageToCaller: row.closed_at ? row.message_to_caller : null, reportToBank: row.closed_at ? row.report_to_bank : null,
      openedAt: of(messages)[0]?.message.at ?? toCityTime(row.opened_at),
      run: { runUid: row.run_uid, runId: row.run_id, status: row.run_status, endsAt: time(row.ends_at) }, result: row.result,
      messages: of(messages).map(({ message, method, reply }) => ({ message, method, reply })),
      freezes: of(freezes).map((freeze) => ({ freezeId: freeze.freeze_id, accountId: freeze.account_id, amount: freeze.amount, kind: freeze.kind, basis: freeze.basis, status: freeze.status, expiresAt: time(freeze.expires_at) })),
      steps: of(steps).map((step) => ({ at: toCityTime(step.city_time), kind: step.kind, text: step.summary, key: step.key })),
      evidence: of(evidence).map((entry) => ({ id: entry.evidence_id, info: entry.info, text: entry.text })),
      corrections: of(corrections).map((entry) => ({ id: Number(entry.id), accountId: entry.account_id, verdict: entry.verdict, reason: entry.reason, by: entry.name })),
      ruleQuotes, cost: of(costs)[0]?.cost ?? 0,
    };
  });
}

/** Cases of the same run whose stolen money reached one of the same accounts. */
export async function linkedCaseIds(db: Database, caseUid: string): Promise<string[]> {
  const found = await db.query(
    `SELECT DISTINCT b.case_uid FROM case_accounts a JOIN case_accounts b USING (account_id)
     JOIN cases ca ON ca.case_uid = a.case_uid JOIN cases cb ON cb.case_uid = b.case_uid
     WHERE a.case_uid = $1 AND b.case_uid <> $1 AND ca.run_uid = cb.run_uid`, [caseUid]);
  return found.rows.map((row) => row.case_uid);
}
