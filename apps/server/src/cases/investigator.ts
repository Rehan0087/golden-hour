import { Records, type AccountFacts, type CityTransfer, type Payment } from '../city/records.ts';
import type { CityClient } from '../city/cityClient.ts';
import type { Database } from '../db/database.ts';
import { isEstablishedBusiness } from '../decisions/accountHistory.ts';
import { RELEASE_FROM } from '../decisions/config.ts';
import { learnFromCorrections } from '../decisions/corrections.ts';
import { freezableAmount, planFreeze, type EvidenceAtHand, type FreezePlan } from '../decisions/freezePlan.ts';
import { resolveFrozenPayments, scoreReleaseResolution } from '../decisions/releaseScore.ts';
import { estimate, taka, type Signal } from '../decisions/signals.ts';
import { scoreClaim, scoreHolding, type Claim } from '../decisions/theftScore.ts';
import { runRules } from '../documents/library.ts';
import { findRules, type RuleOption } from '../documents/ruleSelection.ts';
import type { EvidenceKind, RuleDocument } from '../documents/ruleTypes.ts';
import type { FileReading, MessageReading } from '../reading/readingTypes.ts';
import type { Trace } from '../tracing/fifo.ts';
import { followMoney } from '../tracing/tracer.ts';
import { holdsMoney, type CaseFile, type Evidence } from './caseFile.ts';
import { freezeProvenanceById, otherVictims, tracedStolenRefsForAccount } from './caseStore.ts';
import { findThefts } from './findThefts.ts';

export interface AssessedAccount extends FreezePlan {
  bank: string;
  type: string;
  isLimited?: boolean;
  stolen: number;
  /** Transfers that brought stolen money here: the trace that a bank asks for. */
  arrivals: string[];
  /** Originating theft refs that funded the money in this account. */
  sourceThefts?: string[];
  signals: Signal[];
  /** Codes of all reasons behind the estimate, to compare this decision with later ones. */
  basis: string[];
}

export interface TheftInvestigation {
  kind: 'THEFT';
  sourceAccount: string | null;
  ownerName: string | null;
  callerOwnsSource: boolean;
  claimedAmount: number | null;
  /** True when we worked out some or all of the stolen payments, because the caller didn't name them. */
  isInferred: boolean;
  thefts: (Payment & { signals: Signal[]; estimate: number })[];
  trace: Trace;
  accounts: AssessedAccount[];
  uncertain: string[];
}

export interface FreezeToReview {
  freezeId: string;
  accountId: string;
  bank: string;
  type: string;
  amount: number;
  payment: Payment | null;
  isAmbiguous?: boolean;
  decision: 'RELEASE' | 'KEEP';
  signals: Signal[];
  basis: string[];
  estimate: number;
  rule: RuleOption | null;
}

export interface ReleaseInvestigation {
  kind: 'RELEASE';
  freezes: FreezeToReview[];
  uncertain: string[];
}

export type Investigation = TheftInvestigation | ReleaseInvestigation;

/** Who wrote, what they say, and what came with it. */
export interface Report {
  ownAccounts: string[];
  customerName: string;
  transferRef: string | null;
  text: string;
  reading: MessageReading;
  files: Map<string, FileReading>;
}

const MAX_CACHED_RUNS = 20;
const MAX_CACHED_TRANSFERS = 5_000;

/** Works out what happened in a case and what should be done. It acts on nothing and can be repeated at any time. */
export class Investigator {
  private readonly db: Database;
  private readonly city: CityClient;
  private readonly library: RuleDocument[];
  /** Immutable transfers cached per run_id, so repeated looks don't re-fetch LIMITED accounts' transfers. */
  private readonly transfersByRun = new Map<string, Map<string, Promise<CityTransfer | null>>>();

  constructor(db: Database, city: CityClient, library: RuleDocument[]) {
    this.db = db;
    this.city = city;
    this.library = library;
  }

  private recordsFor(runId: string, priority: number): Records {
    let cache = this.transfersByRun.get(runId);
    if (!cache) {
      if (this.transfersByRun.size >= MAX_CACHED_RUNS) this.transfersByRun.delete(this.transfersByRun.keys().next().value!);
      this.transfersByRun.set(runId, cache = new Map());
    } else if (cache.size > MAX_CACHED_TRANSFERS) {
      cache.clear();
    }
    return new Records(this.city, runId, priority, cache);
  }

  /** The bank's rules for an action in this run, at this moment. */
  async rules(runUid: string, query: { bank: string; action: 'FREEZE' | 'CONFIRM' | 'RELEASE'; amount: number; at: string }): Promise<RuleOption[]> {
    const { documents, withdrawn } = await runRules(this.db, this.library, runUid);
    return findRules(documents, { ...query, withdrawn });
  }

  /** Finds the stolen payments behind a report, before it belongs to a case. */
  async locate(
    runId: string, report: Report, now: string, extraRefs: string[] = [], records = this.recordsFor(runId, report.reading.amount ?? 0),
  ): Promise<{ source: AccountFacts | null; thefts: Payment[]; amount: number | null; uncertain: string[] }> {
    const files = [...report.files.values()];
    const named = [...new Set([report.transferRef, ...extraRefs, ...report.reading.transferIds, ...files.flatMap((file) => file.transferIds)])].filter((ref) => ref !== null);
    const amount = report.reading.amount ?? files.find((file) => file.amount)?.amount ?? null;
    const source = await this.findSource(records, named, report, amount, now);
    if (!source) return { source, thefts: [], amount, uncertain: ['We could not tell which account lost the money'] };
    return { source, amount, ...findThefts(source, named, amount, now) };
  }

  async assess(file: CaseFile, now: string): Promise<Investigation> {
    return file.kind === 'RELEASE' ? this.assessRelease(file, now) : this.assessTheft(file, now);
  }

  /** The account that lost the money: from the named transfer, the account the text names, or the caller's own. */
  private async findSource(records: Records, named: string[], { reading, ownAccounts }: Report, amount: number | null, now: string): Promise<AccountFacts | null> {
    for (const ref of named) {
      const transfer = await records.transfer(ref);
      if (transfer && transfer.from_account !== 'CASH') return records.account(transfer.from_account);
    }
    const candidates = reading.concerns === 'SOMEONE_ELSE' ? reading.accountIds.filter((id) => !ownAccounts.includes(id)) : ownAccounts;
    const accounts = (await Promise.all(candidates.map((id) => records.account(id)))).filter((account) => account !== null);
    return accounts.find((account) => findThefts(account, [], amount, now).thefts.length) ?? accounts[0] ?? null;
  }

  private async assessTheft(file: CaseFile, now: string): Promise<TheftInvestigation> {
    const report = reportOf(file);
    const records = this.recordsFor(file.runId, report.reading.amount ?? 0);
    const knownRefs = [...new Set([...file.theftRefs, ...(file.parentTheftRefs ?? [])])];
    const { source, thefts: found, amount, uncertain: doubts } = await this.locate(file.runId, report, now, knownRefs, records);
    const refs = new Set([...knownRefs, ...found.map((theft) => theft.ref)]);
    const thefts = source?.payments.filter((payment) => refs.has(payment.ref)) ?? [];
    const total = thefts.reduce((sum, theft) => sum + theft.amount, 0);
    records.raisePriority(Math.max(amount ?? 0, total));
    const claim: Claim = {
      reading: report.reading,
      callerOwnsSource: source !== null && report.ownAccounts.includes(source.id),
      isForSomeoneElse: report.reading.concerns === 'SOMEONE_ELSE',
      files: [...report.files.values()],
    };
    const { trace, accounts, ordinary, isComplete } = await followMoney(records, thefts, frozenAmounts(file),
      (account, payments) => isEstablishedBusiness(account, payments.reduce((sum, payment) => sum + payment.amount, 0), now));
    const scored = thefts.map((theft) => {
      const receiver = accounts.get(theft.to);
      const signals = source && receiver ? scoreClaim(claim, theft, total, source, receiver) : [];
      return { ...theft, signals, estimate: signals.length ? estimate(signals) : 0 };
    });
    const victims = await otherVictims(this.db, file.runUid, file.caseUid, [...accounts.keys()]);
    const reportCheck = evaluatePoliceReports(file.files, thefts);
    const assessed = await Promise.all([...accounts.values()].map((account) =>
      this.assessAccount(file, account, accounts, trace, scored, victims.get(account.id) ?? 0, reportCheck, now)));

    return {
      kind: 'THEFT', sourceAccount: source?.id ?? null, ownerName: source?.owner ?? null, callerOwnsSource: claim.callerOwnsSource,
      claimedAmount: amount, isInferred: thefts.length > 0 && doubts.length > 0, thefts: scored, trace, accounts: assessed,
      uncertain: [...new Set([
        ...report.reading.uncertain, ...doubts, ...reportCheck.uncertain,
        ...(isComplete ? [] : ['The trace may be incomplete: some accounts could not be opened']),
        ...[...accounts.values()].filter((account) => account.isLimited).map((account) => `${account.bank} isn't connected, so the owner and balance of ${account.id} are unknown`),
        ...[...ordinary].map((id) => `${id} looks like an honest business that was paid, so the money was not followed further`),
      ])],
    };
  }

  private async assessAccount(
    file: CaseFile, account: AccountFacts, all: Map<string, AccountFacts>, trace: Trace, thefts: TheftInvestigation['thefts'],
    otherVictims: number, reportCheck: PoliceReportEvaluation, now: string,
  ): Promise<AssessedAccount> {
    const arrivals = trace.flows.filter((flow) => flow.to === account.id);
    const holding = trace.holdings.find(({ accountId }) => accountId === account.id);
    const stolen = holding?.stolen ?? 0;
    const sourceThefts = [...new Set([
      ...Object.keys(holding?.byTheft ?? {}),
      ...arrivals.flatMap((flow) => Object.keys(flow.byTheft)),
    ])];
    const samePhone = [...all.values()].filter((other) => other.id !== account.id && other.phone && other.phone === account.phone).map(({ id }) => id);
    const signals = scoreHolding(account, { arrivals, now, otherVictims, samePhone });
    const claimSignals = mainTheft(arrivals, thefts)?.signals ?? [];
    const basis = codesOf([...claimSignals, ...signals]);
    signals.push(...await learnFromCorrections(this.db, { bank: account.bank, kind: 'THEFT', accountType: account.type, basis, caseUid: file.caseUid }));
    const likelihood = estimate([...claimSignals, ...signals]);

    const requests = file.actions.filter((action) => action.request.type === 'REQUEST_FREEZE' && action.request.account_id === account.id);
    // Only SENDING/UNKNOWN/STARTED are in flight; PLANNED actions are definitely unsent and revalidated before dispatch.
    const inFlight = requests.filter((action) => action.status === 'SENDING' || action.status === 'UNKNOWN' || action.status === 'STARTED')
      .reduce((sum, { request }) => sum + (request.type === 'REQUEST_FREEZE' ? request.amount : 0), 0);
    const allFreezes = [...file.freezes, ...(file.parentFreezes ?? [])];
    const frozen = allFreezes.filter((freeze) => freeze.account_id === account.id && holdsMoney(freeze)).reduce((sum, freeze) => sum + freeze.amount, 0);
    const coveredByUs = frozen + inFlight;
    const balanceCap = account.balance === null ? limitedBalanceCap(requests) : undefined;
    const target = Math.max(1, freezableAmount(account, stolen, coveredByUs, balanceCap));
    const policeReports = reportsCoveringThefts(reportCheck, sourceThefts);
    const rawRules = await this.rules(file.runUid, { bank: account.bank, action: 'FREEZE', amount: target, at: now });
    const rules = adaptRulesToRefusals(rawRules, requests, account.id, file.evidence, policeReports);
    const evidence: EvidenceAtHand = {
      TRACE: arrivals.map(({ ref }) => ref), ACCOUNT_CHECK: [account.id], POLICE_REPORT: policeReports,
      STATEMENT: statementsAbout(file.evidence, 'HOW_IT_HAPPENED'), APPROVAL: approvalFor(file.evidence, account.id, target),
    };
    const plan = planFreeze(
      { account, stolen, estimate: likelihood, coveredByUs, balanceCap, hasPassedMoneyOn: signals.some(({ code }) => code === 'FAST_PASS_THROUGH') }, rules, evidence);
    return { ...plan, bank: account.bank, type: account.type, isLimited: account.isLimited, stolen, arrivals: evidence.TRACE!, sourceThefts, signals, basis };
  }

  private async assessRelease(file: CaseFile, now: string): Promise<ReleaseInvestigation> {
    const report = reportOf(file);
    const records = this.recordsFor(file.runId, report.reading.amount ?? 0);
    const result: ReleaseInvestigation = { kind: 'RELEASE', freezes: [], uncertain: [...report.reading.uncertain] };
    // After we lift a freeze, it stays in the picture, so that the case still shows what was decided and why.
    const liftedByUs = new Set(file.actions.filter((action) => action.request.type === 'RELEASE_FREEZE' && action.result?.status === 'ACCEPTED').map(({ request }) => (request.type === 'RELEASE_FREEZE' ? request.freeze_id : '')));
    const story = [report.text, ...file.evidence.map((entry) => entry.text ?? '')].join('\n');
    const claim = { text: story, givesOrders: report.reading.givesOrders, files: [...file.files.values()] };
    const namedRefs = [...new Set([report.transferRef, ...report.reading.transferIds, ...[...file.files.values()].flatMap((entry) => entry.transferIds)].filter((ref): ref is string => ref !== null))];

    // Only the caller's own accounts: nobody else may have a freeze lifted or hear about it.
    const accounts = (await Promise.all(report.ownAccounts.map((id) => records.account(id)))).filter((account) => account !== null);
    const activeFreezes = accounts.flatMap((account) => account.freezes.filter((entry) => holdsMoney(entry) || liftedByUs.has(entry.freeze_id)));
    const provenanceMap = await freezeProvenanceById(this.db, file.runUid, activeFreezes.map((freeze) => freeze.freeze_id));

    for (const account of accounts) {
      const stolenRefs = await tracedStolenRefsForAccount(this.db, file.runUid, account.id);
      for (const freeze of account.freezes.filter((entry) => holdsMoney(entry) || liftedByUs.has(entry.freeze_id))) {
        const provenance = provenanceMap.get(freeze.freeze_id) ?? null;
        const resolution = resolveFrozenPayments(account, freeze, {
          provenance,
          stolenRefs,
          freezeBefore: provenance ? null : (file.startsAt ?? null),
          namedRefs,
        });
        result.uncertain.push(...resolution.uncertain);
        const signals = scoreReleaseResolution(account, resolution, claim, stolenRefs);
        const basis = codesOf(signals);
        if (resolution.payments.length) {
          signals.push(...await learnFromCorrections(this.db, { bank: account.bank, kind: 'RELEASE', accountType: account.type, basis, caseUid: file.caseUid }));
        }
        const likelihood = resolution.payments.length ? estimate(signals) : 0;
        const [rule] = await this.rules(file.runUid, { bank: account.bank, action: 'RELEASE', amount: freeze.amount, at: now });
        result.freezes.push({
          freezeId: freeze.freeze_id, accountId: account.id, bank: account.bank, type: account.type, amount: freeze.amount,
          payment: resolution.primary, isAmbiguous: resolution.status === 'AMBIGUOUS',
          signals, basis, estimate: likelihood,
          decision: resolution.status !== 'AMBIGUOUS' && likelihood >= RELEASE_FROM ? 'RELEASE' : 'KEEP', rule: rule ?? null,
        });
      }
    }
    // The city no longer lists a freeze once it is lifted, so what we decided about it comes from our last look.
    const earlier = file.lastResult?.kind === 'RELEASE' ? file.lastResult.freezes : [];
    result.freezes.push(...earlier.filter((freeze) => liftedByUs.has(freeze.freezeId) && !result.freezes.some((known) => known.freezeId === freeze.freezeId)));
    if (!result.freezes.length) result.uncertain.push("No active freeze was found on the caller's own accounts");
    result.uncertain = [...new Set(result.uncertain)];
    return result;
  }
}

function codesOf(signals: Signal[]): string[] {
  return [...new Set(signals.map((signal) => signal.code))].filter((code) => code !== 'START');
}

function frozenAmounts(file: CaseFile): Map<string, number> {
  const amounts = new Map<string, number>();
  for (const { account_id, amount } of [...file.freezes, ...(file.parentFreezes ?? [])].filter(holdsMoney)) {
    amounts.set(account_id, (amounts.get(account_id) ?? 0) + amount);
  }
  return amounts;
}

/** The owner's message, merged with follow-up messages and answers that arrived later. */
function reportOf(file: CaseFile): Report {
  const { message, reading } = file.messages[0]!;
  const rest = file.messages.slice(1);
  const statements = file.evidence.filter((entry) => entry.kind === 'STATEMENT').map((entry) => entry.reading as MessageReading | null).filter((entry) => entry !== null);
  const clearer = statements.findLast((entry) => entry.lossKind && entry.lossKind !== 'UNCLEAR')
    ?? (reading.lossKind && reading.lossKind !== 'UNCLEAR' ? reading : rest.find((entry) => entry.reading.lossKind && entry.reading.lossKind !== 'UNCLEAR')?.reading);
  const allTexts = file.messages.filter((entry) => entry.message.customer.id === message.customer.id).map((entry) => entry.message.text);
  return {
    ownAccounts: message.customer.accounts,
    customerName: message.customer.name,
    transferRef: file.messages.find((entry) => entry.message.transfer_ref)?.message.transfer_ref ?? null,
    text: allTexts.join('\n'),
    files: file.files,
    reading: {
      ...reading,
      lossKind: clearer?.lossKind ?? reading.lossKind,
      amount: reading.amount ?? rest.find((entry) => entry.reading.amount !== null)?.reading.amount ?? statements.find((entry) => entry.amount !== null)?.amount ?? null,
      givesOrders: file.messages.some((entry) => entry.reading.givesOrders) || statements.some((entry) => entry.givesOrders),
      transferIds: [...new Set([
        ...file.messages.flatMap((entry) => [...entry.reading.transferIds, ...(entry.message.transfer_ref ? [entry.message.transfer_ref] : [])]),
        ...statements.flatMap((entry) => entry.transferIds),
      ])],
      accountIds: [...new Set(file.messages.flatMap((entry) => entry.reading.accountIds))],
      uncertain: [...new Set(file.messages.flatMap((entry) => entry.reading.uncertain))],
    },
  };
}

/** Believe the API over a stale or incomplete document when a bank refuses a freeze with a concrete reason. */
function adaptRulesToRefusals(
  rules: RuleOption[], requests: CaseFile['actions'], accountId: string, evidence: Evidence[], policeReports: string[],
): RuleOption[] {
  const refusedBases = new Set(requests.filter((action) => action.result?.reason === 'BASIS_INVALID')
    .map(({ request }) => (request.type === 'REQUEST_FREEZE' ? request.basis : '')));
  const statementIds = new Set(evidence.filter((entry) => entry.kind === 'STATEMENT').map((entry) => entry.evidence_id));
  const reportIds = new Set(policeReports);

  return rules.filter((rule) => !refusedBases.has(rule.basis)).map((rule) => {
    const forRule = requests.filter((action) => action.request.type === 'REQUEST_FREEZE' && action.request.basis === rule.basis && action.result?.status === 'REJECTED');
    if (!forRule.length) return rule;
    const needed = new Set<EvidenceKind>(rule.evidence);
    let requestLimit = rule.requestLimit;

    for (const action of forRule) {
      if (action.request.type !== 'REQUEST_FREEZE') continue;
      const reason = action.result?.reason;
      if (reason === 'POLICE_REPORT_REQUIRED') needed.add('POLICE_REPORT');
      if (reason === 'OVER_LIMIT') {
        const half = Math.max(1_000, Math.floor(action.request.amount / 2_000) * 1_000 || Math.floor(action.request.amount / 2));
        requestLimit = requestLimit === null ? half : Math.min(requestLimit, half);
      }
      if (reason === 'EVIDENCE_MISSING') {
        const sent = new Set(action.request.evidence);
        if (!sent.has(accountId) && !needed.has('ACCOUNT_CHECK')) needed.add('ACCOUNT_CHECK');
        else if (![...sent].some((id) => statementIds.has(id)) && !needed.has('STATEMENT')) needed.add('STATEMENT');
        else if (![...sent].some((id) => reportIds.has(id)) && !needed.has('POLICE_REPORT')) needed.add('POLICE_REPORT');
      }
    }
    return { ...rule, evidence: [...needed], requestLimit };
  });
}

/** At an unconnected bank whose balance is hidden, an INSUFFICIENT_BALANCE refusal lets us step down instead of giving up. */
function limitedBalanceCap(requests: CaseFile['actions']): number | undefined {
  const refused = requests.filter((action) => action.request.type === 'REQUEST_FREEZE' && action.result?.reason === 'INSUFFICIENT_BALANCE')
    .map((action) => (action.request.type === 'REQUEST_FREEZE' ? action.request.amount : Infinity));
  if (!refused.length) return undefined;
  const halved = Math.floor(Math.min(...refused) / 2);
  return halved >= 500 ? halved : 0;
}

/** An account is judged together with the theft that most of its money came from. */
function mainTheft(arrivals: Trace['flows'], thefts: TheftInvestigation['thefts']) {
  const shares = new Map<string, number>();
  for (const { byTheft } of arrivals) for (const [ref, part] of Object.entries(byTheft)) shares.set(ref, (shares.get(ref) ?? 0) + part);
  const [largest] = [...shares].sort(([, a], [, b]) => b - a);
  return thefts.find(({ ref }) => ref === largest?.[0]);
}

/** Any answer counts as a statement, but the one that fits the question is the useful one. */
export function statementsAbout(evidence: Evidence[], info: string): string[] {
  const statements = evidence.filter((entry) => entry.kind === 'STATEMENT');
  const best = statements.find((entry) => entry.info === info) ?? statements.find((entry) => entry.info !== 'POLICE_REPORT');
  return best ? [best.evidence_id] : [];
}

function approvalFor(evidence: Evidence[], accountId: string, amount: number): string[] {
  const fitting = evidence.filter((entry) => entry.kind === 'APPROVAL' && entry.account_id === accountId && (entry.amount ?? 0) >= amount);
  return fitting.slice(-1).map((entry) => entry.evidence_id);
}

export interface PoliceReportEvaluation {
  /** Valid reports grouped by the theft ref(s) they explicitly cover. */
  byTheft: Map<string, string[]>;
  /** All valid report file ids. */
  matchedIds: string[];
  uncertain: string[];
}

/**
 * Validates police reports (GD copies) with internal consistency (NB-M03, 1.3):
 * - An individual report naming 1 theft must match THAT theft's exact amount and covers ONLY that theft.
 * - A combined report naming multiple thefts must match the exact sum of THOSE named thefts and covers ONLY them.
 * - Missing or mismatched amounts, or reports naming no verified theft, are rejected with recorded uncertainty.
 */
export function evaluatePoliceReports(files: Map<string, FileReading>, thefts: Payment[]): PoliceReportEvaluation {
  const byTheft = new Map<string, string[]>();
  const matchedIds: string[] = [];
  const uncertain: string[] = [];

  for (const [id, file] of files) {
    if (file.kind !== 'POLICE_REPORT') continue;
    const referenced = thefts.filter((theft) => file.transferIds.includes(theft.ref));
    if (!referenced.length) {
      if (thefts.length) uncertain.push(`Police report ${id} does not name any verified theft transfer in this case`);
      continue;
    }
    if (file.amount === null) {
      uncertain.push(`Police report ${id} names ${referenced.map((t) => t.ref).join(', ')} but does not state a clear amount`);
      continue;
    }
    const expectedAmount = referenced.reduce((sum, theft) => sum + theft.amount, 0);
    if (file.amount !== expectedAmount) {
      uncertain.push(`Police report ${id} names ${referenced.map((t) => t.ref).join(', ')} (${taka(expectedAmount)} in records) but states ${taka(file.amount)}`);
      continue;
    }
    matchedIds.push(id);
    for (const theft of referenced) {
      const list = byTheft.get(theft.ref) ?? [];
      list.push(id);
      byTheft.set(theft.ref, list);
    }
  }
  return { byTheft, matchedIds, uncertain };
}

function reportsCoveringThefts(evaluation: PoliceReportEvaluation, targetTheftRefs: string[]): string[] {
  if (!targetTheftRefs.length) return evaluation.matchedIds;
  // Require every target theft contributing to this account/freeze to be covered by a consistent report.
  if (!targetTheftRefs.every((ref) => (evaluation.byTheft.get(ref)?.length ?? 0) > 0)) return [];
  return [...new Set(targetTheftRefs.flatMap((ref) => evaluation.byTheft.get(ref) ?? []))];
}

/** A police report counts only when its named transfer(s) and amount match the same verified theft(s) (NB-M03, 1.3). */
export function matchingPoliceReports(files: Map<string, FileReading>, thefts: Payment[], targetTheftRefs?: string[]): string[] {
  const evaluation = evaluatePoliceReports(files, thefts);
  return targetTheftRefs ? reportsCoveringThefts(evaluation, targetTheftRefs) : evaluation.matchedIds;
}

export function summarise(result: Investigation): string {
  if (result.kind === 'RELEASE') return result.freezes.map((freeze) => `${freeze.freezeId}: ${freeze.decision} (estimate ${freeze.estimate})`).join('; ') || 'No freeze found';
  if (!result.thefts.length) return 'No stolen payment could be identified yet';
  const lost = result.thefts.reduce((sum, theft) => sum + theft.amount, 0);
  const held = result.trace.holdings.map(({ accountId, stolen }) => `${taka(stolen)} in ${accountId}`).join(', ') || 'nothing left in any account';
  const plans = result.accounts.filter((account) => account.stolen).map((account) => `${account.accountId}: ${account.decision}`).join(', ');
  return `${taka(lost)} reported. Now: ${held}; ${taka(result.trace.cashedOut)} cashed out. ${plans}`;
}
