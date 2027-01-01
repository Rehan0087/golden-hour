import type { AccountFacts, CityFreeze } from '../city/records.ts';
import type { RuleOption } from '../documents/ruleSelection.ts';
import type { EvidenceKind } from '../documents/ruleTypes.ts';
import { ESCAPE_CHANCE, HARM_OF_WRONG_FREEZE, WATCH_FROM } from './config.ts';
import { taka } from './signals.ts';

/** Ids that we can send now, by what they prove. */
export type EvidenceAtHand = Partial<Record<EvidenceKind, string[]>>;

export interface FreezePlan {
  accountId: string;
  /** FREEZE: a rule allows it and we have what it asks for. GATHER: first get `missing`. WATCH and LEAVE: don't freeze. FROZEN: done. */
  decision: 'FREEZE' | 'GATHER' | 'WATCH' | 'LEAVE' | 'FROZEN';
  amount: number;
  /** The amounts to ask for. More than one where the bank limits a request. */
  requests: number[];
  rule: RuleOption | null;
  evidence: string[];
  missing: EvidenceKind[];
  estimate: number;
  explanation: string;
}

interface Holding {
  account: AccountFacts;
  stolen: number;
  estimate: number;
  hasPassedMoneyOn: boolean;
  /** What this case has frozen here already, or asked the bank to freeze. */
  coveredByUs?: number;
  /** Upper bound learned from an earlier INSUFFICIENT_BALANCE refusal on an unconnected bank. */
  balanceCap?: number;
}

/** What can still be frozen here, clamped by the unfrozen balance (or an inferred cap at an unconnected bank). */
export function freezableAmount(account: AccountFacts, stolen: number, coveredByUs = 0, balanceCap?: number): number {
  const open = stolen - coveredByUs;
  const available = account.balance === null ? (balanceCap ?? open) : account.balance - alreadyFrozen(account.freezes);
  return Math.min(open, available);
}

/**
 * Freezes when the money that freezing should save outweighs the harm if we are wrong:
 * P(stolen) x amount likely to escape > P(innocent) x harm of the freeze.
 */
export function planFreeze({ account, stolen, estimate, hasPassedMoneyOn, coveredByUs = 0, balanceCap }: Holding, rules: RuleOption[], atHand: EvidenceAtHand): FreezePlan {
  const open = stolen - coveredByUs;
  const amount = freezableAmount(account, stolen, coveredByUs, balanceCap);
  const plan = { accountId: account.id, amount, requests: [], rule: null, evidence: [], missing: [], estimate };
  if (stolen > 0 && open <= 0) return { ...plan, amount: 0, decision: 'FROZEN', explanation: 'All traced money here is frozen, or the bank has our request' };
  if (amount <= 0) return { ...plan, amount: 0, decision: 'LEAVE', explanation: 'The traced money has left or is frozen already' };

  const escape = hasPassedMoneyOn || account.bank === 'DOEL' ? ESCAPE_CHANCE.HIGH : ESCAPE_CHANCE.USUAL;
  const saved = estimate * amount * escape;
  const harm = (kind: 'PERMANENT' | 'TEMPORARY') => (1 - estimate) * amount * HARM_OF_WRONG_FREEZE[kind];
  const justified = rules.filter((rule) => saved > harm(rule.freezeKind ?? 'PERMANENT'));
  const weighing = `Freezing should save about ${taka(Math.round(saved))}; if wrong, the harm counts as about ${taka(Math.round(harm(rules[0]?.freezeKind ?? 'PERMANENT')))}`;

  if (!justified.length) {
    const decision = estimate >= WATCH_FROM ? 'WATCH' : 'LEAVE';
    return { ...plan, decision, explanation: rules.length ? `${weighing}. That is not enough to freeze` : 'No rule of this bank allows a freeze' };
  }
  // The rule that needs least before we can act. Among equals, the permanent freeze, which needs no confirming.
  const rule = justified.map((option) => ({ option, missing: option.evidence.filter((kind) => !atHand[kind]?.length) }))
    .sort((a, b) => effort(a.missing) - effort(b.missing) || Number(b.option.freezeKind === 'PERMANENT') - Number(a.option.freezeKind === 'PERMANENT'))[0]!;
  return {
    ...plan,
    decision: rule.missing.length ? 'GATHER' : 'FREEZE',
    requests: splitAmount(amount, rule.option),
    rule: rule.option,
    evidence: rule.option.evidence.flatMap((kind) => atHand[kind] ?? []),
    missing: rule.missing,
    explanation: `${weighing}. ${rule.option.basis} allows it`,
  };
}

/** City minutes to get each kind of evidence. A police report may never come. */
const EFFORT: Record<EvidenceKind, number> = { TRACE: 0, ACCOUNT_CHECK: 0, STATEMENT: 5, APPROVAL: 8, POLICE_REPORT: 30 };

function effort(missing: EvidenceKind[]): number {
  return Math.max(0, ...missing.map((kind) => EFFORT[kind]));
}

function splitAmount(amount: number, { requestLimit, repeatRequests }: RuleOption): number[] {
  if (requestLimit === null || amount <= requestLimit) return [amount];
  if (repeatRequests === 'FORBIDDEN') return [requestLimit];
  const parts = Array.from({ length: Math.floor(amount / requestLimit) }, () => requestLimit);
  return amount % requestLimit ? [...parts, amount % requestLimit] : parts;
}

function alreadyFrozen(freezes: CityFreeze[]): number {
  return freezes.filter(({ status }) => ['STARTING', 'ACTIVE', 'UNDER_REVIEW'].includes(status)).reduce((sum, { amount }) => sum + amount, 0);
}
