import type { FastifyBaseLogger } from 'fastify';
import { CityError, type CityClient } from '../city/cityClient.ts';
import type { CityFreeze } from '../city/records.ts';
import type { Database } from '../db/database.ts';
import type { SimulatorSource } from '../runs/runIdentity.ts';
import type { Action, ActionResult, FreezeRequestRecord } from './actionTypes.ts';

interface CityCase {
  runId: string;
  cityCaseId: string;
}

interface StrangerAction {
  action_id: string;
  type: string;
  started_at?: string;
  ready_at: string;
  result: ActionResult | null;
  freeze?: CityFreeze | null;
  freezeRequest?: FreezeRequestRecord | null;
}

/** Sends saved actions to the city. Each is marked before it goes out, so its state is never a guess. */
export class ActionSender {
  private readonly db: Database;
  private readonly city: CityClient;
  private readonly log: FastifyBaseLogger;

  constructor(db: Database, city: CityClient, log: FastifyBaseLogger) {
    this.db = db;
    this.city = city;
    this.log = log;
  }

  /** Reconciles timed-out/interrupted UNKNOWN actions, then dispatches due PLANNED actions. */
  async sendDue(caseUid: string, cityCase: CityCase, now?: string, shouldSend?: (action: Action) => Promise<boolean>): Promise<void> {
    await this.reconcileUnknown(caseUid, cityCase);
    await this.sendPlanned(caseUid, cityCase, now, shouldSend);
  }

  /**
   * Reconciles UNKNOWN actions against the city's case file BEFORE replanning or dispatching replacements.
   * Matches only when correlation is unambiguous (1-to-1 or uniquely matched by authoritative fields);
   * otherwise keeps the action UNKNOWN rather than risking swapped bindings or duplicate freezes.
   */
  async reconcileUnknown(caseUid: string, cityCase: CityCase): Promise<void> {
    const unknown = (await this.db.query(
      `SELECT * FROM actions WHERE case_uid = $1 AND status = 'UNKNOWN' AND next_try_at <= now() ORDER BY planned_at`,
      [caseUid],
    )).rows as Action[];
    if (!unknown.length) return;
    await this.findOutWhatHappened(caseUid, unknown, cityCase);
  }

  /** Dispatches due PLANNED actions, optionally checking right before each send that case state hasn't gone stale. */
  async sendPlanned(caseUid: string, cityCase: CityCase, now?: string, shouldSend?: (action: Action) => Promise<boolean>): Promise<void> {
    const planned = (await this.db.query(
      `SELECT * FROM actions WHERE case_uid = $1 AND status = 'PLANNED' AND next_try_at <= now() ORDER BY planned_at`,
      [caseUid],
    )).rows as Action[];
    await Promise.all(planned.map((action) => this.send(action, cityCase, now, shouldSend)));
  }

  private async send(action: Action, { runId, cityCaseId }: CityCase, now?: string, shouldSend?: (action: Action) => Promise<boolean>): Promise<void> {
    if (shouldSend && !await shouldSend(action)) return;
    // Atomically claim the PLANNED row so an action superseded concurrently can never be dispatched.
    const claimed = await this.db.query(
      `UPDATE actions SET status = 'SENDING', tries = tries + 1, sent_at = coalesce($2::timestamptz, now())
       WHERE action_uid = $1 AND status = 'PLANNED' RETURNING action_uid`,
      [action.action_uid, now ?? null],
    );
    if (!claimed.rowCount) return;

    try {
      const started = await this.city.startAction(runId, cityCaseId, action.request, action.action_uid);
      await this.markStarted(action.action_uid, started.action_id, started.ready_at);
    } catch (error) {
      if (!(error instanceof CityError)) throw error;
      this.log.warn({ runId, type: action.request.type, code: error.code, error: error.message }, 'action not started');
      if (error.failure === 'REFUSED') {
        await this.db.query(
          `UPDATE actions SET status = 'FAILED', error = $2, error_code = $3, http_status = $4 WHERE action_uid = $1`,
          [action.action_uid, error.message, error.code, error.httpStatus ?? null],
        );
      } else {
        // NOT_DONE: safe to send again with same Idempotency-Key. UNKNOWN: reconcile before retrying.
        const delay = Math.min(2 ** action.tries, 20);
        await this.db.query(
          `UPDATE actions SET status = $2, error = $3, error_code = $4, http_status = $5, next_try_at = now() + make_interval(secs => $6) WHERE action_uid = $1`,
          [action.action_uid, error.failure === 'UNKNOWN' ? 'UNKNOWN' : 'PLANNED', error.message, error.code, error.httpStatus ?? null, error.failure === 'UNKNOWN' ? 0 : delay],
        );
      }
    }
  }

  private async findOutWhatHappened(caseUid: string, unknown: Action[], { runId, cityCaseId }: CityCase): Promise<void> {
    try {
      const caseFile = (await this.city.run(runId)).cases.find((entry) => entry.case_id === cityCaseId);
      const known = new Set((await this.db.query('SELECT city_action_id FROM actions WHERE case_uid = $1 AND city_action_id IS NOT NULL', [caseUid]))
        .rows.map((row) => row.city_action_id as string));
      const rawStrangers = await Promise.all((caseFile?.action_ids ?? []).filter((id) => !known.has(id)).map((id) => this.city.action(runId, id)));
      const latestList = (await this.db.query(
        `SELECT result FROM actions WHERE case_uid = $1 AND type = 'LIST_REQUESTS' AND status = 'DONE' ORDER BY planned_at DESC LIMIT 1`,
        [caseUid],
      )).rows[0]?.result as ActionResult | undefined;
      const recordedRequests = latestList?.requests ?? [];
      const strangers: StrangerAction[] = await Promise.all(rawStrangers.map(async (stranger) => {
        if (stranger.type === 'REQUEST_FREEZE') {
          const freeze = stranger.result?.freeze_id ? await this.city.freeze(runId, stranger.result.freeze_id).catch(() => null) : null;
          const freezeRequest = matchFreezeRequestRecord(stranger, recordedRequests);
          return { ...stranger, freeze, freezeRequest };
        }
        return stranger;
      }));

      const types = new Set(unknown.map((action) => action.request.type));
      let hasAmbiguousFreezes = false;

      for (const type of types) {
        const groupUnknown = unknown.filter((action) => action.request.type === type);
        const groupStrangers = strangers.filter((stranger) => stranger.type === type);
        const { matched, unmatchedUnknown, unmatchedStrangers } = correlateGroup(groupUnknown, groupStrangers);

        for (const { action, stranger } of matched) {
          await this.markStarted(action.action_uid, stranger.action_id, stranger.ready_at);
          if (stranger.result !== null) {
            await this.db.query(
              `UPDATE events SET status = 'PENDING', attempts = 0, next_attempt_at = now()
               WHERE run_uid = (SELECT run_uid FROM cases WHERE case_uid = $2)
                 AND status IN ('PENDING', 'FAILED') AND kind = 'ACTION_RESULT' AND payload->>'action_id' = $1`,
              [stranger.action_id, caseUid],
            );
          }
          this.log.info({ runId, type, actionId: stranger.action_id, happened: true }, 'adopted timed-out action unambiguously');
        }

        if (unmatchedStrangers.length === 0) {
          // Zero unrecognized actions of this type exist on the city case: safe to retry (after revalidation) with same Idempotency-Key.
          for (const action of unmatchedUnknown) {
            await this.db.query(`UPDATE actions SET status = 'PLANNED', next_try_at = now() WHERE action_uid = $1 AND status = 'UNKNOWN'`, [action.action_uid]);
            this.log.info({ runId, type, happened: false }, 'timed-out action was not created; returning to PLANNED');
          }
        } else {
          // Still ambiguous: keep UNKNOWN and retry reconciliation shortly rather than guessing or duplicating.
          for (const action of unmatchedUnknown) {
            await this.db.query(`UPDATE actions SET next_try_at = now() + interval '2 seconds' WHERE action_uid = $1 AND status = 'UNKNOWN'`, [action.action_uid]);
          }
          if (type === 'REQUEST_FREEZE' && unmatchedUnknown.length > 0) hasAmbiguousFreezes = true;
          this.log.warn({ runId, type, unknownCount: unmatchedUnknown.length, strangerCount: unmatchedStrangers.length }, 'kept timed-out actions UNKNOWN until unambiguous correlation');
        }
      }

      if (hasAmbiguousFreezes) {
        const key = `list_requests:${unknown.filter((a) => a.request.type === 'REQUEST_FREEZE').map((a) => a.action_uid.slice(0, 8)).sort().join(',')}`;
        await this.db.query(
          `INSERT INTO actions (case_uid, key, type, request) VALUES ($1, $2, 'LIST_REQUESTS', '{"type":"LIST_REQUESTS"}'::jsonb)
           ON CONFLICT (case_uid, key) DO NOTHING`,
          [caseUid, key],
        );
      }
    } catch (error) {
      if (!(error instanceof CityError)) throw error;
      await this.db.query(`UPDATE actions SET next_try_at = now() + interval '2 seconds' WHERE action_uid = ANY($1)`, [unknown.map((action) => action.action_uid)]);
    }
  }

  private async markStarted(actionUid: string, cityActionId: string, readyAt: string): Promise<void> {
    await this.db.query(
      `UPDATE actions SET status = 'STARTED', city_action_id = $2, ready_at = $3, error = NULL, error_code = NULL, http_status = NULL WHERE action_uid = $1`,
      [actionUid, cityActionId, readyAt],
    );
  }
}

/** Only for startup: marks actions interrupted while SENDING as UNKNOWN, scoped to the active simulator source when provided. */
export async function markInterruptedActions(db: Database, source?: SimulatorSource): Promise<void> {
  if (!source) {
    await db.query(`UPDATE actions SET status = 'UNKNOWN', next_try_at = now() WHERE status = 'SENDING'`);
    return;
  }
  await db.query(
    `UPDATE actions a SET status = 'UNKNOWN', next_try_at = now()
     FROM cases c JOIN runs r USING (run_uid)
     WHERE a.case_uid = c.case_uid AND r.city_url = $1 AND r.source_hash = $2 AND r.status IN ('JOINING', 'RUNNING') AND a.status = 'SENDING'`,
    [source.cityUrl, source.sourceHash],
  );
}

/**
 * Pure unambiguous correlation for one action type.
 * 1. Binds any pair that is uniquely identified by authoritative result/freeze fields without contradiction.
 * 2. Only falls back to 1-to-1 pairing when exactly 1 unknown action and 1 stranger remain and nothing contradicts.
 * 3. Leaves remaining pairs unmatched (UNKNOWN) when ambiguous.
 */
export function correlateGroup(
  unknown: Action[], strangers: StrangerAction[],
): { matched: { action: Action; stranger: StrangerAction }[]; unmatchedUnknown: Action[]; unmatchedStrangers: StrangerAction[] } {
  const remainingUnknown = [...unknown];
  const remainingStrangers = [...strangers];
  const matched: { action: Action; stranger: StrangerAction }[] = [];

  // Pass 1: iteratively bind uniquely matching authoritative pairs
  for (let progress = true; progress;) {
    progress = false;
    for (let uIndex = 0; uIndex < remainingUnknown.length; uIndex++) {
      const action = remainingUnknown[uIndex]!;
      const authoritativeCandidates = remainingStrangers.filter((stranger) => matchRelation(action, stranger) === 'AUTHORITATIVE');
      if (authoritativeCandidates.length !== 1) continue;
      const candidate = authoritativeCandidates[0]!;
      const competingUnknown = remainingUnknown.filter((other) => matchRelation(other, candidate) !== 'CONTRADICTS');
      if (competingUnknown.length === 1 || remainingUnknown.filter((other) => matchRelation(other, candidate) === 'AUTHORITATIVE').length === 1) {
        matched.push({ action, stranger: candidate });
        remainingUnknown.splice(uIndex, 1);
        remainingStrangers.splice(remainingStrangers.indexOf(candidate), 1);
        progress = true;
        break;
      }
    }
  }

  // Pass 2: if exactly one unknown action and one stranger remain and nothing contradicts, binding is 1-to-1 unambiguous.
  if (remainingUnknown.length === 1 && remainingStrangers.length === 1) {
    const action = remainingUnknown[0]!;
    const stranger = remainingStrangers[0]!;
    if (matchRelation(action, stranger) !== 'CONTRADICTS') {
      matched.push({ action, stranger });
      remainingUnknown.pop();
      remainingStrangers.pop();
    }
  }

  return { matched, unmatchedUnknown: remainingUnknown, unmatchedStrangers: remainingStrangers };
}

type Relation = 'AUTHORITATIVE' | 'COMPATIBLE' | 'CONTRADICTS';

function matchRelation(action: Action, stranger: StrangerAction): Relation {
  const req = action.request;
  const res = stranger.result;
  if (stranger.type !== req.type) return 'CONTRADICTS';

  switch (req.type) {
    case 'REQUEST_FREEZE': {
      const authoritative = stranger.freeze && typeof stranger.freeze.account_id === 'string' && typeof stranger.freeze.amount === 'number'
        ? stranger.freeze
        : stranger.freezeRequest;
      if (authoritative && typeof authoritative.account_id === 'string' && typeof authoritative.amount === 'number') {
        const sameAccount = authoritative.account_id === req.account_id;
        const sameAmount = authoritative.amount === req.amount;
        const sameBasis = !authoritative.basis || authoritative.basis === req.basis;
        return sameAccount && sameAmount && sameBasis ? 'AUTHORITATIVE' : 'CONTRADICTS';
      }
      return 'COMPATIBLE';
    }
    case 'WATCH_ACCOUNT': {
      if (res?.account_id) return res.account_id === req.account_id ? 'AUTHORITATIVE' : 'CONTRADICTS';
      return 'COMPATIBLE';
    }
    case 'ESCALATE': {
      if (res?.account_id && typeof res.amount === 'number') {
        return res.account_id === req.account_id && res.amount === req.amount ? 'AUTHORITATIVE' : 'CONTRADICTS';
      }
      if (res?.account_id) return res.account_id === req.account_id ? 'AUTHORITATIVE' : 'CONTRADICTS';
      return 'COMPATIBLE';
    }
    case 'CONFIRM_FREEZE':
    case 'RELEASE_FREEZE': {
      if (res?.freeze_id) return res.freeze_id === req.freeze_id ? 'AUTHORITATIVE' : 'CONTRADICTS';
      return 'COMPATIBLE';
    }
    case 'ASK_CALLER':
    case 'LIST_REQUESTS':
      return 'COMPATIBLE';
  }
}

function matchFreezeRequestRecord(
  stranger: Pick<StrangerAction, 'started_at' | 'result'>, records: FreezeRequestRecord[],
): FreezeRequestRecord | null {
  if (!records.length) return null;
  if (stranger.result?.freeze_id) {
    const byFreeze = records.filter((record) => record.freeze_id === stranger.result!.freeze_id);
    if (byFreeze.length === 1) return byFreeze[0]!;
  }
  const expectedStatus = stranger.result === null
    ? 'PENDING'
    : stranger.result.status === 'ACCEPTED' ? 'ACCEPTED'
    : stranger.result.status === 'REJECTED' ? 'REJECTED' : null;
  const candidates = records.filter((record) => {
    if (expectedStatus && record.status !== expectedStatus) return false;
    if (stranger.result?.reason && record.reason && record.reason !== stranger.result.reason) return false;
    if (stranger.started_at && record.sent_at !== stranger.started_at) return false;
    return Boolean(stranger.started_at || (expectedStatus === 'REJECTED' && stranger.result?.reason));
  });
  return candidates.length === 1 ? candidates[0]! : null;
}
