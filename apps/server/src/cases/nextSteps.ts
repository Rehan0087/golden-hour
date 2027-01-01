import { isFinished, isTerminallyRefused, sameActionRequest, type Action, type ActionRequest, type Info, type PlannedAction } from '../actions/actionTypes.ts';
import { WATCH_FROM } from '../decisions/config.ts';
import { taka } from '../decisions/signals.ts';
import type { RuleOption } from '../documents/ruleSelection.ts';
import type { EvidenceKind } from '../documents/ruleTypes.ts';
import { minutesBetween } from '../decisions/accountHistory.ts';
import { holdsMoney, type CaseFile, type OurFreeze } from './caseFile.ts';
import { matchingPoliceReports, statementsAbout, type AssessedAccount, type ReleaseInvestigation, type TheftInvestigation } from './investigator.ts';

/** In city minutes. */
export const TIMING = {
  watchFor: 30,
  /**
   * When to renew a temporary freeze, counted from when it began. A document can be wrong about the length:
   * NB-C14 says 30 minutes, and we saw 20. A renewal itself takes about 6 minutes. So we renew after a third
   * of the stated length, which is safe even if the real length is only a little more than half of it.
   */
  renewAfterShare: 1 / 3,
  /** A confirmation takes 3 minutes, and a freeze that isn't permanent when the run ends doesn't count. */
  closeBeforeEnd: 2,
  /** How long to wait for an answer that the caller promised for later. */
  waitForLateAnswer: 25,
} as const;

/** Confirming rules for our freezes that are temporary or under review, by freeze id. */
export type ConfirmRules = Map<string, RuleOption[]>;

const isInFlight = (action: Action) => action.status === 'SENDING' || action.status === 'UNKNOWN' || action.status === 'STARTED';

/**
 * Plain code decides the next steps from everything known now.
 * PLANNED actions are treated as tentative (reconciled before dispatch), while SENDING/UNKNOWN/STARTED
 * and terminal refusals (DONE REJECTED / HTTP FAILED) are respected so duplicates and refused repeats never happen.
 */
export function theftSteps(
  file: CaseFile, result: TheftInvestigation, confirmRules: ConfirmRules, now: string, renewRules: ConfirmRules = new Map(),
): PlannedAction[] {
  if (file.actions.some((action) => action.error_code === 'CASE_CLOSED')) return [];
  const steps: PlannedAction[] = [];
  const ask = (info: Info, why: string) => steps.push(askCaller(file, info, why));

  if (!result.thefts.length) {
    ask('TRANSACTION_ID', 'The records show no payment that fits the report');
    if (result.claimedAmount === null) ask('AMOUNT_AND_TIME', 'With the amount and time, we can look for the payment ourselves');
    return filterDesired(file, steps);
  }
  ask('HOW_IT_HAPPENED', 'Their story can support or contradict the report, and some banks need it as a statement');
  if (needsPoliceReport(file, result, confirmRules)) ask('POLICE_REPORT', "The bank's rule needs it for this amount");

  for (const account of result.accounts) {
    if (account.decision === 'FREEZE') steps.push(...freezeRequests(file, account));
    if (account.decision === 'GATHER' && account.missing.includes('APPROVAL')) {
      steps.push(...escalate(file, account.accountId, account.amount, account.arrivals, `${account.rule!.basis} needs the bank's approval for ${taka(account.amount)}`));
    }
    const mayMove = account.stolen > 0 && ['FREEZE', 'GATHER', 'WATCH'].includes(account.decision);
    if (mayMove) steps.push(...watch(file, account.accountId, now));
  }
  for (const freeze of file.freezes.filter(holdsMoney)) {
    steps.push(...keepFreeze(file, freeze, result, confirmRules.get(freeze.freeze_id) ?? [], renewRules.get(freeze.freeze_id) ?? [], now));
  }
  return filterDesired(file, steps);
}

export function releaseSteps(file: CaseFile, result: ReleaseInvestigation): PlannedAction[] {
  if (file.actions.some((action) => action.error_code === 'CASE_CLOSED')) return [];
  const steps = [askCaller(file, 'SOURCE_OF_MONEY', 'The owner should explain where the frozen money came from')];
  if (result.freezes.some((freeze) => freeze.isAmbiguous || !freeze.payment)) {
    steps.push(askCaller(file, 'PAYMENT_PROOF', 'Equal or ambiguous deposits exist, so payment proof is needed to confirm which transfer was frozen'));
  }
  const atHand: Partial<Record<EvidenceKind, string[]>> = { STATEMENT: statementsAbout(file.evidence, 'SOURCE_OF_MONEY') };
  for (const freeze of result.freezes) {
    if (freeze.decision !== 'RELEASE' || !freeze.rule || !freeze.payment) continue;
    const have = { ...atHand, ACCOUNT_CHECK: [freeze.accountId], TRACE: [freeze.payment.ref] };
    if (freeze.rule.evidence.some((kind) => !have[kind as keyof typeof have]?.length)) continue;
    const earlier = file.actions.filter((action) => action.request.type === 'RELEASE_FREEZE' && action.request.freeze_id === freeze.freezeId && action.status !== 'SUPERSEDED');
    if (earlier.some((action) => isInFlight(action) || action.result?.status === 'ACCEPTED')) continue;
    const request: ActionRequest = {
      type: 'RELEASE_FREEZE', freeze_id: freeze.freezeId, evidence: freeze.rule.evidence.flatMap((kind) => have[kind as keyof typeof have] ?? []),
      reason: freeze.signals.filter((reason) => reason.weight > 0).map((reason) => reason.text).join('. '),
    };
    if (earlier.some((action) => isTerminallyRefused(action) && sameActionRequest(action.request, request))) continue;
    const attempts = file.actions.filter((action) => action.request.type === 'RELEASE_FREEZE' && action.request.freeze_id === freeze.freezeId && action.status !== 'PLANNED').length;
    steps.push({
      key: attempts ? `release:${freeze.freezeId}:${attempts + 1}` : `release:${freeze.freezeId}`,
      why: freeze.signals.filter((reason) => reason.weight > 0).map((reason) => reason.text).join('. '),
      request,
    });
  }
  return filterDesired(file, steps);
}

function askCaller(file: CaseFile, info: Info, why: string): PlannedAction {
  const messageId = file.messages[0]!.message.id;
  const earlier = file.actions.filter((action) => action.request.type === 'ASK_CALLER' && action.request.info === info && action.status !== 'SUPERSEDED');
  // If we only asked a relative earlier and the owner has now joined, ask the owner too unless we already got a usable answer.
  const askedThisCaller = earlier.some((action) => action.request.type === 'ASK_CALLER' && action.request.message_id === messageId);
  const alreadyHave = file.evidence.some((entry) => entry.info === info);
  const key = earlier.length && !askedThisCaller && !alreadyHave ? `ask:${info}:${messageId}` : `ask:${info}`;
  return { key, why, request: { type: 'ASK_CALLER', info, message_id: messageId } };
}

function escalate(file: CaseFile, accountId: string, amount: number, evidence: string[], why: string): PlannedAction[] {
  const earlier = file.actions.filter((action) => action.request.type === 'ESCALATE' && action.request.account_id === accountId && action.status !== 'SUPERSEDED');
  if (earlier.some((action) => isInFlight(action) || action.error_code === 'BANK_NOT_CONNECTED')) return [];
  const request: ActionRequest = { type: 'ESCALATE', account_id: accountId, amount, evidence };
  if (earlier.some((action) => isTerminallyRefused(action) && sameActionRequest(action.request, request))) return [];
  return [{ key: `approve:${accountId}:${amount}`, why, request }];
}

/** Only if we are about to freeze or have frozen something that can't become permanent without a covering police report. */
function needsPoliceReport(file: CaseFile, result: TheftInvestigation, confirmRules: ConfirmRules): boolean {
  const needsIt = (rules: RuleOption[]) => rules.length > 0 && rules.every((rule) => rule.evidence.includes('POLICE_REPORT'));
  const uncoveredFreeze = file.freezes.some((freeze) => holdsMoney(freeze)
    && needsIt(confirmRules.get(freeze.freeze_id) ?? [])
    && !matchingPoliceReports(file.files, result.thefts, freeze.theft_refs?.length ? freeze.theft_refs : undefined).length);
  const uncoveredAccount = result.accounts.some((account) => ['FREEZE', 'GATHER'].includes(account.decision)
    && (account.missing.includes('POLICE_REPORT') || account.rule?.freezeKind === 'TEMPORARY')
    && !matchingPoliceReports(file.files, result.thefts, account.sourceThefts?.length ? account.sourceThefts : undefined).length);
  const bankDemandedIt = file.actions.some((action) =>
    (action.request.type === 'REQUEST_FREEZE' || action.request.type === 'CONFIRM_FREEZE') && action.result?.reason === 'POLICE_REPORT_REQUIRED')
    && !matchingPoliceReports(file.files, result.thefts).length;
  return bankDemandedIt || uncoveredAccount || uncoveredFreeze;
}

function freezeRequests(file: CaseFile, account: AssessedAccount): PlannedAction[] {
  const rule = account.rule!;
  const earlier = file.actions.filter((action) => action.request.type === 'REQUEST_FREEZE' && action.request.account_id === account.accountId && action.status !== 'PLANNED');
  if (earlier.some(isInFlight)) return [];
  if (rule.repeatRequests === 'FORBIDDEN' && earlier.some((action) => action.result?.status === 'ACCEPTED')) return [];
  const lastDone = earlier.filter((action) => action.status === 'DONE' || action.status === 'FAILED').at(-1);
  // The night desk opens by the clock, so a request can arrive just after the change. The bank's answer then decides.
  const channel = lastDone?.result?.reason === 'WRONG_CHANNEL' && lastDone.request.type === 'REQUEST_FREEZE'
    ? (lastDone.request.channel ? null : 'NIGHT') : rule.channel;
  const round = new Set(earlier.map((action) => action.key.split(':')[2])).size + 1;
  const requests = account.requests.map((amount, index): PlannedAction => ({
    key: `freeze:${account.accountId}:${round}:${index + 1}`,
    why: `Estimate ${account.estimate}. ${account.explanation}`,
    request: { type: 'REQUEST_FREEZE', account_id: account.accountId, amount, basis: rule.basis, evidence: account.evidence, ...(channel && { channel }) },
  }));
  // Never repeat a terminally refused (HTTP FAILED or bank REJECTED) request unchanged.
  return requests.filter(({ request }) => !earlier.some((action) => isTerminallyRefused(action) && sameActionRequest(action.request, request)));
}

function watch(file: CaseFile, accountId: string, now: string): PlannedAction[] {
  const earlier = file.actions.filter((action) => action.request.type === 'WATCH_ACCOUNT' && action.request.account_id === accountId && action.status !== 'PLANNED');
  if (earlier.some((action) => action.error_code === 'BANK_NOT_CONNECTED')) return [];
  const isWatched = earlier.some((action) => isInFlight(action) || (action.result?.ends_at ?? '') > now);
  const minutes = Math.min(TIMING.watchFor, Math.floor(minutesBetween(now, file.endsAt)));
  if (isWatched || minutes < 5) return [];
  const request: ActionRequest = { type: 'WATCH_ACCOUNT', account_id: accountId, minutes };
  if (earlier.some((action) => isTerminallyRefused(action) && sameActionRequest(action.request, request))) return [];
  return [{ key: `watch:${accountId}:${earlier.length + 1}`, why: 'Stolen money is there and could move on', request }];
}

/** Confirms, renews or lifts a freeze that we made. */
function keepFreeze(
  file: CaseFile, freeze: OurFreeze, result: TheftInvestigation, rules: RuleOption[], renewRules: RuleOption[], now: string,
): PlannedAction[] {
  const account = result.accounts.find(({ accountId }) => accountId === freeze.account_id);
  const actionsOn = (type: ActionRequest['type']) => file.actions.filter(
    (action) => action.request.type === type && 'freeze_id' in action.request && action.request.freeze_id === freeze.freeze_id && action.status !== 'PLANNED');
  if (account && account.estimate < WATCH_FROM) {
    const earlier = actionsOn('RELEASE_FREEZE');
    if (earlier.some((action) => isInFlight(action) || action.result?.status === 'ACCEPTED')) return [];
    const request: ActionRequest = {
      type: 'RELEASE_FREEZE', freeze_id: freeze.freeze_id, reason: 'New evidence shows that this money is probably not stolen.',
      evidence: [freeze.account_id, ...account.arrivals, ...statementsAbout(file.evidence, 'HOW_IT_HAPPENED')],
    };
    if (earlier.some((action) => isTerminallyRefused(action) && sameActionRequest(action.request, request))) return [];
    return [{
      key: earlier.length ? `release:${freeze.freeze_id}:${earlier.length + 1}` : `release:${freeze.freeze_id}`,
      why: `New facts lowered the estimate to ${account.estimate}, so this freeze is probably wrong`,
      request,
    }];
  }
  if (freeze.kind === 'PERMANENT' && freeze.status !== 'UNDER_REVIEW') return [];

  const targetThefts = freeze.theft_refs?.length ? freeze.theft_refs : account?.sourceThefts;
  const atHand: Partial<Record<EvidenceKind, string[]>> = {
    TRACE: account?.arrivals ?? freeze.traced_refs ?? [], ACCOUNT_CHECK: [freeze.account_id], STATEMENT: statementsAbout(file.evidence, 'HOW_IT_HAPPENED'),
    POLICE_REPORT: matchingPoliceReports(file.files, result.thefts, targetThefts?.length ? targetThefts : undefined),
    APPROVAL: file.evidence.filter((entry) => entry.kind === 'APPROVAL' && entry.account_id === freeze.account_id && (entry.amount ?? 0) >= freeze.amount)
      .slice(-1).map((entry) => entry.evidence_id),
  };
  const confirming = actionsOn('CONFIRM_FREEZE');
  if (confirming.some(isInFlight)) return [];
  const rule = rules.find(({ evidence }) => evidence.every((kind) => atHand[kind]?.length));
  if (rule) {
    const request: ActionRequest = { type: 'CONFIRM_FREEZE', freeze_id: freeze.freeze_id, basis: rule.basis, evidence: rule.evidence.flatMap((kind) => atHand[kind]!) };
    if (!confirming.some((action) => isTerminallyRefused(action) && sameActionRequest(action.request, request))) {
      return [{ key: `confirm:${freeze.freeze_id}:${confirming.length + 1}`, why: `${rule.basis} lets us make it permanent: "${rule.quote}"`, request }];
    }
  }
  const steps: PlannedAction[] = [];
  if (rules.length && rules.every((option) => option.evidence.includes('APPROVAL')) && !atHand.APPROVAL?.length) {
    steps.push(...escalate(file, freeze.account_id, freeze.amount, atHand.TRACE ?? [], `${rules[0]!.basis} now needs the bank's approval to confirm ${taka(freeze.amount)}`));
  }
  steps.push(...renew(file, freeze, atHand, renewRules, now));
  return steps;
}

/** Asking again on the same case extends a temporary freeze (NB-C14, 3). Uses the current rule and channel when available. */
function renew(
  file: CaseFile, freeze: OurFreeze, atHand: Partial<Record<EvidenceKind, string[]>>, renewRules: RuleOption[], now: string,
): PlannedAction[] {
  if (!freeze.expires_at || !freeze.accepted_at) return [];
  const length = minutesBetween(freeze.accepted_at, freeze.expires_at);
  if (minutesBetween(freeze.accepted_at, now) < length * TIMING.renewAfterShare) return [];
  const original = file.actions.find((action) => action.request.type === 'REQUEST_FREEZE' && action.result?.freeze_id === freeze.freeze_id);
  if (original?.request.type !== 'REQUEST_FREEZE') return [];
  const earlier = file.actions.filter((action) => action.key.startsWith(`renew:${freeze.freeze_id}:`) && action.status !== 'PLANNED');
  if (earlier.some(isInFlight)) return [];
  const currentRule = renewRules[0];
  const last = earlier.filter((action) => action.status === 'DONE' || action.status === 'FAILED').at(-1);
  const channel = last?.result?.reason === 'WRONG_CHANNEL' && last.request.type === 'REQUEST_FREEZE'
    ? (last.request.channel ? undefined : 'NIGHT')
    : (currentRule ? (currentRule.channel ?? undefined) : original.request.channel);
  const request: ActionRequest = {
    type: 'REQUEST_FREEZE',
    account_id: original.request.account_id,
    amount: original.request.amount,
    basis: currentRule?.basis ?? original.request.basis,
    evidence: [...new Set([...original.request.evidence, ...atHand.STATEMENT ?? []])],
    ...(channel && { channel }),
  };
  if (earlier.some((action) => isTerminallyRefused(action) && sameActionRequest(action.request, request))) return [];
  // A refused renewal may go out again in another form, so it needs a key of its own. An accepted one keeps the key and isn't repeated.
  const base = `renew:${freeze.freeze_id}:${freeze.expires_at.slice(11, 16)}`;
  const tried = earlier.filter((action) => action.key === base || action.key.startsWith(`${base}:`));
  const key = tried.length && tried.every(isTerminallyRefused) ? `${base}:${tried.length + 1}` : base;
  return [{
    key, why: `It ends at ${freeze.expires_at.slice(11, 16)} and can't be confirmed yet`,
    request,
  }];
}

/**
 * Drops steps already executed/in-flight or terminally refused with the exact same request.
 * Deliberately keeps steps that match a currently PLANNED row so CaseManager can reconcile PLANNED rows without superseding them.
 */
function filterDesired(file: CaseFile, steps: PlannedAction[]): PlannedAction[] {
  const committed = file.actions.filter((action) => action.status !== 'PLANNED' && action.status !== 'SUPERSEDED');
  const committedKeys = new Set(committed.map((action) => action.key));
  return steps.filter((step) =>
    !committedKeys.has(step.key)
    && !committed.some((action) => isTerminallyRefused(action) && sameActionRequest(action.request, step.request)));
}

export type Outcome = 'RECOVERED' | 'PARTIAL' | 'LOST' | 'REJECTED' | 'DUPLICATE' | 'RELEASED' | 'RELEASE_REFUSED';

export interface Closing {
  outcome: Outcome;
  lost: number;
  frozen: number;
  /** Frozen only for now, because the bank's conditions for a permanent freeze were not met. */
  frozenForNow: number;
  cashedOut: number;
}

/** Decides whether a case is finished. Null means: something may still change, and there is time. */
export function theftClosing(file: CaseFile, result: TheftInvestigation, now: string): Closing | null {
  const isLastCall = minutesBetween(now, file.endsAt) <= TIMING.closeBeforeEnd;
  const lost = result.thefts.reduce((sum, theft) => sum + theft.amount, 0);
  const sum = (freezes: OurFreeze[]) => freezes.reduce((total, freeze) => total + freeze.amount, 0);
  const active = file.freezes.filter((freeze) => freeze.status === 'ACTIVE');
  const parentActive = (file.parentFreezes ?? []).filter((freeze) => freeze.status === 'ACTIVE');
  const frozen = sum(active.filter((freeze) => freeze.kind === 'PERMANENT'));
  const parentFrozen = sum(parentActive.filter((freeze) => freeze.kind === 'PERMANENT'));
  const frozenForNow = sum(active.filter((freeze) => freeze.kind === 'TEMPORARY'));
  const numbers = { lost, frozen: frozen || parentFrozen, frozenForNow, cashedOut: result.trace.cashedOut };
  const isBusy = hasOpenWork(file, now);

  if (!result.thefts.length) return isBusy && !isLastCall ? null : { ...numbers, outcome: 'REJECTED' };
  const isBelieved = Math.max(...result.thefts.map((theft) => theft.estimate)) >= 0.5;
  const mayStillSave = result.accounts.some((account) => account.stolen > 0 && ['FREEZE', 'GATHER', 'WATCH'].includes(account.decision));
  const isUnsettled = file.freezes.some((freeze) => holdsMoney(freeze) && (freeze.kind === 'TEMPORARY' || freeze.status !== 'ACTIVE'));
  if (!isLastCall && (isBusy || isUnsettled || (isBelieved && mayStillSave))) return null;
  // A follow-up case to an already-closed case that needed no new freezes of its own closes as DUPLICATE.
  if (file.parentCaseUid && frozen === 0 && frozenForNow === 0 && (parentFrozen > 0 || file.parentOutcome === 'RECOVERED' || file.parentOutcome === 'PARTIAL')) {
    return { ...numbers, outcome: 'DUPLICATE' };
  }
  if (!isBelieved && !frozen) return { ...numbers, outcome: 'REJECTED' };
  return { ...numbers, outcome: frozen >= lost ? 'RECOVERED' : frozen > 0 ? 'PARTIAL' : 'LOST' };
}

export function releaseClosing(file: CaseFile, result: ReleaseInvestigation, now: string): Closing | null {
  const isLastCall = minutesBetween(now, file.endsAt) <= TIMING.closeBeforeEnd;
  const released = file.actions.filter((action) => action.request.type === 'RELEASE_FREEZE' && action.result?.status === 'ACCEPTED').length;
  const numbers = { lost: 0, frozen: result.freezes.reduce((sum, freeze) => sum + freeze.amount, 0), frozenForNow: 0, cashedOut: 0 };
  if (hasOpenWork(file, now) && !isLastCall) return null;
  if (released) return { ...numbers, outcome: 'RELEASED' };
  return { ...numbers, outcome: result.freezes.length ? 'RELEASE_REFUSED' : 'REJECTED' };
}

/** Is an action running, or did the caller promise an answer that may still come? */
function hasOpenWork(file: CaseFile, now: string): boolean {
  const answered = new Set(file.evidence.map((entry) => entry.info));
  return file.actions.some((action) => {
    if (action.request.type === 'WATCH_ACCOUNT' || action.request.type === 'LIST_REQUESTS') return false;
    if (!isFinished(action)) return true;
    return action.request.type === 'ASK_CALLER' && action.result?.status === 'LATER' && !answered.has(action.request.info)
      && minutesBetween(action.ready_at ?? now, now) < TIMING.waitForLateAnswer;
  });
}

