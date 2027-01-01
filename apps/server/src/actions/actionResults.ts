import type { CaseManager } from '../cases/caseManager.ts';
import { addStep } from '../cases/caseStore.ts';
import type { Investigator } from '../cases/investigator.ts';
import type { CityClient } from '../city/cityClient.ts';
import { bankOf } from '../city/records.ts';
import type { Database } from '../db/database.ts';
import type { ActionResultReceived, CallerUpdated, FreezeLapsed } from '../events/types.ts';
import type { Reader } from '../reading/reader.ts';
import { addMinutes } from '../runs/cityClock.ts';
import type { Action, ActionResult, Info } from './actionTypes.ts';

interface Tools {
  db: Database;
  city: CityClient;
  reader: Reader;
  investigator: Investigator;
  cases: CaseManager;
}

/** Used when a temporary freeze comes back under a rule whose length we couldn't read. Short is the careful guess. */
const UNKNOWN_DURATION = 30;
/** Answers that tell a story, which the LLM must read. From the others, plain code takes the ids and amounts. */
const STORIES: Info[] = ['HOW_IT_HAPPENED', 'SOURCE_OF_MONEY', 'RECENT_ACTIVITY', 'AMOUNT_AND_TIME', 'TRANSACTION_ID', 'RECIPIENT'];

export async function receiveResult(tools: Tools, runUid: string, { action_id, at, run_id, result }: ActionResultReceived): Promise<void> {
  const { db, cases } = tools;
  const action = (await db.query(
    'SELECT a.* FROM actions a JOIN cases c USING (case_uid) WHERE c.run_uid = $1 AND a.city_action_id = $2', [runUid, action_id])).rows[0] as Action | undefined;
  if (!action) {
    // Its start may have timed out. Looking at the cases finds it, and then this event is handled again.
    const waiting = await db.query(`SELECT DISTINCT case_uid FROM actions a JOIN cases c USING (case_uid) WHERE c.run_uid = $1 AND a.status IN ('SENDING', 'UNKNOWN')`, [runUid]);
    for (const row of waiting.rows) cases.look(row.case_uid);
    throw new Error(`No action is known yet as ${action_id}`);
  }
  await saveWhatItBrought(tools, runUid, run_id, action, result, at);
  const isNew = (await db.query(`UPDATE actions SET status = 'DONE', result = $2 WHERE action_uid = $1 AND status <> 'DONE'`, [action.action_uid, result])).rowCount;
  if (isNew) await addStep(db, action.case_uid, at, 'RESULT', `${action.key}: ${describeResult(result)}`, result);
  cases.look(action.case_uid);
}

export async function receiveUpdate(tools: Tools, runUid: string, update: CallerUpdated): Promise<void> {
  const found = (await tools.db.query('SELECT case_uid FROM case_messages WHERE run_uid = $1 AND message_id = $2', [runUid, update.message_id])).rows[0];
  if (!found) return;
  await saveStatement(tools, runUid, update.run_id, found.case_uid, update.info, update, update.at);
  await addStep(tools.db, found.case_uid, update.at, 'RESULT', `The caller sent ${update.info} later`, update);
  tools.cases.look(found.case_uid);
}

export async function receiveLapse({ db, cases }: Tools, runUid: string, lapse: FreezeLapsed): Promise<void> {
  const freeze = (await db.query(
    `UPDATE freezes SET status = 'LAPSED' WHERE run_uid = $1 AND freeze_id = $2
     RETURNING case_uid, basis, round(extract(epoch FROM $3::timestamptz - accepted_at) / 60)::int AS minutes`, [runUid, lapse.freeze_id, lapse.at])).rows[0];
  if (!freeze) return;
  if (freeze.minutes > 0) {
    await db.query(
      `INSERT INTO observed_freeze_lengths (basis, minutes) VALUES ($1, $2)
       ON CONFLICT (basis) DO UPDATE SET minutes = excluded.minutes, observed_at = now()`, [freeze.basis, freeze.minutes]);
  }
  await addStep(db, freeze.case_uid, lapse.at, 'RESULT', `Freeze ${lapse.freeze_id} ended without being confirmed`);
  cases.look(freeze.case_uid);
}

async function saveWhatItBrought(tools: Tools, runUid: string, runId: string, { case_uid, request }: Action, result: ActionResult, at: string): Promise<void> {
  const { db, investigator } = tools;
  if (request.type === 'ASK_CALLER' && result.status === 'AVAILABLE') {
    await saveStatement(tools, runUid, runId, case_uid, request.info, result, at);
  }
  if (request.type === 'ESCALATE' && result.status === 'APPROVED') {
    await db.query(
      `INSERT INTO evidence (run_uid, evidence_id, case_uid, kind, account_id, amount, city_time) VALUES ($1, $2, $3, 'APPROVAL', $4, $5, $6) ON CONFLICT DO NOTHING`,
      [runUid, result.evidence_id, case_uid, request.account_id, request.amount, at]);
  }
  if (result.status !== 'ACCEPTED') return;
  if (request.type === 'REQUEST_FREEZE') {
    const rule = (await investigator.rules(runUid, { bank: bankOf(request.account_id), action: 'FREEZE', amount: request.amount, at })).find((option) => option.basis === request.basis && option.durationMinutes);
    // What we have seen counts for more than what the document says.
    const observed = (await db.query('SELECT minutes FROM observed_freeze_lengths WHERE basis = $1', [request.basis])).rows[0]?.minutes;
    const expiresAt = result.kind === 'TEMPORARY' ? addMinutes(at, observed ?? rule?.durationMinutes ?? UNKNOWN_DURATION) : null;
    await db.query(
      `INSERT INTO freezes (run_uid, freeze_id, case_uid, account_id, amount, kind, basis, status, expires_at, accepted_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 'STARTING', $8, $9)
       ON CONFLICT (run_uid, freeze_id) DO UPDATE SET expires_at = excluded.expires_at, accepted_at = excluded.accepted_at, kind = excluded.kind`,
      [runUid, result.freeze_id, case_uid, request.account_id, request.amount, result.kind ?? 'PERMANENT', request.basis, expiresAt, at]);
  }
  if (request.type === 'CONFIRM_FREEZE') {
    await db.query(`UPDATE freezes SET kind = 'PERMANENT', status = 'ACTIVE', expires_at = NULL, basis = $3 WHERE run_uid = $1 AND freeze_id = $2`, [runUid, request.freeze_id, request.basis]);
  }
  if (request.type === 'RELEASE_FREEZE') {
    await db.query(`UPDATE freezes SET status = 'RELEASED', expires_at = NULL WHERE run_uid = $1 AND freeze_id = $2`, [runUid, request.freeze_id]);
  }
}

async function saveStatement({ db, city, reader }: Tools, runUid: string, runId: string, caseUid: string, info: Info, answer: Pick<ActionResult, 'evidence_id' | 'text' | 'attachments'>, at: string): Promise<void> {
  const save = (id: string, kind: 'STATEMENT' | 'FILE', text: string | null, reading: object | null) => db.query(
    `INSERT INTO evidence (run_uid, evidence_id, case_uid, kind, info, text, reading, city_time) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
    [runUid, id, caseUid, kind, info, text, reading, at]);
  await Promise.all([
    (async () => {
      const reading = answer.text && STORIES.includes(info) ? (await reader.message(runUid, answer.evidence_id!, answer.text)).reading : null;
      await save(answer.evidence_id!, 'STATEMENT', answer.text ?? null, reading);
    })(),
    ...(answer.attachments ?? []).map(async (file) => {
      const { reading } = await reader.file(runUid, file.id, await city.callerFile(runId, file));
      await save(file.id, 'FILE', null, reading);
    }),
  ]);
}

function describeResult(result: ActionResult): string {
  const details = [result.reason, result.freeze_id, result.kind, result.renewed && 'renewed', result.evidence_id, result.text && `"${result.text}"`, result.attachments?.length && `${result.attachments.length} file(s)`, result.ends_at && `until ${result.ends_at.slice(11, 16)}`];
  return [result.status ?? 'Started', ...details.filter(Boolean)].join(', ');
}
