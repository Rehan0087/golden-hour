import { bankOf } from '../city/records.ts';
import { taka, type Signal } from '../decisions/signals.ts';
import { findAccountIds, findTransferIds } from '../reading/extract.ts';
import type { StoredCase } from './caseRecords.ts';

/**
 * What a bank may see of a case. This is the only place that decides it, and it works as an allowlist: the views
 * below are built field by field, so something new in our records stays hidden until someone adds it here.
 *
 * - The victim's bank (the "home" bank) sees its customer's messages and story, and what was done.
 * - A bank that stolen money reached sees its own accounts, our requests for them, and the reasons.
 * - Everybody sees how much went to which bank, because they must work together to stop it.
 * - Nobody sees another bank's account numbers, customers or history. Those belong to that bank's customers.
 *
 * A viewer of null is our own admin, who sees everything.
 */
export type Viewer = string | null;

const BANK_NAMES: Record<string, string> = { BCB: 'Byte City Bank', DOEL: 'Doel Wallet', NEON: 'Neon Bank', OHB: 'Old Harbour Bank', SKY: 'Skyline Bank', CASH: 'Cash' };
const bankName = (bank: string) => BANK_NAMES[bank] ?? bank;

/** The bank whose customer the case is about. */
export function homeBank({ result, messages }: StoredCase): string {
  const account = result?.kind === 'THEFT' ? result.sourceAccount : result?.freezes[0]?.accountId;
  return account ? bankOf(account) : messages[0]?.message.bank ?? '';
}

export function involvedBanks(stored: StoredCase): Set<string> {
  const accounts = stored.result?.kind === 'THEFT' ? stored.result.accounts.map((account) => account.accountId) : [];
  return new Set([homeBank(stored), ...accounts.map(bankOf), ...stored.messages.map(({ message }) => message.bank)]);
}

export function mayOpen(stored: StoredCase, viewer: Viewer): boolean {
  return viewer === null || involvedBanks(stored).has(viewer);
}

/** Replaces other banks' accounts, freeze ids, and transfers that don't touch the viewer's bank, with plain descriptions. */
export function redact(text: string, viewer: Viewer, knownRefs: Set<string>, ownFreezeIds?: Set<string>): string {
  if (viewer === null) return text;
  let safe = text;
  for (const id of findAccountIds(text)) if (bankOf(id) !== viewer) safe = safe.replaceAll(id, `an account at ${bankName(bankOf(id))}`);
  for (const ref of findTransferIds(text)) if (!knownRefs.has(ref)) safe = safe.replaceAll(ref, 'another transfer');
  if (ownFreezeIds) {
    safe = safe.replace(/\bFZ-\d+\b/gi, (id) => (ownFreezeIds.has(id.toUpperCase()) ? id : 'a freeze at another bank'));
  }
  return safe;
}

/** Transfers in or out of the viewer's own accounts. */
function refsOf(stored: StoredCase, viewer: Viewer): Set<string> {
  if (stored.result?.kind !== 'THEFT') return new Set(stored.result?.freezes.flatMap((freeze) => (freeze.payment ? [freeze.payment.ref] : [])));
  return new Set([...stored.result.trace.flows, ...stored.result.thefts].filter(({ from, to }) => viewer === null || bankOf(from) === viewer || bankOf(to) === viewer).map(({ ref }) => ref));
}

export function caseSummary(stored: StoredCase, viewer: Viewer) {
  const { result } = stored;
  const isHome = viewer === null || homeBank(stored) === viewer;
  const moving = result?.kind === 'THEFT' ? result.accounts.filter((account) => account.stolen > 0 && ['FREEZE', 'GATHER', 'WATCH'].includes(account.decision)) : [];
  const estimates = result?.kind === 'THEFT' ? result.accounts.filter((account) => account.stolen > 0).map((account) => account.estimate) : result?.freezes.map((freeze) => freeze.estimate) ?? [];
  const isOpen = !stored.closedAt && stored.run.status === 'RUNNING';
  const unsure = [
    ...(stored.messages.some((entry) => entry.method === 'BASIC') ? ['A message was read by simple rules, because the AI was not available'] : []),
    ...(result?.kind === 'THEFT' && !result.thefts.length ? ['No stolen payment was found'] : []),
    ...(result?.kind === 'THEFT' && result.isInferred ? ['We worked out which payments were stolen, because the caller did not name them all'] : []),
    ...(estimates.some((estimate) => estimate > 0.3 && estimate < 0.7) ? ['The evidence points both ways'] : []),
  ];
  return {
    caseUid: stored.caseUid,
    run: stored.run.runId,
    kind: stored.kind,
    openedAt: stored.openedAt,
    status: stored.closedAt ? 'CLOSED' : isOpen ? 'OPEN' : 'UNFINISHED',
    outcome: stored.outcome,
    homeBank: bankName(homeBank(stored)),
    customer: isHome ? stored.ownerName : null,
    lost: result?.kind === 'THEFT' ? result.thefts.reduce((sum, theft) => sum + theft.amount, 0) : 0,
    frozen: stored.kind === 'RELEASE' ? 0 : stored.freezes.filter(({ status }) => ['STARTING', 'ACTIVE', 'UNDER_REVIEW'].includes(status)).reduce((sum, { amount }) => sum + amount, 0),
    underReview: result?.kind === 'RELEASE' ? result.freezes.reduce((sum, { amount }) => sum + amount, 0) : 0,
    /** Stolen money that can still get away. */
    atRisk: isOpen ? moving.reduce((sum, account) => sum + account.stolen, 0) : 0,
    isUrgent: isOpen && moving.length > 0,
    unsure,
    cost: stored.cost,
  };
}

export function caseView(stored: StoredCase, viewer: Viewer, linked: StoredCase[], parent: StoredCase | null = null) {
  const { result } = stored;
  const home = homeBank(stored);
  const isHome = viewer === null || home === viewer;
  const isOwn = (accountId: string) => viewer === null || bankOf(accountId) === viewer;
  const refs = refsOf(stored, viewer);
  const ownMessages = stored.messages.filter(({ message }) => viewer === null || message.bank === viewer);
  const freezes = ownFreezes(stored, viewer);
  const ownIds = new Set(freezes.map((freeze) => freeze.freezeId));
  const clean = (text: string) => redact(text, viewer, refs, ownIds);
  const signals = (list: { code: string; weight: number; text: string }[]) => list.map(({ code, weight, text }) => ({ code, weight, text: clean(text) }));
  const steps = stored.steps.filter((step) => isHome || concerns(step, viewer!, ownIds))
    .map((step) => ({ at: step.at, kind: step.kind, text: clean(!isHome && step.kind === 'CLOSED' ? `Closed as ${stored.outcome}` : step.text) }));
  const actions = stored.actions
    .filter((action) => actionConcernsViewer(action, viewer, isHome, ownIds))
    .map((action) => ({
      key: clean(action.key),
      type: action.type,
      status: action.status,
      resultStatus: action.resultStatus,
      reason: action.reason,
      supersededReason: action.supersededReason ? clean(action.supersededReason) : null,
      error: action.error ? clean(action.error) : null,
    }));

  return {
    ...caseSummary(stored, viewer),
    homeBankId: home,
    endsAt: stored.run.endsAt,
    parentCase: parent && mayOpen(parent, viewer) ? { caseUid: parent.caseUid, outcome: parent.outcome, run: parent.run.runId } : null,
    messages: ownMessages.map(({ message, reply, method, givesOrders }) => ({ id: message.id, at: message.at, from: message.customer.name, text: message.text, files: message.attachments.map((file) => file.name), reply, readBy: method, givesOrders })),
    statements: isHome ? stored.evidence.filter((entry) => entry.text).map((entry) => ({ id: entry.id, asked: entry.info, text: entry.text })) : [],
    thefts: result?.kind === 'THEFT' && isHome ? result.thefts.map((theft) => ({ ref: theft.ref, at: theft.at, amount: theft.amount, from: theft.from, toBank: bankName(bankOf(theft.to)), estimate: theft.estimate, signals: signals(theft.signals) })) : [],
    accounts: result?.kind === 'THEFT' ? result.accounts.filter((account) => isOwn(account.accountId)).map((account) => ({
      accountId: account.accountId, bank: bankName(account.bank), type: account.type, isLimited: Boolean(account.isLimited), stolen: account.stolen, estimate: account.estimate, decision: account.decision,
      explanation: clean(account.explanation), signals: signals(account.signals), rule: ruleFor(stored, account.accountId) ?? (account.rule && { basis: account.rule.basis, quote: account.rule.quote }),
      missing: account.missing, correction: stored.corrections.find((entry) => entry.accountId === account.accountId) ?? null,
    })) : [],
    reviews: result?.kind === 'RELEASE' ? result.freezes.filter((freeze) => isOwn(freeze.accountId)).map((freeze) => ({
      freezeId: freeze.freezeId, accountId: freeze.accountId, bank: bankName(freeze.bank), amount: freeze.amount, decision: freeze.decision, estimate: freeze.estimate,
      signals: signals(freeze.signals), rule: freeze.rule && { basis: freeze.rule.basis, quote: freeze.rule.quote }, correction: stored.corrections.find((entry) => entry.accountId === freeze.accountId) ?? null,
    })) : [],
    freezes,
    actions,
    uncertain: (isHome ? result?.uncertain ?? [] : []).map(clean),
    steps,
    track: track(stored, viewer),
    map: moneyMap(stored, viewer),
    linked: linked.filter((other) => mayOpen(other, viewer) && sharedAccounts(stored, other).some(isOwn)).map((other) => ({
      caseUid: other.caseUid, lost: caseSummary(other, viewer).lost, homeBank: bankName(homeBank(other)), accounts: sharedAccounts(stored, other).filter(isOwn),
    })),
    messageToCaller: isHome ? stored.messageToCaller : null,
    reportToBank: visibleBankReport(stored, viewer, isHome, clean),
    hidden: viewer === null ? [] : whatIsHidden(stored, viewer, isHome, stored.steps.length - steps.length),
  };
}

/** Freezes on the viewer's own accounts. */
export function ownFreezes(stored: StoredCase, viewer: Viewer): StoredCase['freezes'] {
  return stored.freezes.filter((freeze) => viewer === null || bankOf(freeze.accountId) === viewer);
}

export type CaseView = ReturnType<typeof caseView>;

/** The rule of the latest freeze request, once there is one. Until then, the plan shows the rule. */
function ruleFor(stored: StoredCase, accountId: string): { basis: string; quote: string } | null {
  const basis = stored.freezes.findLast((freeze) => freeze.accountId === accountId)?.basis;
  return basis ? { basis, quote: stored.ruleQuotes.get(basis) ?? '' } : null;
}

function actionConcernsViewer(action: StoredCase['actions'][number], viewer: Viewer, isHome: boolean, ownFreezeIds: Set<string>): boolean {
  if (viewer === null) return true;
  const req = action.request;
  if (req.type === 'ASK_CALLER' || req.type === 'LIST_REQUESTS') return isHome;
  if ('account_id' in req) return bankOf(req.account_id) === viewer;
  if ('freeze_id' in req) return ownFreezeIds.has(req.freeze_id);
  return false;
}

function concerns(step: StoredCase['steps'][number], viewer: string, ownFreezeIds: Set<string>): boolean {
  if (step.kind === 'INVESTIGATION' || step.kind === 'CLOSED') return true;
  if (step.kind === 'MESSAGE') return false;
  if (step.kind === 'RULE') return step.text.startsWith(viewer);
  // A statement can quote the victim, so only steps about the viewer's own accounts and freezes pass.
  const isAnswer = /^ask:|caller sent|Ask the caller/.test(step.text);
  return !isAnswer && (findAccountIds(step.text).some((id) => bankOf(id) === viewer) || [...ownFreezeIds].some((id) => new RegExp(`\\b${id}\\b`).test(step.text)));
}

/** Two lanes on one clock: what the money did, and what we did. Amounts and banks only, so every bank may see it. */
function track(stored: StoredCase, viewer: Viewer) {
  const { result } = stored;
  const money = result?.kind === 'THEFT' ? result.trace.flows.map((flow) => ({
    at: flow.at, amount: flow.stolen, from: bankName(bankOf(flow.from)), to: flow.to === 'CASH' ? 'Cash' : bankName(bankOf(flow.to)), kind: flow.to === 'CASH' ? 'CASH' : result.thefts.some((theft) => theft.ref === flow.ref) ? 'THEFT' : 'MOVE',
  })) : [];
  const ours = [
    ...stored.messages.slice(0, 1).map(({ message }) => ({ at: message.at, kind: 'REPORT', text: stored.kind === 'THEFT' ? 'Theft reported' : 'Release requested' })),
    ...stored.steps.flatMap((step) => {
      const asked = step.kind === 'ACTION' && step.key?.startsWith('freeze:');
      const isAnswer = step.kind === 'RESULT' && step.key?.startsWith('freeze:') && step.text.includes('ACCEPTED');
      const account = step.key?.split(':')[1] ?? '';
      const where = viewer === null || bankOf(account) === viewer ? account : bankName(bankOf(account));
      if (asked) return [{ at: step.at, kind: 'ASKED', text: `Freeze requested at ${where}` }];
      if (isAnswer) return [{ at: step.at, kind: 'FROZEN', text: `Money frozen at ${where}` }];
      return [];
    }),
    ...stored.steps.filter((step) => step.kind === 'RESULT' && step.key?.startsWith('release:') && step.text.includes('ACCEPTED')).map((step) => ({ at: step.at, kind: 'RELEASED', text: 'Freeze lifted' })),
    ...(stored.closedAt ? [{ at: stored.closedAt, kind: 'CLOSED', text: 'Case closed' }] : []),
  ];
  return { money, ours };
}

/** Accounts as points, stolen money as lines between them. Other banks' accounts get a neutral name. */
function moneyMap(stored: StoredCase, viewer: Viewer) {
  if (stored.result?.kind !== 'THEFT') return { nodes: [], links: [] };
  const { flows, holdings } = stored.result.trace;
  const ids = [...new Set(flows.flatMap(({ from, to }) => [from, to]))];
  const others = ids.filter((id) => id !== 'CASH' && viewer !== null && bankOf(id) !== viewer);
  const frozenIn = (id: string) => stored.freezes.filter((freeze) => freeze.accountId === id && ['STARTING', 'ACTIVE', 'UNDER_REVIEW'].includes(freeze.status)).reduce((sum, { amount }) => sum + amount, 0);
  const nodes = ids.map((id, index) => ({
    key: `n${index}`, bank: id === 'CASH' ? 'Cash' : bankName(bankOf(id)),
    label: id === 'CASH' ? 'Taken out as cash' : others.includes(id) ? `Account ${others.indexOf(id) + 1}` : id,
    isSource: stored.result?.kind === 'THEFT' && stored.result.sourceAccount === id,
    holds: holdings.find((holding) => holding.accountId === id)?.stolen ?? 0, frozen: frozenIn(id),
  }));
  const links = new Map<string, { from: string; to: string; amount: number; at: string }>();
  for (const flow of flows) {
    const key = `n${ids.indexOf(flow.from)}-n${ids.indexOf(flow.to)}`;
    const [from, to] = key.split('-') as [string, string];
    links.set(key, { from, to, amount: (links.get(key)?.amount ?? 0) + flow.stolen, at: links.get(key)?.at ?? flow.at });
  }
  return { nodes, links: [...links.values()] };
}

function sharedAccounts(a: StoredCase, b: StoredCase): string[] {
  const reached = (stored: StoredCase) => (stored.result?.kind === 'THEFT' ? stored.result.accounts.map((account) => account.accountId) : []);
  return reached(a).filter((id) => reached(b).includes(id));
}

function whatIsHidden(stored: StoredCase, viewer: string, isHome: boolean, hiddenSteps: number): string[] {
  const others = [...involvedBanks(stored)].filter((bank) => bank !== viewer && bank).map(bankName);
  return [
    ...(others.length ? [`Account numbers, owners and account history at ${others.join(', ')} are hidden, because they belong to another bank's customers.`] : []),
    ...(isHome ? [] : ["The victim's name, messages and statements are hidden. Only the victim's own bank may see them."]),
    ...(hiddenSteps ? [`${hiddenSteps} steps are hidden, because they are about other banks or the victim.`] : []),
  ];
}

/**
 * Builds a viewer-scoped bank report for the portal so that the home bank sees its own customer's story,
 * its own accounts/freezes, and cross-bank totals — never another bank's account history, signals, or freeze ids.
 */
function visibleBankReport(stored: StoredCase, viewer: Viewer, isHome: boolean, clean: (text: string) => string): string | null {
  if (!isHome || !stored.reportToBank) return null;
  if (viewer === null) return stored.reportToBank;
  const { result } = stored;
  if (!result) return clean(stored.reportToBank);
  const reasons = (list: Signal[]) => list.filter((signal) => signal.code !== 'START').map((signal) => `  ${signal.weight > 0 ? 'For' : 'Against'}: ${clean(signal.text)}.`);
  const lines = [`Outcome: ${stored.outcome}.`];
  if (result.kind === 'THEFT') {
    const lost = result.thefts.reduce((sum, theft) => sum + theft.amount, 0);
    lines.push(result.thefts.length
      ? clean(`Reported: ${taka(lost)} from ${result.sourceAccount} (${result.thefts.map((theft) => `${theft.ref} to ${theft.to}`).join(', ')}).`)
      : 'No payment in the records fits the report.');
    for (const theft of result.thefts) lines.push(`${theft.ref}, estimate that it was stolen: ${theft.estimate}.`, ...reasons(theft.signals));
    for (const account of result.accounts.filter((entry) => entry.bank === viewer)) {
      lines.push(`${account.accountId} (${account.bank}), estimate ${account.estimate}. ${clean(account.explanation)}.`, ...reasons(account.signals));
    }
    const otherBanks = [...new Set(result.accounts.map((account) => account.bank).filter((bank) => bank !== viewer))];
    for (const bank of otherBanks) {
      const reached = result.trace.flows.filter((flow) => bankOf(flow.to) === bank).reduce((sum, flow) => sum + flow.stolen, 0);
      const frozen = stored.freezes.filter((freeze) => bankOf(freeze.accountId) === bank && ['STARTING', 'ACTIVE', 'UNDER_REVIEW'].includes(freeze.status)).reduce((sum, freeze) => sum + freeze.amount, 0);
      lines.push(`${bankName(bank)}: ${taka(reached)} reached accounts there, ${taka(frozen)} frozen. Account history and freeze ids at other banks are hidden.`);
    }
    for (const freeze of ownFreezes(stored, viewer)) {
      lines.push(`Freeze ${freeze.freezeId}: ${taka(freeze.amount)} in ${freeze.accountId}, ${freeze.kind.toLowerCase()}, ${freeze.status.toLowerCase()}, under ${freeze.basis}.`);
    }
    if (result.trace.cashedOut) lines.push(`${taka(result.trace.cashedOut)} was taken out as cash.`);
  } else {
    for (const freeze of result.freezes.filter((entry) => entry.bank === viewer)) {
      lines.push(`Freeze ${freeze.freezeId} on ${freeze.accountId}, ${taka(freeze.amount)}: ${freeze.decision}, estimate that the money is honest: ${freeze.estimate}.`, ...reasons(freeze.signals));
    }
  }
  if (result.uncertain.length) lines.push(`Unsure about: ${result.uncertain.map(clean).join('; ')}.`);
  return lines.join('\n');
}

