import { bankOf } from '../city/records.ts';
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

/** Replaces other banks' accounts, and transfers that don't touch the viewer's bank, with plain descriptions. */
export function redact(text: string, viewer: Viewer, knownRefs: Set<string>): string {
  if (viewer === null) return text;
  let safe = text;
  for (const id of findAccountIds(text)) if (bankOf(id) !== viewer) safe = safe.replaceAll(id, `an account at ${bankName(bankOf(id))}`);
  for (const ref of findTransferIds(text)) if (!knownRefs.has(ref)) safe = safe.replaceAll(ref, 'another transfer');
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

export function caseView(stored: StoredCase, viewer: Viewer, linked: StoredCase[]) {
  const { result } = stored;
  const home = homeBank(stored);
  const isHome = viewer === null || home === viewer;
  const isOwn = (accountId: string) => viewer === null || bankOf(accountId) === viewer;
  const refs = refsOf(stored, viewer);
  const clean = (text: string) => redact(text, viewer, refs);
  const signals = (list: { code: string; weight: number; text: string }[]) => list.map(({ code, weight, text }) => ({ code, weight, text: clean(text) }));

  const ownMessages = stored.messages.filter(({ message }) => viewer === null || message.bank === viewer);
  const freezes = ownFreezes(stored, viewer);
  const ownIds = new Set(freezes.map((freeze) => freeze.freezeId));
  const steps = stored.steps.filter((step) => isHome || concerns(step, viewer!, ownIds))
    .map((step) => ({ at: step.at, kind: step.kind, text: clean(!isHome && step.kind === 'CLOSED' ? `Closed as ${stored.outcome}` : step.text) }));

  return {
    ...caseSummary(stored, viewer),
    homeBankId: home,
    endsAt: stored.run.endsAt,
    messages: ownMessages.map(({ message, reply, method }) => ({ id: message.id, at: message.at, from: message.customer.name, text: message.text, files: message.attachments.map((file) => file.name), reply, readBy: method })),
    statements: isHome ? stored.evidence.filter((entry) => entry.text).map((entry) => ({ id: entry.id, asked: entry.info, text: entry.text })) : [],
    thefts: result?.kind === 'THEFT' && isHome ? result.thefts.map((theft) => ({ ref: theft.ref, at: theft.at, amount: theft.amount, from: theft.from, toBank: bankName(bankOf(theft.to)), estimate: theft.estimate, signals: signals(theft.signals) })) : [],
    accounts: result?.kind === 'THEFT' ? result.accounts.filter((account) => isOwn(account.accountId)).map((account) => ({
      accountId: account.accountId, bank: bankName(account.bank), type: account.type, stolen: account.stolen, estimate: account.estimate, decision: account.decision,
      explanation: clean(account.explanation), signals: signals(account.signals), rule: ruleFor(stored, account.accountId) ?? (account.rule && { basis: account.rule.basis, quote: account.rule.quote }),
      missing: account.missing, correction: stored.corrections.find((entry) => entry.accountId === account.accountId) ?? null,
    })) : [],
    reviews: result?.kind === 'RELEASE' ? result.freezes.filter((freeze) => isOwn(freeze.accountId)).map((freeze) => ({
      freezeId: freeze.freezeId, accountId: freeze.accountId, bank: bankName(freeze.bank), amount: freeze.amount, decision: freeze.decision, estimate: freeze.estimate,
      signals: signals(freeze.signals), rule: freeze.rule && { basis: freeze.rule.basis, quote: freeze.rule.quote }, correction: stored.corrections.find((entry) => entry.accountId === freeze.accountId) ?? null,
    })) : [],
    freezes,
    uncertain: (isHome ? result?.uncertain ?? [] : []).map(clean),
    steps,
    track: track(stored, viewer),
    map: moneyMap(stored, viewer),
    linked: linked.filter((other) => mayOpen(other, viewer) && sharedAccounts(stored, other).some(isOwn)).map((other) => ({
      caseUid: other.caseUid, lost: caseSummary(other, viewer).lost, homeBank: bankName(homeBank(other)), accounts: sharedAccounts(stored, other).filter(isOwn),
    })),
    messageToCaller: isHome ? stored.messageToCaller : null,
    reportToBank: isHome && stored.reportToBank ? clean(stored.reportToBank) : null,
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

