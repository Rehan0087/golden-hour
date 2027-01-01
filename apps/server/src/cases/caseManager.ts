import type { FastifyBaseLogger } from 'fastify';
import { ActionSender } from '../actions/actionSender.ts';
import type { PlannedAction } from '../actions/actionTypes.ts';
import { CityError, type CityClient } from '../city/cityClient.ts';
import { bankOf } from '../city/records.ts';
import type { Database } from '../db/database.ts';
import { taka } from '../decisions/signals.ts';
import type { MessageReceived } from '../events/types.ts';
import type { Llm } from '../llm/llm.ts';
import type { FileReading, MessageReading } from '../reading/readingTypes.ts';
import type { CityClock } from '../runs/cityClock.ts';
import type { Answerer } from '../writing/answerer.ts';
import { bankReport, closingEvidence } from '../writing/bankReport.ts';
import { messageToCaller, messageToNonOwner } from '../writing/callerMessage.ts';
import { holdsMoney, loadCase, type CaseFile } from './caseFile.ts';
import { addStep, attachToCase, describeAttachment, saveInvestigation } from './caseStore.ts';
import { summarise, type Investigation, type Investigator } from './investigator.ts';
import { releaseClosing, releaseSteps, theftClosing, theftSteps, TIMING, type Closing, type ConfirmRules } from './nextSteps.ts';

interface Tools {
  db: Database;
  city: CityClient;
  clock: CityClock;
  investigator: Investigator;
  answerer: Answerer;
  llm: Llm;
  log: FastifyBaseLogger;
}

/** City minutes between looks at an open case when nothing has happened. */
const LOOK_AGAIN_MINUTES = 4;

/**
 * Runs every case without a person. Whenever something changes, it looks at the whole case again and does
 * what is missing. Nothing depends on memory, so a restart in the middle changes nothing.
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
  async receive(runUid: string, message: MessageReceived, reading: MessageReading, files: Map<string, FileReading>): Promise<void> {
    const { db, clock, investigator } = this.tools;
    const now = await clock.now(runUid);
    const isRelease = reading.intent === 'ASK_FOR_RELEASE';
    // A question that names a payment may be a theft report in other words.
    const isLoss = reading.intent === 'REPORT_LOSS' || (!isRelease && (message.transfer_ref !== null || reading.transferIds.length > 0));
    if (!isRelease && !isLoss) return this.reply(runUid, message, reading, now);

    const report = { ownAccounts: message.customer.accounts, customerName: message.customer.name, transferRef: message.transfer_ref, text: message.text, reading, files };
    const found = isLoss ? await investigator.locate(message.run_id, report, now) : null;
    const ownerName = found?.source?.owner ?? (reading.concerns === 'SOMEONE_ELSE' ? reading.otherPerson : message.customer.name);
    const { caseUid, reason } = await attachToCase(db, {
      runUid, messageId: message.id, kind: isLoss ? 'THEFT' : 'RELEASE', ownerName,
      claimedAmount: found?.amount ?? reading.amount, theftRefs: found?.thefts.map((theft) => theft.ref) ?? [],
    });
    await addStep(db, caseUid, now, 'MESSAGE', describeAttachment(message.id, reason), { messageId: message.id, reading });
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

  /** Called every few seconds: picks up retries, deadlines and cases that have been quiet for a while. */
  async tick(): Promise<void> {
    const open = (await this.tools.db.query(
      `SELECT c.case_uid, coalesce(r.seconds_per_minute, 9) AS seconds_per_minute, r.run_uid, r.ends_at,
         EXISTS (SELECT 1 FROM actions a WHERE a.case_uid = c.case_uid AND a.status IN ('PLANNED', 'UNKNOWN') AND a.next_try_at <= now()) AS has_due
       FROM cases c JOIN runs r USING (run_uid)
       WHERE r.status = 'RUNNING' AND (c.closed_at IS NULL OR EXISTS (SELECT 1 FROM freezes f WHERE f.case_uid = c.case_uid AND f.status = 'UNDER_REVIEW'))`)).rows;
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
    if (!file.cityCaseId) file.cityCaseId = await this.openInCity(file);
    await this.sendMessagesToCity(file);
    await this.refreshFreezes(file);
    file = await loadCase(db, caseUid);

    const result = await investigator.assess(file, now);
    await this.record(file, result, now);
    const confirmRules = await this.confirmRules(file, now);
    let steps = result.kind === 'THEFT' ? theftSteps(file, result, confirmRules, now) : releaseSteps(file, result);
    // A closed case accepts actions again only to confirm freezes whose rule changed.
    if (file.isClosed) steps = steps.filter(({ request }) => request.type === 'CONFIRM_FREEZE');
    await this.plan(caseUid, steps, now);
    await this.sender.sendDue(caseUid, { runId: file.runId, cityCaseId: file.cityCaseId! });
    if (file.isClosed || steps.length) return;

    const closing = result.kind === 'THEFT' ? theftClosing(file, result, now) : releaseClosing(file, result, now);
    if (closing) await this.close(file, result, closing, now);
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
      if (sentToCity || file.isClosed) continue;
      try {
        await this.tools.city.addMessage(file.runId, file.cityCaseId!, message.id);
      } catch (error) {
        if (!(error instanceof CityError && error.code === 'MESSAGE_IN_CASE')) throw error;
      }
      await this.markSent(file, message.id);
      // The closing message goes to the owner, so whoever else wrote gets their own answer.
      if (reading.concerns === 'SOMEONE_ELSE') await this.sendReply(file.runUid, message, messageToNonOwner(reading.language), []);
    }
  }

  private async markSent(file: CaseFile, messageId: string): Promise<void> {
    await this.tools.db.query('UPDATE case_messages SET sent_to_city = true WHERE run_uid = $1 AND message_id = $2', [file.runUid, messageId]);
  }

  private async refreshFreezes(file: CaseFile): Promise<void> {
    await Promise.all(file.freezes.filter(holdsMoney).map(async (freeze) => {
      const now = await this.tools.city.freeze(file.runId, freeze.freeze_id);
      if (now.status !== freeze.status || now.kind !== freeze.kind) {
        await this.tools.db.query('UPDATE freezes SET status = $3, kind = $4, expires_at = CASE WHEN $4 = \'PERMANENT\' THEN NULL ELSE expires_at END WHERE run_uid = $1 AND freeze_id = $2', [file.runUid, freeze.freeze_id, now.status, now.kind]);
      }
    }));
  }

  /** What each of our unsettled freezes needs. Without a rule for confirming, the rule for freezing applies. */
  private async confirmRules(file: CaseFile, now: string): Promise<ConfirmRules> {
    const unsettled = file.freezes.filter((freeze) => holdsMoney(freeze) && (freeze.kind === 'TEMPORARY' || freeze.status === 'UNDER_REVIEW'));
    return new Map(await Promise.all(unsettled.map(async (freeze) => {
      const query = { bank: bankOf(freeze.account_id), amount: freeze.amount, at: now };
      const forConfirming = freeze.kind === 'TEMPORARY' ? await this.tools.investigator.rules(file.runUid, { ...query, action: 'CONFIRM' }) : [];
      const rules = forConfirming.length ? forConfirming : (await this.tools.investigator.rules(file.runUid, { ...query, action: 'FREEZE' })).filter((rule) => rule.freezeKind === 'PERMANENT');
      return [freeze.freeze_id, rules] as const;
    })));
  }

  /** Saves every look, but adds a step to the case's story only when our view changed. */
  private async record(file: CaseFile, result: Investigation, now: string): Promise<void> {
    const { db } = this.tools;
    const summary = summarise(result);
    const last = (await db.query(`SELECT summary FROM case_steps WHERE case_uid = $1 AND kind = 'INVESTIGATION' ORDER BY id DESC LIMIT 1`, [file.caseUid])).rows[0];
    const reached = new Map(result.kind === 'THEFT' ? result.accounts.map((account) =>
      [account.accountId, result.trace.flows.filter((flow) => flow.to === account.accountId).reduce((sum, flow) => sum + flow.stolen, 0)] as const) : []);
    await saveInvestigation(db, file.caseUid, now, result, reached, result.kind === 'THEFT' ? result.thefts.map((theft) => theft.ref) : []);
    if (last?.summary !== summary) await addStep(db, file.caseUid, now, 'INVESTIGATION', summary);
  }

  private async plan(caseUid: string, steps: PlannedAction[], now: string): Promise<void> {
    for (const { key, request, why } of steps) {
      const added = await this.tools.db.query(
        'INSERT INTO actions (case_uid, key, type, request) VALUES ($1, $2, $3, $4) ON CONFLICT (case_uid, key) DO NOTHING', [caseUid, key, request.type, request]);
      if (added.rowCount) await addStep(this.tools.db, caseUid, now, 'ACTION', `${describe(request)}. Why: ${why}`, { key, request });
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
    await db.query('UPDATE cases SET closed_at = $2 WHERE case_uid = $1', [file.caseUid, now]);
    await addStep(db, file.caseUid, now, 'CLOSED', `Closed as ${closing.outcome}. Told the caller: ${message}`);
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

function describe(request: PlannedAction['request']): string {
  switch (request.type) {
    case 'ASK_CALLER': return `Ask the caller for ${request.info}`;
    case 'WATCH_ACCOUNT': return `Watch ${request.account_id} for ${request.minutes} minutes`;
    case 'REQUEST_FREEZE': return `Ask for a freeze of ${taka(request.amount)} in ${request.account_id} under ${request.basis}`;
    case 'CONFIRM_FREEZE': return `Confirm freeze ${request.freeze_id} under ${request.basis}`;
    case 'RELEASE_FREEZE': return `Lift freeze ${request.freeze_id}`;
    case 'ESCALATE': return `Ask for approval to freeze ${taka(request.amount)} in ${request.account_id}`;
  }
}
