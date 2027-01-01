import { Records, type AccountFacts, type Payment } from '../city/records.ts';
import type { CityClient } from '../city/cityClient.ts';
import type { Database } from '../db/database.ts';
import { isEstablishedBusiness } from '../decisions/accountHistory.ts';
import { RELEASE_FROM } from '../decisions/config.ts';
import { planFreeze, type EvidenceAtHand, type FreezePlan } from '../decisions/freezePlan.ts';
import { findFrozenPayment, scoreRelease } from '../decisions/releaseScore.ts';
import { estimate, taka, type Signal } from '../decisions/signals.ts';
import { scoreClaim, scoreHolding } from '../decisions/theftScore.ts';
import { runRules } from '../documents/library.ts';
import { findRules, type RuleOption } from '../documents/ruleSelection.ts';
import type { RuleDocument } from '../documents/ruleTypes.ts';
import type { MessageReceived } from '../events/types.ts';
import type { FileReading, MessageReading } from '../reading/readingTypes.ts';
import type { Trace } from '../tracing/fifo.ts';
import { followMoney } from '../tracing/tracer.ts';
import { addStep, attachToCase, caseTheftRefs, fileReadings, isTracedAsStolen, otherVictims, saveInvestigation } from './caseStore.ts';
import { findThefts } from './findThefts.ts';

export interface AssessedAccount extends FreezePlan {
  bank: string;
  type: string;
  stolen: number;
  signals: Signal[];
}

export interface TheftInvestigation {
  kind: 'THEFT';
  sourceAccount: string | null;
  callerOwnsSource: boolean;
  thefts: (Payment & { signals: Signal[]; estimate: number })[];
  trace: Trace;
  accounts: AssessedAccount[];
  uncertain: string[];
}

export interface ReleaseInvestigation {
  kind: 'RELEASE';
  freezes: {
    freezeId: string; accountId: string; bank: string; amount: number; payment: Payment | null;
    decision: 'RELEASE' | 'KEEP'; signals: Signal[]; estimate: number; rules: RuleOption[];
  }[];
  uncertain: string[];
}

/** Works out what happened in a message's case and what should be done. It acts on nothing. */
export class Investigator {
  private readonly db: Database;
  private readonly city: CityClient;
  private readonly library: RuleDocument[];

  constructor(db: Database, city: CityClient, library: RuleDocument[]) {
    this.db = db;
    this.city = city;
    this.library = library;
  }

  /** Returns the case's id, or null for a message that only needs an answer. */
  async investigate(runUid: string, message: MessageReceived, reading: MessageReading): Promise<string | null> {
    const files = await fileReadings(this.db, runUid, message.attachments.map((file) => file.id));
    const records = new Records(this.city, message.run_id, reading.amount ?? 0);
    const now = await this.city.time(message.run_id);
    if (reading.intent === 'ASK_FOR_RELEASE') return this.investigateRelease(runUid, message, reading, records, now);
    // A question with a transfer or someone's account in it may still be a theft report in other words.
    const mentionsPayment = message.transfer_ref !== null || reading.transferIds.length > 0;
    if (reading.intent === 'REPORT_LOSS' || mentionsPayment) return this.investigateTheft(runUid, message, reading, files, records, now);
    return null;
  }

  private async investigateTheft(
    runUid: string, message: MessageReceived, reading: MessageReading, files: Map<string, FileReading>, records: Records, now: string,
  ): Promise<string> {
    const ownAccounts = message.customer.accounts;
    const named = [...new Set([message.transfer_ref, ...reading.transferIds, ...[...files.values()].flatMap((file) => file.transferIds)])].filter((ref) => ref !== null);
    const amount = reading.amount ?? [...files.values()].find((file) => file.amount)?.amount ?? null;
    const source = await this.findSource(records, named, reading, ownAccounts, amount, now);
    const found = source ? findThefts(source, named, amount, now) : { thefts: [], uncertain: ['We could not tell which account lost the money'] };

    const callerOwnsSource = source !== null && ownAccounts.includes(source.id);
    const isForSomeoneElse = reading.concerns === 'SOMEONE_ELSE';
    const ownerName = source?.owner ?? (isForSomeoneElse ? reading.otherPerson : message.customer.name);
    const attached = await attachToCase(this.db, {
      runUid, messageId: message.id, kind: 'THEFT', ownerName, claimedAmount: amount, theftRefs: found.thefts.map((theft) => theft.ref),
    });
    await addStep(this.db, attached.caseUid, now, 'MESSAGE', describeAttachment(message, attached.reason), { messageId: message.id, reading });
    // Someone else's message about a case we already know adds a witness. The owner's own report stays the basis.
    if (!found.thefts.length && attached.reason === 'SAME_OWNER') return attached.caseUid;

    const allRefs = new Set(await caseTheftRefs(this.db, attached.caseUid));
    const thefts = source ? source.payments.filter((payment) => allRefs.has(payment.ref)) : [];
    const result = await this.assessTheft(runUid, attached.caseUid, records, now, {
      source, thefts, claim: { reading, callerOwnsSource, isForSomeoneElse }, evidence: policeReports(files, thefts),
    });
    result.uncertain.push(...reading.uncertain, ...found.uncertain);
    const reached = new Map(result.accounts.map((account) => [account.accountId, result.trace.flows.filter((flow) => flow.to === account.accountId).reduce((sum, flow) => sum + flow.stolen, 0)]));
    await saveInvestigation(this.db, attached.caseUid, now, result, reached);
    await addStep(this.db, attached.caseUid, now, 'INVESTIGATION', summarise(result), { accounts: result.accounts.map(({ accountId, decision, estimate }) => ({ accountId, decision, estimate })) });
    return attached.caseUid;
  }

  /** The account that lost the money: from the named transfer, the account the text names, or the caller's own. */
  private async findSource(records: Records, named: string[], reading: MessageReading, ownAccounts: string[], amount: number | null, now: string): Promise<AccountFacts | null> {
    for (const ref of named) {
      const transfer = await records.transfer(ref);
      if (transfer && transfer.from_account !== 'CASH') return records.account(transfer.from_account);
    }
    const isForSomeoneElse = reading.concerns === 'SOMEONE_ELSE';
    const candidates = isForSomeoneElse ? reading.accountIds.filter((id) => !ownAccounts.includes(id)) : ownAccounts;
    const accounts = (await Promise.all(candidates.map((id) => records.account(id)))).filter((account) => account !== null);
    return accounts.find((account) => findThefts(account, [], amount, now).thefts.length) ?? accounts[0] ?? null;
  }

  private async assessTheft(
    runUid: string, caseUid: string, records: Records, now: string,
    { source, thefts, claim, evidence }: {
      source: AccountFacts | null; thefts: Payment[]; evidence: EvidenceAtHand;
      claim: { reading: MessageReading; callerOwnsSource: boolean; isForSomeoneElse: boolean };
    },
  ): Promise<TheftInvestigation> {
    const { trace, accounts, ordinary, isComplete } = await followMoney(records, thefts,
      (account, payments) => isEstablishedBusiness(account, payments.reduce((sum, { amount }) => sum + amount, 0), now));
    const claimedTotal = thefts.reduce((sum, theft) => sum + theft.amount, 0);
    const scored = thefts.map((theft) => {
      const receiver = accounts.get(theft.to);
      const signals = source && receiver ? scoreClaim(claim, theft, claimedTotal, source, receiver) : [];
      return { ...theft, signals, estimate: estimate(signals) };
    });

    const { documents, withdrawn } = await runRules(this.db, this.library, runUid);
    const victims = await otherVictims(this.db, runUid, caseUid, [...accounts.keys()]);
    const assessed = [...accounts.values()].map((account): AssessedAccount => {
      const arrivals = trace.flows.filter((flow) => flow.to === account.id);
      const holding = trace.holdings.find(({ accountId }) => accountId === account.id);
      const samePhone = [...accounts.values()].filter((other) => other.id !== account.id && other.phone && other.phone === account.phone).map(({ id }) => id);
      // The account is judged together with the theft that most of its money came from.
      const shares = Object.entries(arrivals.reduce<Record<string, number>>((sums, { byTheft }) => {
        for (const [ref, part] of Object.entries(byTheft)) sums[ref] = (sums[ref] ?? 0) + part;
        return sums;
      }, {})).sort(([, a], [, b]) => b - a);
      const mainTheft = scored.find(({ ref }) => ref === shares[0]?.[0]);
      const own = scoreHolding(account, { arrivals, now, otherVictims: victims.get(account.id) ?? 0, samePhone });
      const likelihood = estimate([...mainTheft?.signals ?? [], ...own]);
      const stolen = holding?.stolen ?? 0;
      const plan = planFreeze(
        { account, stolen, estimate: likelihood, hasPassedMoneyOn: own.some(({ code }) => code === 'FAST_PASS_THROUGH') },
        findRules(documents, { bank: account.bank, action: 'FREEZE', amount: Math.max(1, stolen), at: now, withdrawn }),
        { ...evidence, TRACE: arrivals.map(({ ref }) => ref), ACCOUNT_CHECK: [account.id] },
      );
      return { ...plan, bank: account.bank, type: account.type, stolen, signals: own };
    });
    const uncertain = [
      ...(isComplete ? [] : ['The trace may be incomplete: some accounts could not be opened']),
      ...[...accounts.values()].filter((account) => account.isLimited).map((account) => `${account.bank} isn't connected, so the owner and balance of ${account.id} are unknown`),
      ...[...ordinary].map((id) => `${id} looks like an honest business that was paid, so the money was not followed further`),
    ];
    return { kind: 'THEFT', sourceAccount: source?.id ?? null, callerOwnsSource: claim.callerOwnsSource, thefts: scored, trace, accounts: assessed, uncertain };
  }

  private async investigateRelease(runUid: string, message: MessageReceived, reading: MessageReading, records: Records, now: string): Promise<string> {
    const { caseUid, reason } = await attachToCase(this.db, {
      runUid, messageId: message.id, kind: 'RELEASE', ownerName: message.customer.name, claimedAmount: reading.amount, theftRefs: [],
    });
    await addStep(this.db, caseUid, now, 'MESSAGE', describeAttachment(message, reason), { messageId: message.id, reading });
    const { documents, withdrawn } = await runRules(this.db, this.library, runUid);
    const result: ReleaseInvestigation = { kind: 'RELEASE', freezes: [], uncertain: [...reading.uncertain] };

    // Only the caller's own accounts: nobody else may have a freeze lifted or hear about it.
    const accounts = (await Promise.all(message.customer.accounts.map((id) => records.account(id)))).filter((account) => account !== null);
    for (const account of accounts) {
      for (const freeze of account.freezes.filter(({ status }) => ['ACTIVE', 'STARTING', 'UNDER_REVIEW'].includes(status))) {
        const payment = findFrozenPayment(account, freeze);
        const signals = payment ? scoreRelease(account, payment, message, await isTracedAsStolen(this.db, runUid, payment.ref)) : [];
        const likelihood = payment ? estimate(signals) : 0;
        if (!payment) result.uncertain.push(`No payment in the records explains freeze ${freeze.freeze_id}, so it stays`);
        result.freezes.push({
          freezeId: freeze.freeze_id, accountId: account.id, bank: account.bank, amount: freeze.amount, payment, signals, estimate: likelihood,
          decision: likelihood >= RELEASE_FROM ? 'RELEASE' : 'KEEP',
          rules: findRules(documents, { bank: account.bank, action: 'RELEASE', amount: freeze.amount, at: now, withdrawn }),
        });
      }
    }
    if (!result.freezes.length) result.uncertain.push("No freeze was found on the caller's own accounts");
    await saveInvestigation(this.db, caseUid, now, result, new Map());
    await addStep(this.db, caseUid, now, 'INVESTIGATION', result.freezes.map((freeze) => `${freeze.freezeId}: ${freeze.decision} (estimate ${freeze.estimate})`).join('; ') || 'No freeze found');
    return caseUid;
  }
}

/** A police report counts only when it is about this theft (NB-M03, 1.3). */
function policeReports(files: Map<string, FileReading>, thefts: Payment[]): EvidenceAtHand {
  const total = thefts.reduce((sum, theft) => sum + theft.amount, 0);
  const matching = [...files].filter(([, file]) => file.kind === 'POLICE_REPORT'
    && thefts.some((theft) => file.transferIds.includes(theft.ref)) && (file.amount === null || file.amount === total || thefts.some((theft) => theft.amount === file.amount)));
  return { POLICE_REPORT: matching.map(([id]) => id) };
}

function describeAttachment(message: MessageReceived, reason: string): string {
  const why = { NEW: 'opened this case', SAME_MESSAGE: 'was looked at again', SAME_THEFT: 'reports the same transfer, so it joined this case', SAME_OWNER: 'is about the same owner and loss, so it joined this case' };
  return `${message.id} ${why[reason as keyof typeof why]}`;
}

function summarise({ thefts, trace, accounts }: TheftInvestigation): string {
  if (!thefts.length) return 'No stolen payment could be identified yet';
  const lost = thefts.reduce((sum, theft) => sum + theft.amount, 0);
  const held = trace.holdings.map(({ accountId, stolen }) => `${taka(stolen)} in ${accountId}`).join(', ') || 'nothing left in any account';
  return `${taka(lost)} reported. Now: ${held}; ${taka(trace.cashedOut)} cashed out. ${accounts.filter((account) => account.stolen).map((account) => `${account.accountId}: ${account.decision}`).join(', ')}`;
}
