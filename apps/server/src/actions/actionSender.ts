import type { FastifyBaseLogger } from 'fastify';
import { CityError, type CityClient } from '../city/cityClient.ts';
import type { Database } from '../db/database.ts';
import type { Action } from './actionTypes.ts';

interface CityCase {
  runId: string;
  cityCaseId: string;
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

  /** Sends what is due in one case. The caller makes sure that only one call per case runs at a time. */
  async sendDue(caseUid: string, cityCase: CityCase): Promise<void> {
    const due = async (status: Action['status']) => (await this.db.query(
      'SELECT * FROM actions WHERE case_uid = $1 AND status = $2 AND next_try_at <= now() ORDER BY planned_at', [caseUid, status])).rows as Action[];
    const unknown = await due('UNKNOWN');
    if (unknown.length) await this.findOutWhatHappened(unknown, cityCase);
    await Promise.all((await due('PLANNED')).map((action) => this.send(action, cityCase)));
  }

  private async send(action: Action, { runId, cityCaseId }: CityCase): Promise<void> {
    await this.db.query(`UPDATE actions SET status = 'SENDING', tries = tries + 1 WHERE action_uid = $1`, [action.action_uid]);
    try {
      const started = await this.city.startAction(runId, cityCaseId, action.request, action.action_uid);
      await this.markStarted(action.action_uid, started.action_id, started.ready_at);
    } catch (error) {
      if (!(error instanceof CityError)) throw error;
      this.log.warn({ runId, type: action.request.type, error: error.message }, 'action not started');
      if (error.failure === 'REFUSED') {
        await this.db.query(`UPDATE actions SET status = 'FAILED', error = $2 WHERE action_uid = $1`, [action.action_uid, error.message]);
      } else {
        // NOT_DONE: safe to send again. UNKNOWN: look first.
        const delay = Math.min(2 ** action.tries, 20);
        await this.db.query(
          `UPDATE actions SET status = $2, error = $3, next_try_at = now() + make_interval(secs => $4) WHERE action_uid = $1`,
          [action.action_uid, error.failure === 'UNKNOWN' ? 'UNKNOWN' : 'PLANNED', error.message, error.failure === 'UNKNOWN' ? 0 : delay]);
      }
    }
  }

  /**
   * After a timeout, the city's own file of the case shows whether the action exists.
   * If it does, we adopt it. If not, it never happened, so it is sent again.
   */
  private async findOutWhatHappened(unknown: Action[], { runId, cityCaseId }: CityCase): Promise<void> {
    try {
      const caseFile = (await this.city.run(runId)).cases.find((entry) => entry.case_id === cityCaseId);
      const known = new Set((await this.db.query('SELECT city_action_id FROM actions WHERE case_uid = $1 AND city_action_id IS NOT NULL', [unknown[0]!.case_uid]))
        .rows.map((row) => row.city_action_id));
      const strangers = await Promise.all((caseFile?.action_ids ?? []).filter((id) => !known.has(id)).map((id) => this.city.action(runId, id)));
      for (const action of unknown) {
        const index = strangers.findIndex((stranger) => stranger.type === action.request.type);
        const [match] = index === -1 ? [] : strangers.splice(index, 1);
        if (match) await this.markStarted(action.action_uid, match.action_id, match.ready_at);
        else await this.db.query(`UPDATE actions SET status = 'PLANNED', next_try_at = now() WHERE action_uid = $1`, [action.action_uid]);
        this.log.info({ runId, type: action.request.type, happened: Boolean(match) }, 'checked an action that timed out');
      }
    } catch (error) {
      if (!(error instanceof CityError)) throw error;
      await this.db.query(`UPDATE actions SET next_try_at = now() + interval '2 seconds' WHERE action_uid = ANY($1)`, [unknown.map((action) => action.action_uid)]);
    }
  }

  private async markStarted(actionUid: string, cityActionId: string, readyAt: string): Promise<void> {
    await this.db.query(
      `UPDATE actions SET status = 'STARTED', city_action_id = $2, ready_at = $3, error = NULL WHERE action_uid = $1`, [actionUid, cityActionId, readyAt]);
  }
}

/** Only for startup: an action that was being sent when the process died may or may not have arrived. */
export async function markInterruptedActions(db: Database): Promise<void> {
  await db.query(`UPDATE actions SET status = 'UNKNOWN', next_try_at = now() WHERE status = 'SENDING'`);
}
