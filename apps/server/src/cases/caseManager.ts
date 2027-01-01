import type { FastifyBaseLogger } from 'fastify';
import { ActionSender } from '../actions/actionSender.ts';
import { sameActionRequest, type Action, type PlannedAction } from '../actions/actionTypes.ts';
import { CityError, type CityClient } from '../city/cityClient.ts';
import { bankOf } from '../city/records.ts';
import type { Database } from '../db/database.ts';
import { taka } from '../decisions/signals.ts';
import type { MessageReceived } from '../events/types.ts';
import type { Llm } from '../llm/llm.ts';
import type { FileReading, MessageReading, Method } from '../reading/readingTypes.ts';
import type { CityClock } from '../runs/cityClock.ts';
import type { SimulatorSource } from '../runs/runIdentity.ts';
import type { Answerer } from '../writing/answerer.ts';
import { bankReport, closingEvidence } from '../writing/bankReport.ts';
import { messageToCaller, messageToNonOwner } from '../writing/callerMessage.ts';
import { holdsMoney, loadCase, type CaseFile } from './caseFile.ts';
import { addStep, attachToCase, describeAttachment, openLinkedCases, saveInvestigation } from './caseStore.ts';
import { summarise, type Investigation, type Investigator } from './investigator.ts';
import { releaseClosing, releaseSteps, theftClosing, theftSteps, TIMING, type Closing, type ConfirmRules } from './nextSteps.ts';

interface Tools {
  db: Database;
  city: CityClient;
  source: SimulatorSource;
  clock: CityClock;
  investigator: Investigator;
  answerer: Answerer;
  llm: Llm;
  log: FastifyBaseLogger;
}

/** City minutes between looks at an open case when nothing has happened. */
const LOOK_AGAIN_MINUTES = 4;

/**
 * Runs every case without a person. Whenever something changes, it looks at the whole case again,
 * reconciles queued plans with the latest evidence and policy, and dispatches only validated actions.
 */
export class CaseManager {
  private readonly tools: Tools;
  private readonly sender: ActionSender;
  private readonly running = new Map<string, { again: boolean; done: Promise<void> }>();
  private readonly lastLook = new Map<string, number>();
  private stopped = false;

  constructor(tools: Tools) {
    this.tools = tools;
    this.sender = new ActionSender(tools.db, tools.city, tools.log);
  }

  /** Decides what a new message needs: a case, or only an answer. */
  async receive(runUid: string, message: MessageReceived, reading: MessageReading, files: Map<string, FileReading>, method: Method = 'LLM'): Promise<void> {
    const { db, clock, investigator } = this.tools;
    const now = await clock.now(runUid);
    const isRelease = reading.intent === 'ASK_FOR_RELEASE';
    const hasTransfer = message.transfer_ref !== null || reading.transferIds.length > 0;
    // A non-question message (or keyword fallback) that names a payment may be a theft report in other words.
    const isLoss = reading.intent === 'REPORT_LOSS'
      || (!isRelease && hasTransfer && (reading.intent !== 'QUESTION' || method === 'BASIC'));
    if (!isRelease && !isLoss) return this.reply(runUid, message, reading, now);

    const report = { ownAccounts: message.customer.accounts, customerName: message.customer.name, transferRef: message.transfer_ref, text: message.text, reading, files };
    const found = isLoss ? await investigator.locate(message.run_id, report, now) : null;
    const isForSomeoneElse = reading.concerns === 'SOMEONE_ELSE';
    const ownerName = found?.source?.owner ?? (isForSomeoneElse ? reading.otherPerson : message.customer.name);
    const callerOwns = Boolean(found?.source && message.customer.accounts.includes(found.source.id));
    const { caseUid, reason, parentCaseUid } = await attachToCase(db, {
      runUid, messageId: message.id, kind: isLoss ? 'THEFT' : 'RELEASE', ownerName,
      customerId: !isForSomeoneElse || callerOwns ? message.customer.id : null,
      sourceAccount: found?.source?.id ?? null,
      isForSomeoneElse,
      claimedAmount: found?.amount ?? reading.amount, theftRefs: found?.thefts.map((theft) => theft.ref) ?? [],
    });
    await addStep(db, caseUid, now, 'MESSAGE', describeAttachment(message.id, reason), { messageId: message.id, reading, parentCaseUid });
    this.look(caseUid);
  }

  /** Looks at a case soon. Several calls while it is busy lead to one more look. */
  look(caseUid: string): void {
    if (this.stopped) return;
    const current = this.running.get(caseUid);
    if (current) {
      current.again = true;
      return;
    }
    const entry = { again: false, done: Promise.resolve() };
    this.running.set(caseUid, entry);
    entry.done = (async () => {
      do {
        entry.again = false;
        this.lastLook.set(caseUid, Date.now());
        await this.advance(caseUid);
      } while (entry.again && !this.stopped);
    })().catch((error) => {
      // The next tick tries again.
      this.lastLook.delete(caseUid);
      this.tools.log.warn({ caseUid, error: error instanceof Error ? error.message : String(error) }, 'could not finish looking at a case');
    }).finally(() => { this.running.delete(caseUid); });
  }

  /** Called every few seconds: picks up retries, deadlines and quiet cases ONLY for the configured simulator source. */
  async tick(): Promise<void> {
    const { cityUrl, sourceHash } = this.tools.source;
    const open = (await this.tools.db.query(
      `SELECT c.case_uid, coalesce(r.seconds_per_minute, 9) AS seconds_per_minute, r.run_uid, r.ends_at,
         EXISTS (SELECT 1 FROM actions a WHERE a.case_uid = c.case_uid AND a.status IN ('PLANNED', 'UNKNOWN') AND a.next_try_at <= now()) AS has_due
       FROM cases c JOIN runs r USING (run_uid)
       WHERE r.city_url = $1 AND r.source_hash = $2 AND r.status = 'RUNNING'
         AND (c.closed_at IS NULL OR EXISTS (
           SELECT 1 FROM freezes f WHERE f.case_uid = c.case_uid AND (f.status = 'UNDER_REVIEW' OR (f.kind = 'TEMPORARY' AND f.status IN ('STARTING', 'ACTIVE')))
         ))
       ORDER BY c.claimed_amount DESC NULLS LAST, c.opened_at ASC`,
      [cityUrl, sourceHash],
    )).rows;
    for (const row of open) {
      const quietMinutes = (Date.now() - (this.lastLook.get(row.case_uid) ?? 0)) / 1000 / row.seconds_per_minute;
      const minutesLeft = (Number(row.ends_at) - Date.parse(await this.tools.clock.now(row.run_uid))) / 60_000;
      const isLastCall = minutesLeft <= TIMING.closeBeforeEnd && quietMinutes >= 0.5;
      if (row.has_due || isLastCall || quietMinutes >= LOOK_AGAIN_MINUTES) this.look(row.case_uid);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...this.running.values()].map((entry) => entry.done));
  }

  private async advance(caseUid: string): Promise<void> {
    const { db, clock, investigator } = this.tools;
    let file = await loadCase(db, caseUid);
    if (file.runStatus !== 'RUNNING') return;
    const now = await clock.now(file.runUid);
    const cityCaseId = file.cityCaseId ?? await this.openInCity(file);
    file.cityCaseId = cityCaseId;
    await this.sendMessagesToCity(file);
    // Reconcile UNKNOWN actions BEFORE reassessing so we know true external state before planning replacements.
    await this.sender.reconcileUnknown(caseUid, { runId: file.runId, cityCaseId });
    await this.refreshFreezes(file);
    file = await loadCase(db, caseUid);

    const stateBeforeAssess = await this.stateVersion(file.runUid, caseUid);
    const result = await investigator.assess(file, now);
    await this.record(file, result, now);
    const { confirmRules, renewRules } = await this.freezeRules(file, now);
    let steps = result.kind === 'THEFT' ? theftSteps(file, result, confirmRules, now, renewRules) : releaseSteps(file, result);
    // A closed case accepts actions again only to confirm freezes whose rule changed or temporary freezes awaiting confirmation.
    if (file.isClosed) {
      const blocked = steps.filter(({ request }) => request.type !== 'CONFIRM_FREEZE' && request.type !== 'LIST_REQUESTS');
      if (blocked.length && file.actions.every((action) => action.error_code !== 'CASE_CLOSED')) {
        await addStep(db, caseUid, now, 'INVESTIGATION', `Closed city case cannot start new ${blocked.map((s) => s.request.type).join(', ')} actions; only freeze confirmations apply`);
      }
      steps = steps.filter(({ request }) => request.type === 'CONFIRM_FREEZE' || request.type === 'LIST_REQUESTS');
    }

    const { created } = await this.reconcilePlanned(file, result, steps, now);
    // Re-check right before sending each PLANNED action that no rule change or new evidence arrived during processing.
    await this.sender.sendPlanned(caseUid, { runId: file.runId, cityCaseId }, now, async () => {
      const current = await this.stateVersion(file.runUid, caseUid);
      if (current !== stateBeforeAssess) {
        this.look(caseUid);
        return false;
      }
      return true;
    });

    file = await loadCase(db, caseUid);
    if (file.isClosed || created > 0) return;

    const closing = result.kind === 'THEFT' ? theftClosing(file, result, now) : releaseClosing(file, result, now);
    if (closing) await this.close(file, result, closing, now);
  }

  /** Fingerprint of evidence and run rule changes so stale plans pause for re-evaluation instead of sending. */
  private async stateVersion(runUid: string, caseUid: string): Promise<string> {
    const row = (await this.tools.db.query(
      `SELECT
         (SELECT count(*)::int FROM run_rule_changes WHERE run_uid = $1) AS rules,
         (SELECT count(*)::int FROM evidence WHERE case_uid = $2) AS evidence,
         (SELECT count(*)::int FROM case_messages WHERE case_uid = $2) AS messages`,
      [runUid, caseUid],
    )).rows[0];
    return `${row.rules}:${row.evidence}:${row.messages}`;
  }

  /**
   * Reconciles unsent PLANNED actions against the newest desired steps:
   * - Keeps a PLANNED action unchanged (same action_uid / Idempotency-Key) when the exact request is still justified.
   * - Marks stale PLANNED actions SUPERSEDED with an explicit reason when decision, policy, amount, or approval changed.
   * - Inserts newly justified steps that aren't already covered by a kept PLANNED row.
   */
  private async reconcilePlanned(
    file: CaseFile, result: Investigation, desired: PlannedAction[], now: string,
  ): Promise<{ created: number; superseded: number }> {
    const planned = file.actions.filter((action) => action.status === 'PLANNED');
    const keptRequestIndices = new Set<number>();
    let superseded = 0;

    for (const action of planned) {
      // Diagnostic LIST_REQUESTS actions are kept as-is until dispatched.
      if (action.request.type === 'LIST_REQUESTS') continue;
      const matchIndex = desired.findIndex((step, index) => !keptRequestIndices.has(index) && sameActionRequest(action.request, step.request));
      if (matchIndex !== -1) {
        keptRequestIndices.add(matchIndex);
        continue;
      }
      const reason = explainSupersede(action, result, desired);
      const changed = await this.tools.db.query(
        `UPDATE actions SET status = 'SUPERSEDED', superseded_reason = $2 WHERE action_uid = $1 AND status = 'PLANNED'`,
        [action.action_uid, reason],
      );
      if (changed.rowCount) {
        superseded++;
        await addStep(this.tools.db, file.caseUid, now, 'SUPERSEDED', `Superseded ${action.key}: ${reason}`, { key: action.key, actionUid: action.action_uid, reason });
      }
    }

    const usedKeys = new Set(file.actions.map((action) => action.key));
    let created = 0;
    for (let index = 0; index < desired.length; index++) {
      if (keptRequestIndices.has(index)) continue;
      const step = desired[index]!;
      let key = step.key;
      for (let suffix = 2; usedKeys.has(key); suffix++) key = `${step.key}:r${suffix}`;
      usedKeys.add(key);
      const added = await this.tools.db.query(
        'INSERT INTO actions (case_uid, key, type, request) VALUES ($1, $2, $3, $4) ON CONFLICT (case_uid, key) DO NOTHING',
        [file.caseUid, key, step.request.type, step.request],
      );
      if (added.rowCount) {
        created++;
        await addStep(this.tools.db, file.caseUid, now, 'ACTION', `${describe(step.request)}. Why: ${step.why}`, { key, request: step.request });
      }
    }
    return { created, superseded };
  }

  private async openInCity(file: CaseFile): Promise<string> {
    const { db, city } = this.tools;
    const messageId = file.messages[0]!.message.id;
    let cityCaseId: string;
    try {
      cityCaseId = await city.openCase(file.runId, [messageId]);
    } catch (error) {
      // An earlier try worked, although we never got its answer.
      if (!(error instanceof CityError && error.code === 'MESSAGE_IN_CASE' && error.caseId)) throw error;
      cityCaseId = error.caseId;
    }
    await db.query('UPDATE cases SET city_case_id = $2 WHERE case_uid = $1', [file.caseUid, cityCaseId]);
    await this.markSent(file, messageId);
    file.messages[0]!.sentToCity = true;
    return cityCaseId;
  }

  private async sendMessagesToCity(file: CaseFile): Promise<void> {
    for (const { message, reading, sentToCity } of file.messages) {
      if (!sentToCity && !file.isClosed) {
        try {
          await this.tools.city.addMessage(file.runId, file.cityCaseId!, message.id);
        } catch (error) {
          if (!(error instanceof CityError && (error.code === 'MESSAGE_IN_CASE' || error.code === 'CASE_CLOSED'))) throw error;
        }
        await this.markSent(file, message.id);
      }
      // When an owner is also in this case, anyone who wrote for them still gets a safe non-owner reply once.
      if (file.messages.length > 1 && reading.concerns === 'SOMEONE_ELSE') {
        // A reply that can't be sent must not hold up the work on the stolen money.
        await this.sendReply(file.runUid, message, messageToNonOwner(reading.language), []).catch((error) => {
          if (!(error instanceof CityError)) throw error;
          this.tools.log.warn({ runId: file.runId, messageId: message.id, code: error.code }, 'could not reply to a non-owner yet');
        });
      }
    }
  }

  private async markSent(file: CaseFile, messageId: string): Promise<void> {
    await this.tools.db.query('UPDATE case_messages SET sent_to_city = true WHERE run_uid = $1 AND message_id = $2', [file.runUid, messageId]);
  }

  private async refreshFreezes(file: CaseFile): Promise<void> {
    const toRefresh = [...file.freezes, ...(file.parentFreezes ?? [])].filter(holdsMoney);
    await Promise.all(toRefresh.map(async (freeze) => {
      const now = await this.tools.city.freeze(file.runId, freeze.freeze_id);
      if (now.status !== freeze.status || now.kind !== freeze.kind) {
        await this.tools.db.query('UPDATE freezes SET status = $3, kind = $4, expires_at = CASE WHEN $4 = \'PERMANENT\' THEN NULL ELSE expires_at END WHERE run_uid = $1 AND freeze_id = $2', [file.runUid, freeze.freeze_id, now.status, now.kind]);
      }
    }));
  }

  /** What each unsettled freeze needs to confirm or renew under the rules currently in force. */
  private async freezeRules(file: CaseFile, now: string): Promise<{ confirmRules: ConfirmRules; renewRules: ConfirmRules }> {
    const unsettled = file.freezes.filter((freeze) => holdsMoney(freeze) && (freeze.kind === 'TEMPORARY' || freeze.status === 'UNDER_REVIEW'));
    const confirmEntries: [string, Awaited<ReturnType<Investigator['rules']>>][] = [];
    const renewEntries: [string, Awaited<ReturnType<Investigator['rules']>>][] = [];
    await Promise.all(unsettled.map(async (freeze) => {
      const query = { bank: bankOf(freeze.account_id), amount: freeze.amount, at: now };
      const [forConfirming, forFreezing] = await Promise.all([
        freeze.kind === 'TEMPORARY' ? this.tools.investigator.rules(file.runUid, { ...query, action: 'CONFIRM' }) : Promise.resolve([]),
        this.tools.investigator.rules(file.runUid, { ...query, action: 'FREEZE' }),
      ]);
      confirmEntries.push([freeze.freeze_id, forConfirming.length ? forConfirming : forFreezing.filter((rule) => rule.freezeKind === 'PERMANENT')]);
      if (freeze.kind === 'TEMPORARY') renewEntries.push([freeze.freeze_id, forFreezing.filter((rule) => rule.freezeKind === 'TEMPORARY')]);
    }));
    return { confirmRules: new Map(confirmEntries), renewRules: new Map(renewEntries) };
  }

  /** Saves every look, but adds a step to the case's story only when our view changed. */
  private async record(file: CaseFile, result: Investigation, now: string): Promise<void> {
    const { db } = this.tools;
    const summary = summarise(result);
    const last = (await db.query(`SELECT summary FROM case_steps WHERE case_uid = $1 AND kind = 'INVESTIGATION' ORDER BY id DESC LIMIT 1`, [file.caseUid])).rows[0];
    const reached = new Map(result.kind === 'THEFT' ? result.accounts.map((account) =>
      [account.accountId, result.trace.flows.filter((flow) => flow.to === account.accountId).reduce((sum, flow) => sum + flow.stolen, 0)] as const) : []);
    await saveInvestigation(db, file.caseUid, now, result, reached, result.kind === 'THEFT' ? result.thefts.map((theft) => theft.ref) : []);
    if (last?.summary !== summary) {
      await addStep(db, file.caseUid, now, 'INVESTIGATION', summary);
      // Wake any open case whose stolen money reached one of the same accounts so linked evidence acts at once.
      if (result.kind === 'THEFT' && reached.size && result.thefts.some((theft) => theft.estimate >= 0.5)) {
        for (const other of await openLinkedCases(db, file.runUid, file.caseUid, [...reached.keys()])) this.look(other);
      }
    }
  }

  private async close(file: CaseFile, result: Investigation, closing: Closing, now: string): Promise<void> {
    const { db, city, llm } = this.tools;
    const message = await messageToCaller(llm, file, result, closing);
    const report = bankReport(file, result, closing);
    await db.query('UPDATE cases SET outcome = $2, message_to_caller = $3, report_to_bank = $4 WHERE case_uid = $1', [file.caseUid, closing.outcome, message, report]);
    try {
      await city.closeCase(file.runId, file.cityCaseId!, { outcome: closing.outcome, message_to_caller: message, report_to_bank: report, evidence: closingEvidence(file, result) });
    } catch (error) {
      if (!(error instanceof CityError && error.code === 'CASE_CLOSED')) throw error;
    }
    const closed = await db.query('UPDATE cases SET closed_at = $2 WHERE case_uid = $1 AND closed_at IS NULL', [file.caseUid, now]);
    if (closed.rowCount) await addStep(db, file.caseUid, now, 'CLOSED', `Closed as ${closing.outcome}. Told the caller: ${message}`);
  }

  private async reply(runUid: string, message: MessageReceived, reading: MessageReading, now: string): Promise<void> {
    const known = (await this.tools.db.query('SELECT sent_at FROM replies WHERE run_uid = $1 AND message_id = $2', [runUid, message.id])).rows[0];
    if (known?.sent_at) return;
    const { text, documents } = await this.tools.answerer.answer(runUid, message, reading, now);
    await this.sendReply(runUid, message, text, documents);
  }

  /** The text is saved first. If sending fails, the event is handled again and sends a fresh answer. */
  private async sendReply(runUid: string, message: MessageReceived, text: string, documents: string[]): Promise<void> {
    const { db, city } = this.tools;
    await db.query(
      `INSERT INTO replies (run_uid, message_id, text, documents) VALUES ($1, $2, $3, $4)
       ON CONFLICT (run_uid, message_id) DO UPDATE SET text = excluded.text, documents = excluded.documents WHERE replies.sent_at IS NULL`,
      [runUid, message.id, text, documents]);
    const claimed = (await db.query('SELECT sent_at FROM replies WHERE run_uid = $1 AND message_id = $2', [runUid, message.id])).rows[0];
    if (claimed.sent_at) return;
    await city.reply(message.run_id, message.id, text);
    await db.query('UPDATE replies SET sent_at = now() WHERE run_uid = $1 AND message_id = $2', [runUid, message.id]);
  }
}

function explainSupersede(action: Action, result: Investigation, desired: PlannedAction[]): string {
  const req = action.request;
  if (req.type === 'REQUEST_FREEZE' && result.kind === 'THEFT') {
    const account = result.accounts.find((entry) => entry.accountId === req.account_id);
    if (!account) return `${req.account_id} no longer holds traced stolen funds`;
    if (account.decision !== 'FREEZE') {
      return `Latest decision for ${req.account_id} changed to ${account.decision} (estimate ${account.estimate.toFixed(2)}, amount ${taka(account.amount)})`;
    }
    const replacement = desired.find((step) => step.request.type === 'REQUEST_FREEZE' && step.request.account_id === req.account_id);
    if (replacement?.request.type === 'REQUEST_FREEZE') {
      const diffs = [
        replacement.request.amount !== req.amount && `amount ${taka(req.amount)} -> ${taka(replacement.request.amount)}`,
        replacement.request.basis !== req.basis && `policy ${req.basis} -> ${replacement.request.basis}`,
        replacement.request.channel !== req.channel && `channel ${req.channel ?? 'STANDARD'} -> ${replacement.request.channel ?? 'STANDARD'}`,
      ].filter(Boolean);
      if (diffs.length) return `Replaced before dispatch because ${diffs.join(', ')}`;
    }
    return `Updated freeze parameters for ${req.account_id}`;
  }
  if (req.type === 'RELEASE_FREEZE' && result.kind === 'RELEASE') {
    const freeze = result.freezes.find((entry) => entry.freezeId === req.freeze_id);
    if (!freeze || freeze.decision !== 'RELEASE') return `Latest review for ${req.freeze_id} changed to KEEP`;
  }
  return `No longer matches the latest investigation or policy`;
}

function describe(request: PlannedAction['request']): string {
  switch (request.type) {
    case 'ASK_CALLER': return `Ask the caller for ${request.info}`;
    case 'WATCH_ACCOUNT': return `Watch ${request.account_id} for ${request.minutes} minutes`;
    case 'REQUEST_FREEZE': return `Ask for a freeze of ${taka(request.amount)} in ${request.account_id} under ${request.basis}`;
    case 'CONFIRM_FREEZE': return `Confirm freeze ${request.freeze_id} under ${request.basis}`;
    case 'RELEASE_FREEZE': return `Lift freeze ${request.freeze_id}`;
    case 'ESCALATE': return `Ask for approval to freeze ${taka(request.amount)} in ${request.account_id}`;
    case 'LIST_REQUESTS': return 'Check freeze requests received by banks in this case';
  }
}
