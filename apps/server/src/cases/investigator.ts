import { Records, type AccountFacts, type Payment } from '../city/records.ts';
import type { CityClient } from '../city/cityClient.ts';
import type { Database } from '../db/database.ts';
import { isEstablishedBusiness } from '../decisions/accountHistory.ts';
import { RELEASE_FROM } from '../decisions/config.ts';
import { learnFromCorrections } from '../decisions/corrections.ts';
import { planFreeze, type EvidenceAtHand, type FreezePlan } from '../decisions/freezePlan.ts';
import { findFrozenPayment, scoreRelease } from '../decisions/releaseScore.ts';
import { estimate, taka, type Signal } from '../decisions/signals.ts';
import { scoreClaim, scoreHolding, type Claim } from '../decisions/theftScore.ts';
import { runRules } from '../documents/library.ts';
import { findRules, type RuleOption } from '../documents/ruleSelection.ts';
import type { RuleDocument } from '../documents/ruleTypes.ts';
import type { FileReading, MessageReading } from '../reading/readingTypes.ts';
import type { Trace } from '../tracing/fifo.ts';
import { followMoney } from '../tracing/tracer.ts';
import { holdsMoney, type CaseFile, type Evidence } from './caseFile.ts';
import { isTracedAsStolen, otherVictims } from './caseStore.ts';
import { findThefts } from './findThefts.ts';

export interface AssessedAccount extends FreezePlan {
  bank: string;
  type: string;
  stolen: number;
  /** Transfers that brought stolen money here: the trace that a bank asks for. */
  arrivals: string[];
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

/** Works out what happened in a case and what should be done. It acts on nothing and can be repeated at any time. */
export class Investigator {
  private readonly db: Database;
  private readonly city: CityClient;
  private readonly library: RuleDocument[];

  constructor(db: Database, city: CityClient, library: RuleDocument[]) {
    this.db = db;
    this.city = city;
    this.library = library;
  }

  /** The bank's rules for an action in this run, at this moment. */
  async rules(runUid: string, query: { bank: string; action: 'FREEZE' | 'CONFIRM' | 'RELEASE'; amount: number; at: string }): Promise<RuleOption[]> {
    const { documents, withdrawn } = await runRules(this.db, this.library, runUid);
    return findRules(documents, { ...query, withdrawn });
  }

  /** Finds the stolen payments behind a report, before it belongs to a case. */
  async locate(runId: string, report: Report, now: string): Promise<{ source: AccountFacts | null; thefts: Payment[]; amount: number | null; uncertain: string[] }> {
    const records = new Records(this.city, runId, report.reading.amount ?? 0);
    const files = [...report.files.values()];
    const named = [...new Set([report.transferRef, ...report.reading.transferIds, ...files.flatMap((file) => file.transferIds)])].filter((ref) => ref !== null);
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
    const { source, thefts: found, amount, uncertain: doubts } = await this.locate(file.runId, report, now);
    const refs = new Set([...file.theftRefs, ...found.map((theft) => theft.ref)]);
    const thefts = source?.payments.filter((payment) => refs.has(payment.ref)) ?? [];
    const claim: Claim = {
      reading: report.reading,
      callerOwnsSource: source !== null && report.ownAccounts.includes(source.id),
      isForSomeoneElse: report.reading.concerns === 'SOMEONE_ELSE',
      files: [...report.files.values()],
    };
    const records = new Records(this.city, file.runId, amount ?? 0);
    const { trace, accounts, ordinary, isComplete } = await followMoney(records, thefts, frozenAmounts(file),
      (account, payments) => isEstablishedBusiness(account, payments.reduce((sum, payment) => sum + payment.amount, 0), now));
    const total = thefts.reduce((sum, theft) => sum + theft.amount, 0);
    const scored = thefts.map((theft) => {
      const receiver = accounts.get(theft.to);
      const signals = source && receiver ? scoreClaim(claim, theft, total, source, receiver) : [];
      return { ...theft, signals, estimate: signals.length ? estimate(signals) : 0 };
    });
    const victims = await otherVictims(this.db, file.runUid, file.caseUid, [...accounts.keys()]);
    const reports = matchingPoliceReports(file.files, thefts);
    const assessed = await Promise.all([...accounts.values()].map((account) =>
      this.assessAccount(file, account, accounts, trace, scored, victims.get(account.id) ?? 0, reports, now)));

    return {
      kind: 'THEFT', sourceAccount: source?.id ?? null, ownerName: source?.owner ?? null, callerOwnsSource: claim.callerOwnsSource,
      claimedAmount: amount, isInferred: thefts.length > 0 && doubts.length > 0, thefts: scored, trace, accounts: assessed,
      uncertain: [...new Set([
        ...report.reading.uncertain, ...doubts,
        ...(isComplete ? [] : ['The trace may be incomplete: some accounts could not be opened']),
        ...[...accounts.values()].filter((account) => account.isLimited).map((account) => `${account.bank} isn't connected, so the owner and balance of ${account.id} are unknown`),
        ...[...ordinary].map((id) => `${id} looks like an honest business that was paid, so the money was not followed further`),
      ])],
    };
  }

  private async assessAccount(
    file: CaseFile, account: AccountFacts, all: Map<string, AccountFacts>, trace: Trace, thefts: TheftInvestigation['thefts'],
    otherVictims: number, policeReports: string[], now: string,
  ): Promise<AssessedAccount> {
    const arrivals = trace.flows.filter((flow) => flow.to === account.id);
    const stolen = trace.holdings.find(({ accountId }) => accountId === account.id)?.stolen ?? 0;
    const samePhone = [...all.values()].filter((other) => other.id !== account.id && other.phone && other.phone === account.phone).map(({ id }) => id);
    const signals = scoreHolding(account, { arrivals, now, otherVictims, samePhone });
    const claimSignals = mainTheft(arrivals, thefts)?.signals ?? [];
    const basis = codesOf([...claimSignals, ...signals]);
    signals.push(...await learnFromCorrections(this.db, { bank: account.bank, kind: 'THEFT', accountType: account.type, basis, caseUid: file.caseUid }));
    const likelihood = estimate([...claimSignals, ...signals]);

    const requests = file.actions.filter((action) => action.request.type === 'REQUEST_FREEZE' && action.request.account_id === account.id);
    const pending = requests.filter((action) => action.status !== 'DONE' && action.status !== 'FAILED')
      .reduce((sum, { request }) => sum + (request.type === 'REQUEST_FREEZE' ? request.amount : 0), 0);
    const frozen = file.freezes.filter((freeze) => freeze.account_id === account.id && holdsMoney(freeze)).reduce((sum, freeze) => sum + freeze.amount, 0);
    const coveredByUs = frozen + pending;
    const refused = new Set(requests.filter((action) => action.result?.reason === 'BASIS_INVALID').map(({ request }) => (request.type === 'REQUEST_FREEZE' ? request.basis : '')));
    const rules = (await this.rules(file.runUid, { bank: account.bank, action: 'FREEZE', amount: Math.max(1, stolen - coveredByUs), at: now }))
      .filter((rule) => !refused.has(rule.basis));
    const evidence: EvidenceAtHand = {
      TRACE: arrivals.map(({ ref }) => ref), ACCOUNT_CHECK: [account.id], POLICE_REPORT: policeReports,
      STATEMENT: statementsAbout(file.evidence, 'HOW_IT_HAPPENED'), APPROVAL: approvalFor(file.evidence, account.id, stolen - coveredByUs),
    };
    const plan = planFreeze(
      { account, stolen, estimate: likelihood, coveredByUs, hasPassedMoneyOn: signals.some(({ code }) => code === 'FAST_PASS_THROUGH') }, rules, evidence);
    return { ...plan, bank: account.bank, type: account.type, stolen, arrivals: evidence.TRACE!, signals, basis };
  }

  private async assessRelease(file: CaseFile, now: string): Promise<ReleaseInvestigation> {
    const report = reportOf(file);
    const records = new Records(this.city, file.runId, report.reading.amount ?? 0);
    const result: ReleaseInvestigation = { kind: 'RELEASE', freezes: [], uncertain: [...report.reading.uncertain] };
    // After we lift a freeze, it stays in the picture, so that the case still shows what was decided and why.
    const liftedByUs = new Set(file.actions.filter((action) => action.request.type === 'RELEASE_FREEZE' && action.result?.status === 'ACCEPTED').map(({ request }) => (request.type === 'RELEASE_FREEZE' ? request.freeze_id : '')));
    const story = [report.text, ...file.evidence.map((entry) => entry.text ?? '')].join('\n');

    // Only the caller's own accounts: nobody else may have a freeze lifted or hear about it.
    const accounts = (await Promise.all(report.ownAccounts.map((id) => records.account(id)))).filter((account) => account !== null);
    for (const account of accounts) {
      for (const freeze of account.freezes.filter((entry) => holdsMoney(entry) || liftedByUs.has(entry.freeze_id))) {
        const payment = findFrozenPayment(account, freeze);
        const signals = payment ? scoreRelease(account, payment, { text: story }, await isTracedAsStolen(this.db, file.runUid, payment.ref)) : [];
        const basis = codesOf(signals);
        if (payment) signals.push(...await learnFromCorrections(this.db, { bank: account.bank, kind: 'RELEASE', accountType: account.type, basis, caseUid: file.caseUid }));
        const likelihood = payment ? estimate(signals) : 0;
        if (!payment) result.uncertain.push(`No payment in the records explains freeze ${freeze.freeze_id}, so it stays`);
        const [rule] = await this.rules(file.runUid, { bank: account.bank, action: 'RELEASE', amount: freeze.amount, at: now });
        result.freezes.push({
          freezeId: freeze.freeze_id, accountId: account.id, bank: account.bank, type: account.type, amount: freeze.amount, payment, signals, basis, estimate: likelihood,
          decision: likelihood >= RELEASE_FROM ? 'RELEASE' : 'KEEP', rule: rule ?? null,
        });
      }
    }
    // The city no longer lists a freeze once it is lifted, so what we decided about it comes from our last look.
    const earlier = file.lastResult?.kind === 'RELEASE' ? file.lastResult.freezes : [];
    result.freezes.push(...earlier.filter((freeze) => liftedByUs.has(freeze.freezeId) && !result.freezes.some((known) => known.freezeId === freeze.freezeId)));
    if (!result.freezes.length) result.uncertain.push("No active freeze was found on the caller's own accounts");
    return result;
  }
}

function codesOf(signals: Signal[]): string[] {
  return [...new Set(signals.map((signal) => signal.code))].filter((code) => code !== 'START');
}

function frozenAmounts(file: CaseFile): Map<string, number> {
  const amounts = new Map<string, number>();
  for (const { account_id, amount } of file.freezes.filter(holdsMoney)) amounts.set(account_id, (amounts.get(account_id) ?? 0) + amount);
  return amounts;
}

/** The owner's message, improved by what they answered later. */
function reportOf(file: CaseFile): Report {
  const { message, reading } = file.messages[0]!;
  const statements = file.evidence.filter((entry) => entry.kind === 'STATEMENT').map((entry) => entry.reading as MessageReading | null).filter((entry) => entry !== null);
  const clearer = statements.findLast((entry) => entry.lossKind && entry.lossKind !== 'UNCLEAR');
  return {
    ownAccounts: message.customer.accounts, customerName: message.customer.name, transferRef: message.transfer_ref, text: message.text, files: file.files,
    reading: {
      ...reading,
      lossKind: clearer?.lossKind ?? reading.lossKind,
      amount: reading.amount ?? statements.find((entry) => entry.amount)?.amount ?? null,
      givesOrders: reading.givesOrders || statements.some((entry) => entry.givesOrders),
      transferIds: [...new Set([...reading.transferIds, ...statements.flatMap((entry) => entry.transferIds)])],
    },
  };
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

/** A police report counts only when it is about this theft: both the amount and the transaction must match (NB-M03, 1.3). */
export function matchingPoliceReports(files: Map<string, FileReading>, thefts: Payment[]): string[] {
  const total = thefts.reduce((sum, theft) => sum + theft.amount, 0);
  return [...files].filter(([, file]) => file.kind === 'POLICE_REPORT' && thefts.some((theft) => file.transferIds.includes(theft.ref))
    && (file.amount === total || thefts.some((theft) => theft.amount === file.amount))).map(([id]) => id);
}

export function summarise(result: Investigation): string {
  if (result.kind === 'RELEASE') return result.freezes.map((freeze) => `${freeze.freezeId}: ${freeze.decision} (estimate ${freeze.estimate})`).join('; ') || 'No freeze found';
  if (!result.thefts.length) return 'No stolen payment could be identified yet';
  const lost = result.thefts.reduce((sum, theft) => sum + theft.amount, 0);
  const held = result.trace.holdings.map(({ accountId, stolen }) => `${taka(stolen)} in ${accountId}`).join(', ') || 'nothing left in any account';
  const plans = result.accounts.filter((account) => account.stolen).map((account) => `${account.accountId}: ${account.decision}`).join(', ');
  return `${taka(lost)} reported. Now: ${held}; ${taka(result.trace.cashedOut)} cashed out. ${plans}`;
}
