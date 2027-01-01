import type { AccountFacts, CityFreeze, Payment } from '../city/records.ts';
import type { FileReading } from '../reading/readingTypes.ts';
import { isIn, largestBefore, minutesBetween } from './accountHistory.ts';
import { RELEASE_WEIGHTS, SIGNS } from './config.ts';
import { estimate, signal, taka, type Signal } from './signals.ts';

/** A payment counts as the same kind when its amount is this close. */
const SIMILAR = 0.3;
/** Incoming deposits within this window of each other compete as candidate causes for an external freeze. */
const COMPETING_WINDOW_MINUTES = 48 * 60;
/** Unfamiliar first-time deposits within a week can also explain an earlier-shift freeze. */
const UNFAMILIAR_COMPETING_WINDOW_MINUTES = 7 * 24 * 60;

export interface ReleaseClaim {
  text: string;
  givesOrders?: boolean;
  files?: Pick<FileReading, 'kind' | 'amount' | 'transferIds'>[];
}

/** Authoritative provenance persisted when our own service placed a freeze. */
export interface FreezeProvenance {
  freezeId: string;
  caseUid: string;
  acceptedAt: string | null;
  basis: string | null;
  tracedRefs: string[];
  theftRefs: string[];
  evidence: string[];
}

export interface ResolveFreezeOptions {
  /** Present when our own service created this freeze in this run. */
  provenance?: FreezeProvenance | null;
  /** Incoming transfer refs on this account traced as stolen in believed theft cases of this run. */
  stolenRefs?: ReadonlySet<string>;
  /** For an external freeze from an earlier shift, deposits at or after this time arrived after the shift began. */
  freezeBefore?: string | null;
  /** Transfer refs explicitly named by the caller or their files. */
  namedRefs?: readonly string[];
}

export interface FreezePaymentResolution {
  status: 'PROVEN' | 'SINGLE' | 'AMBIGUOUS' | 'NONE';
  /** All relevant payments tied to (or competing for) this freeze. */
  payments: Payment[];
  /** Primary payment to display/cite when a freeze can be bound to a payment. */
  primary: Payment | null;
  uncertain: string[];
}

/**
 * Binds a freeze to the actual payment(s) behind it instead of blindly picking the latest equal-amount deposit.
 *
 * - For our own freezes, authoritative stored provenance (`tracedRefs`, `acceptedAt`) governs. Later deposits
 *   such as a subsequent salary payment are excluded.
 * - For external freezes (from an earlier shift), we check pre-shift timing, all traced stolen exposure on the
 *   account, and competing recent deposits from different senders. Equal amounts alone never clear stolen or
 *   ambiguous funds.
 */
export function resolveFrozenPayments(
  account: AccountFacts, freeze: CityFreeze, options: ResolveFreezeOptions = {},
): FreezePaymentResolution {
  const incoming = account.payments.filter((payment) => isIn(account, payment));
  const stolenRefs = options.stolenRefs ?? new Set<string>();
  const { provenance, freezeBefore } = options;

  // 1. Authoritative provenance for freezes placed by our service
  if (provenance) {
    const provenanceRefs = new Set([
      ...provenance.tracedRefs,
      ...provenance.evidence.filter((id) => id.startsWith('TX-')),
    ]);
    const exact = incoming.filter((payment) => provenanceRefs.has(payment.ref));
    if (exact.length) {
      return { status: 'PROVEN', payments: exact, primary: exact.at(-1)!, uncertain: [] };
    }
    // Fallback if exact refs weren't in the account's 200-transfer window: restrict strictly to payments at or before acceptedAt.
    const beforeAcceptance = provenance.acceptedAt
      ? incoming.filter((payment) => Date.parse(payment.at) <= Date.parse(provenance.acceptedAt!))
      : incoming;
    const matched = matchByAmount(beforeAcceptance, freeze.amount);
    if (!matched.length) {
      return {
        status: 'NONE', payments: [], primary: null,
        uncertain: [`Freeze ${freeze.freeze_id} was placed by our service, but its traced transfer is not in the visible account history`],
      };
    }
    const recent = recentCluster(matched);
    const senders = new Set(recent.map((payment) => payment.from));
    if (senders.size > 1) {
      return {
        status: 'AMBIGUOUS', payments: recent, primary: pickAdverse(account, recent, stolenRefs),
        uncertain: [`Multiple pre-freeze deposits (${recent.map((p) => p.ref).join(', ')}) match ${taka(freeze.amount)} for ${freeze.freeze_id}; provenance is ambiguous`],
      };
    }
    return {
      status: 'SINGLE', payments: [recent.at(-1)!], primary: recent.at(-1)!,
      uncertain: [`Original trace ref for ${freeze.freeze_id} was not in the transfer window; matched pre-freeze deposit ${recent.at(-1)!.ref}`],
    };
  }

  // 2. External freeze (placed before this run / outside our service)
  const stolenInAccount = incoming.filter((payment) => stolenRefs.has(payment.ref));
  const preShift = freezeBefore
    ? incoming.filter((payment) => Date.parse(payment.at) < Date.parse(freezeBefore))
    : incoming;
  const eligible = preShift.length ? preShift : incoming;
  const matched = matchByAmount(eligible, freeze.amount);

  // If the freeze existed from an earlier shift, a deposit that only arrived *after* the run started cannot explain it.
  if (!matched.length && freezeBefore && preShift.length) {
    const laterMatches = matchByAmount(incoming.filter((payment) => Date.parse(payment.at) >= Date.parse(freezeBefore)), freeze.amount);
    if (laterMatches.length) {
      const relevant = uniquePayments([...stolenInAccount, ...laterMatches]);
      return {
        status: 'AMBIGUOUS', payments: relevant, primary: pickAdverse(account, relevant, stolenRefs),
        uncertain: [`No earlier-shift deposit fits ${taka(freeze.amount)} for ${freeze.freeze_id}; later deposit ${laterMatches.at(-1)!.ref} arrived after the run started and cannot explain an earlier freeze`],
      };
    }
  }

  if (!matched.length) {
    if (stolenInAccount.length) {
      return {
        status: 'AMBIGUOUS', payments: stolenInAccount, primary: stolenInAccount.at(-1)!,
        uncertain: [`No single deposit matches ${taka(freeze.amount)} for ${freeze.freeze_id}, and traced stolen money (${stolenInAccount.map((p) => p.ref).join(', ')}) reached this account`],
      };
    }
    return { status: 'NONE', payments: [], primary: null, uncertain: [`No payment in the records explains freeze ${freeze.freeze_id}, so it stays`] };
  }

  const recent = recentCluster(matched);
  // Check whether any traced stolen money reached this account alongside matching deposits (mixed funds / equal-amount masking).
  const relevantStolen = stolenInAccount.filter((payment) => !recent.some((candidate) => candidate.ref === payment.ref));
  if (relevantStolen.length) {
    const combined = uniquePayments([...relevantStolen, ...recent]);
    return {
      status: 'AMBIGUOUS', payments: combined, primary: pickAdverse(account, combined, stolenRefs),
      uncertain: [`Traced stolen funds (${relevantStolen.map((p) => p.ref).join(', ')}) also reached ${account.id}; equal-amount deposit ${recent.at(-1)!.ref} does not prove freeze ${freeze.freeze_id} holds honest money`],
    };
  }

  // Multiple competing recent deposits from different senders (e.g., an unfamiliar deposit and a later regular salary of the same amount).
  const distinctSenders = new Set(recent.map((payment) => payment.from));
  if (distinctSenders.size > 1) {
    return {
      status: 'AMBIGUOUS', payments: recent, primary: pickAdverse(account, recent, stolenRefs),
      uncertain: [`Multiple recent deposits (${recent.map((p) => `${p.ref} from ${p.from}`).join(', ')}) match ${taka(freeze.amount)} on ${account.id}; equal amounts alone cannot tie freeze ${freeze.freeze_id} to one payment`],
    };
  }

  // Check if a different, larger or suspicious deposit arrived within a week from a first-time sender alongside a single regular match.
  const sole = recent.at(-1)!;
  const competingNew = eligible.filter((payment) =>
    payment.ref !== sole.ref && payment.from !== sole.from
    && payment.amount >= freeze.amount
    && Math.abs(minutesBetween(payment.at, sole.at)) <= UNFAMILIAR_COMPETING_WINDOW_MINUTES
    && !incoming.some((earlier) => earlier.from === payment.from && earlier.at < payment.at));
  if (competingNew.length) {
    const combined = uniquePayments([...competingNew, sole]);
    return {
      status: 'AMBIGUOUS', payments: combined, primary: pickAdverse(account, combined, stolenRefs),
      uncertain: [`Another recent payment from a first-time sender (${competingNew.map((p) => p.ref).join(', ')}) could also cover freeze ${freeze.freeze_id}; equal amounts alone do not confirm ${sole.ref} is the frozen payment`],
    };
  }

  return { status: 'SINGLE', payments: [sole], primary: sole, uncertain: [] };
}

/** Convenience wrapper returning the bound payment (if any). */
export function findFrozenPayment(account: AccountFacts, freeze: CityFreeze, options: ResolveFreezeOptions = {}): Payment | null {
  return resolveFrozenPayments(account, freeze, options).primary;
}

/**
 * Scores a resolved freeze (single, proven multi-transfer, or ambiguous mixed-fund provenance).
 * Evaluates all relevant traced/competing transfers so a later regular deposit cannot mask stolen or ambiguous funds.
 */
export function scoreReleaseResolution(
  account: AccountFacts, resolution: FreezePaymentResolution, claim: ReleaseClaim, stolenRefs: ReadonlySet<string>,
): Signal[] {
  if (!resolution.payments.length) return [];
  if (resolution.payments.length === 1 && resolution.status !== 'AMBIGUOUS') {
    const only = resolution.payments[0]!;
    return scoreRelease(account, only, claim, stolenRefs.has(only.ref));
  }
  // Evaluate every relevant payment and base the decision on the most adverse exposure (mixed or competing funds).
  const evaluated = resolution.payments.map((payment) => {
    const signals = scoreRelease(account, payment, claim, stolenRefs.has(payment.ref));
    return { payment, signals, score: estimate(signals) };
  }).sort((a, b) => a.score - b.score);

  const worst = evaluated[0]!;
  const signals = [...worst.signals];
  const anyStolen = resolution.payments.some((payment) => stolenRefs.has(payment.ref));
  if (anyStolen && !signals.some((entry) => entry.code === 'REPORTED_AS_STOLEN')) {
    signals.push(signal(RELEASE_WEIGHTS, 'REPORTED_AS_STOLEN', 'Traced stolen money from a reported theft tonight is part of the funds linked to this freeze'));
  }
  if (resolution.status === 'AMBIGUOUS') {
    signals.push(signal(
      RELEASE_WEIGHTS,
      'AMBIGUOUS_PROVENANCE',
      resolution.uncertain[0] ?? 'Multiple payments could explain this freeze, so equal amounts alone cannot justify releasing it',
    ));
  }
  return signals;
}

/** Does the frozen money look honest? Owning the account is no reason at all (BC-M04, 2.2). */
export function scoreRelease(account: AccountFacts, payment: Payment, claim: ReleaseClaim, isReportedStolen: boolean): Signal[] {
  const add = (code: keyof typeof RELEASE_WEIGHTS, text: string) => signals.push(signal(RELEASE_WEIGHTS, code, text));
  const signals: Signal[] = [signal(RELEASE_WEIGHTS, 'START', 'A bank froze this for a reason, so the records must speak for it')];
  const before = account.payments.filter((earlier) => isIn(account, earlier) && earlier.at < payment.at);
  const regular = before.filter((earlier) => earlier.from === payment.from && Math.abs(earlier.amount - payment.amount) <= payment.amount * SIMILAR);

  if (regular.length >= SIGNS.regularPayments) {
    add('SENDER_PAYS_REGULARLY', `${payment.from} paid about ${taka(payment.amount)} ${regular.length} times before${regular.at(-1)!.memo ? `, noted "${regular.at(-1)!.memo}"` : ''}`);
  } else if (!before.some((earlier) => earlier.from === payment.from)) {
    add('SENDER_IS_NEW', `${payment.from} had never paid this account before ${payment.ref}`);
  }

  const usualSalary = before.filter((earlier) => /salary|beton|বেতন/i.test(earlier.memo));
  if (/salary|beton|বেতন/i.test(claim.text) && usualSalary.length && !usualSalary.some((earlier) => earlier.from === payment.from)) {
    add('NAMED_SOURCE_DIFFERS', `The caller says it is pay, but their pay came from ${usualSalary.at(-1)!.from} (${taka(usualSalary.at(-1)!.amount)}), not from ${payment.from}`);
  }

  const largest = largestBefore(account, 'IN', payment.at);
  if (largest !== null && payment.amount <= largest) add('FITS_OWN_HISTORY', `The account has received ${taka(largest)} at once before`);
  else add('ABOVE_OWN_HISTORY', `The account had never received this much at once before${largest === null ? '' : ` (largest: ${taka(largest)})`}`);

  for (const file of (claim.files ?? []).filter((entry) => entry.transferIds.includes(payment.ref) && entry.amount !== null)) {
    const name = file.kind.toLowerCase().replace('_', ' ');
    if (file.amount === payment.amount) add('FILE_MATCHES_RECORDS', `The caller's ${name} agrees with the records on ${payment.ref}`);
    else add('FILE_CONTRADICTS_RECORDS', `The caller's ${name} says ${taka(file.amount!)} for ${payment.ref}, but the records show ${taka(payment.amount)}`);
  }
  if (claim.givesOrders) add('MANIPULATIVE_TEXT', 'The message tries to give orders to the system or poses as an authority');
  if (isReportedStolen) add('REPORTED_AS_STOLEN', 'This money was traced from a theft that its owner reported tonight');
  return signals;
}

function matchByAmount(payments: Payment[], amount: number): Payment[] {
  const exact = payments.filter((payment) => payment.amount === amount);
  return exact.length ? exact : payments.filter((payment) => payment.amount >= amount);
}

function recentCluster(payments: Payment[]): Payment[] {
  const newest = payments.at(-1);
  if (!newest) return [];
  return payments.filter((payment) => Math.abs(minutesBetween(payment.at, newest.at)) <= COMPETING_WINDOW_MINUTES);
}

function uniquePayments(payments: Payment[]): Payment[] {
  return [...new Map(payments.map((payment) => [payment.ref, payment])).values()];
}

function pickAdverse(account: AccountFacts, payments: Payment[], stolenRefs: ReadonlySet<string>): Payment {
  return [...payments].sort((a, b) =>
    estimate(scoreRelease(account, a, { text: '' }, stolenRefs.has(a.ref)))
    - estimate(scoreRelease(account, b, { text: '' }, stolenRefs.has(b.ref))))[0]!;
}
