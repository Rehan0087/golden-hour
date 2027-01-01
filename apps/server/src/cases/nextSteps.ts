import { isFinished, type Action, type ActionRequest, type Info, type PlannedAction } from '../actions/actionTypes.ts';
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

/**
 * Plain code decides the next steps from everything known now. Each has a key, and a case never does
 * the same key twice, so this can run again at any time without repeating anything.
 */
export function theftSteps(file: CaseFile, result: TheftInvestigation, confirmRules: ConfirmRules, now: string): PlannedAction[] {
  const steps: PlannedAction[] = [];
  const ask = (info: Info, why: string) => steps.push(askCaller(file, info, why));

  if (!result.thefts.length) {
    ask('TRANSACTION_ID', 'The records show no payment that fits the report');
    if (result.claimedAmount === null) ask('AMOUNT_AND_TIME', 'With the amount and time, we can look for the payment ourselves');
    return onlyNew(file, steps);
  }
  ask('HOW_IT_HAPPENED', 'Their story can support or contradict the report, and some banks need it as a statement');
  if (needsPoliceReport(file, result, confirmRules)) ask('POLICE_REPORT', "The bank's rule needs it for this amount");

  for (const account of result.accounts) {
    if (account.decision === 'FREEZE') steps.push(...freezeRequests(file, account));
    if (account.decision === 'GATHER' && account.missing.includes('APPROVAL')) {
      steps.push({
        key: `approve:${account.accountId}:${account.amount}`, why: `${account.rule!.basis} needs the bank's approval for ${taka(account.amount)}`,
        request: { type: 'ESCALATE', account_id: account.accountId, amount: account.amount, evidence: account.arrivals },
      });
    }
    const mayMove = account.stolen > 0 && ['FREEZE', 'GATHER', 'WATCH'].includes(account.decision);
    if (mayMove) steps.push(...watch(file, account.accountId, now));
  }
  for (const freeze of file.freezes.filter(holdsMoney)) steps.push(...keepFreeze(file, freeze, result, confirmRules.get(freeze.freeze_id) ?? [], now));
  return onlyNew(file, steps);
}

export function releaseSteps(file: CaseFile, result: ReleaseInvestigation): PlannedAction[] {
  const steps = [askCaller(file, 'SOURCE_OF_MONEY', 'The owner should explain where the frozen money came from')];
  const atHand: Partial<Record<EvidenceKind, string[]>> = { STATEMENT: statementsAbout(file.evidence, 'SOURCE_OF_MONEY') };
  for (const freeze of result.freezes) {
    if (freeze.decision !== 'RELEASE' || !freeze.rule || !freeze.payment) continue;
    const have = { ...atHand, ACCOUNT_CHECK: [freeze.accountId], TRACE: [freeze.payment.ref] };
    if (freeze.rule.evidence.some((kind) => !have[kind as keyof typeof have]?.length)) continue;
    steps.push({
      key: `release:${freeze.freezeId}`, why: freeze.signals.filter((reason) => reason.weight > 0).map((reason) => reason.text).join('. '),
      request: {
        type: 'RELEASE_FREEZE', freeze_id: freeze.freezeId, evidence: freeze.rule.evidence.flatMap((kind) => have[kind as keyof typeof have] ?? []),
        reason: freeze.signals.filter((reason) => reason.weight > 0).map((reason) => reason.text).join('. '),
      },
    });
  }
  return onlyNew(file, steps);
}

function askCaller(file: CaseFile, info: Info, why: string): PlannedAction {
  return { key: `ask:${info}`, why, request: { type: 'ASK_CALLER', info, message_id: file.messages[0]!.message.id } };
}

/** Only if we are about to freeze or have frozen something that can't become permanent without it. */
function needsPoliceReport(file: CaseFile, result: TheftInvestigation, confirmRules: ConfirmRules): boolean {
  if (matchingPoliceReports(file.files, result.thefts).length) return false;
  const needsIt = (rules: RuleOption[]) => rules.length > 0 && rules.every((rule) => rule.evidence.includes('POLICE_REPORT'));
  return result.accounts.some((account) => ['FREEZE', 'GATHER'].includes(account.decision) && (account.missing.includes('POLICE_REPORT') || account.rule?.freezeKind === 'TEMPORARY'))
    || file.freezes.some((freeze) => holdsMoney(freeze) && needsIt(confirmRules.get(freeze.freeze_id) ?? []));
}

function freezeRequests(file: CaseFile, account: AssessedAccount): PlannedAction[] {
  const rule = account.rule!;
  const earlier = file.actions.filter((action) => action.request.type === 'REQUEST_FREEZE' && action.request.account_id === account.accountId);
  if (earlier.some((action) => !isFinished(action))) return [];
  if (rule.repeatRequests === 'FORBIDDEN' && earlier.some((action) => action.result?.status === 'ACCEPTED')) return [];
  const last = earlier.at(-1);
  // The night desk opens by the clock, so a request can arrive just after the change. The bank's answer then decides.
  const channel = last?.result?.reason === 'WRONG_CHANNEL' && last.request.type === 'REQUEST_FREEZE'
    ? (last.request.channel ? null : 'NIGHT') : rule.channel;
  const round = new Set(earlier.map((action) => action.key.split(':')[2])).size + 1;
  const requests = account.requests.map((amount, index): PlannedAction => ({
    key: `freeze:${account.accountId}:${round}:${index + 1}`,
    why: `Estimate ${account.estimate}. ${account.explanation}`,
    request: { type: 'REQUEST_FREEZE', account_id: account.accountId, amount, basis: rule.basis, evidence: account.evidence, ...(channel && { channel }) },
  }));
  // After a refusal, asking for exactly the same again can't help.
  return requests.filter(({ request }) => !earlier.some((action) => action.result?.status === 'REJECTED' && isSame(action.request, request)));
}

function isSame(a: ActionRequest, b: ActionRequest): boolean {
  const plain = (request: ActionRequest) => JSON.stringify(Object.entries(request).map(([name, value]) => [name, Array.isArray(value) ? [...value].sort() : value]).sort());
  return plain(a) === plain(b);
}

function watch(file: CaseFile, accountId: string, now: string): PlannedAction[] {
  const earlier = file.actions.filter((action) => action.request.type === 'WATCH_ACCOUNT' && action.request.account_id === accountId);
  const isWatched = earlier.some((action) => !isFinished(action) || (action.result?.ends_at ?? '') > now);
  const minutes = Math.min(TIMING.watchFor, Math.floor(minutesBetween(now, file.endsAt)));
  if (isWatched || minutes < 5) return [];
  return [{ key: `watch:${accountId}:${earlier.length + 1}`, why: 'Stolen money is there and could move on', request: { type: 'WATCH_ACCOUNT', account_id: accountId, minutes } }];
}

/** Confirms, renews or lifts a freeze that we made. */
function keepFreeze(file: CaseFile, freeze: OurFreeze, result: TheftInvestigation, rules: RuleOption[], now: string): PlannedAction[] {
  const account = result.accounts.find(({ accountId }) => accountId === freeze.account_id);
  const actionsOn = (type: ActionRequest['type']) => file.actions.filter((action) => action.request.type === type && 'freeze_id' in action.request && action.request.freeze_id === freeze.freeze_id);
  if (account && account.estimate < WATCH_FROM) {
    return [{
      key: `release:${freeze.freeze_id}`, why: `New facts lowered the estimate to ${account.estimate}, so this freeze is probably wrong`,
      request: { type: 'RELEASE_FREEZE', freeze_id: freeze.freeze_id, reason: 'New evidence shows that this money is probably not stolen.', evidence: [freeze.account_id, ...account.arrivals, ...statementsAbout(file.evidence, 'HOW_IT_HAPPENED')] },
    }];
  }
  if (freeze.kind === 'PERMANENT' && freeze.status !== 'UNDER_REVIEW') return [];

  const atHand: Partial<Record<EvidenceKind, string[]>> = {
    TRACE: account?.arrivals ?? [], ACCOUNT_CHECK: [freeze.account_id], STATEMENT: statementsAbout(file.evidence, 'HOW_IT_HAPPENED'),
    POLICE_REPORT: matchingPoliceReports(file.files, result.thefts),
    APPROVAL: file.evidence.filter((entry) => entry.kind === 'APPROVAL' && entry.account_id === freeze.account_id).map((entry) => entry.evidence_id),
  };
  const confirming = actionsOn('CONFIRM_FREEZE');
  if (confirming.some((action) => !isFinished(action))) return [];
  const rule = rules.find(({ evidence }) => evidence.every((kind) => atHand[kind]?.length));
  if (rule) {
    const request: ActionRequest = { type: 'CONFIRM_FREEZE', freeze_id: freeze.freeze_id, basis: rule.basis, evidence: rule.evidence.flatMap((kind) => atHand[kind]!) };
    if (!confirming.some((action) => action.result?.status === 'REJECTED' && isSame(action.request, request))) {
      return [{ key: `confirm:${freeze.freeze_id}:${confirming.length + 1}`, why: `${rule.basis} lets us make it permanent: "${rule.quote}"`, request }];
    }
  }
  return renew(file, freeze, atHand, now);
}

/** Asking again on the same case extends a temporary freeze (NB-C14, 3). */
function renew(file: CaseFile, freeze: OurFreeze, atHand: Partial<Record<EvidenceKind, string[]>>, now: string): PlannedAction[] {
  if (!freeze.expires_at || !freeze.accepted_at) return [];
  const length = minutesBetween(freeze.accepted_at, freeze.expires_at);
  if (minutesBetween(freeze.accepted_at, now) < length * TIMING.renewAfterShare) return [];
  const original = file.actions.find((action) => action.request.type === 'REQUEST_FREEZE' && action.result?.freeze_id === freeze.freeze_id);
  if (original?.request.type !== 'REQUEST_FREEZE') return [];
  const earlier = file.actions.filter((action) => action.key.startsWith(`renew:${freeze.freeze_id}:`));
  if (earlier.some((action) => !isFinished(action))) return [];
  return [{
    key: `renew:${freeze.freeze_id}:${freeze.expires_at.slice(11, 16)}`, why: `It ends at ${freeze.expires_at.slice(11, 16)} and can't be confirmed yet`,
    request: { ...original.request, evidence: [...new Set([...original.request.evidence, ...atHand.STATEMENT ?? []])] },
  }];
}

function onlyNew(file: CaseFile, steps: PlannedAction[]): PlannedAction[] {
  const done = new Set(file.actions.map((action) => action.key));
  return steps.filter((step) => !done.has(step.key));
}

export type Outcome = 'RECOVERED' | 'PARTIAL' | 'LOST' | 'REJECTED' | 'RELEASED' | 'RELEASE_REFUSED';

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
  const frozen = sum(active.filter((freeze) => freeze.kind === 'PERMANENT'));
  const frozenForNow = sum(active.filter((freeze) => freeze.kind === 'TEMPORARY'));
  const numbers = { lost, frozen, frozenForNow, cashedOut: result.trace.cashedOut };
  const isBusy = hasOpenWork(file, now);

  if (!result.thefts.length) return isBusy && !isLastCall ? null : { ...numbers, outcome: 'REJECTED' };
  const isBelieved = Math.max(...result.thefts.map((theft) => theft.estimate)) >= 0.5;
  const mayStillSave = result.accounts.some((account) => account.stolen > 0 && ['FREEZE', 'GATHER', 'WATCH'].includes(account.decision));
  const isUnsettled = file.freezes.some((freeze) => holdsMoney(freeze) && (freeze.kind === 'TEMPORARY' || freeze.status !== 'ACTIVE'));
  if (!isLastCall && (isBusy || isUnsettled || (isBelieved && mayStillSave))) return null;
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
    if (action.request.type === 'WATCH_ACCOUNT') return false;
    if (!isFinished(action)) return true;
    return action.request.type === 'ASK_CALLER' && action.result?.status === 'LATER' && !answered.has(action.request.info)
      && minutesBetween(action.ready_at ?? now, now) < TIMING.waitForLateAnswer;
  });
}

