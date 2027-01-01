import type { EvidenceKind, Rule, RuleDocument } from './ruleTypes.ts';

export interface RuleOption {
  /** The document id to send as `basis`. */
  basis: string;
  freezeKind: 'PERMANENT' | 'TEMPORARY' | null;
  evidence: EvidenceKind[];
  requestLimit: number | null;
  repeatRequests: Rule['repeatRequests'];
  durationMinutes: number | null;
  channel: 'NIGHT' | null;
  quote: string;
}

export interface RuleQuery {
  bank: string;
  action: Rule['action'];
  amount: number;
  /** City time, such as 2027-01-01T23:10:00+06:00. */
  at: string;
  /** Documents withdrawn in this run. */
  withdrawn?: ReadonlySet<string>;
}

/**
 * Finds the rules that allow an action, following City Notice 1 (CN-01):
 * only the bank itself makes rules for its accounts, a document counts from its effective date,
 * a circular wins over a manual, and otherwise the later document wins.
 *
 * A temporary and a permanent freeze are different tools, so a bank can offer both.
 */
export function findRules(documents: RuleDocument[], query: RuleQuery): RuleOption[] {
  const inForce = documentsInForce(documents, query);
  const night = inForce.some(({ reading }) => reading.nightChannel && isWithin(clock(query.at), reading.nightChannel));

  const options: RuleOption[] = [];
  for (const kind of ['PERMANENT', 'TEMPORARY', null] as const) {
    const isWanted = (rule: Rule) => rule.action === query.action && (rule.action === 'FREEZE' ? rule.freezeKind ?? 'PERMANENT' : null) === kind;
    const winner = inForce.filter(({ reading }) => reading.rules.some(isWanted)).sort(byPriority)[0];
    for (const rule of winner?.reading.rules.filter(isWanted) ?? []) {
      if (!appliesTo(rule, query.amount)) continue;
      const needsApproval = rule.approvalAbove !== null && query.amount > rule.approvalAbove;
      options.push({
        basis: winner!.id,
        freezeKind: kind,
        evidence: needsApproval ? [...rule.evidence, 'APPROVAL'] : rule.evidence,
        requestLimit: rule.requestLimit,
        repeatRequests: rule.repeatRequests,
        durationMinutes: rule.durationMinutes,
        channel: night && query.action === 'FREEZE' ? 'NIGHT' : null,
        quote: rule.quote,
      });
    }
  }
  return options;
}

function documentsInForce(documents: RuleDocument[], { bank, at, withdrawn = new Set() }: RuleQuery): RuleDocument[] {
  const today = at.slice(0, 10);
  const started = documents.filter((doc) => doc.issuer === bank && doc.effective <= today && !withdrawn.has(doc.id));
  const replaced = new Set(started.map((doc) => doc.replaces));
  return started.filter((doc) => !replaced.has(doc.id));
}

function byPriority(a: RuleDocument, b: RuleDocument): number {
  return Number(isCircular(b)) - Number(isCircular(a)) || b.effective.localeCompare(a.effective);
}

function isCircular({ title }: RuleDocument): boolean {
  return /circular|সার্কুলার/i.test(title);
}

function appliesTo(rule: Rule, amount: number): boolean {
  return amount > (rule.amountAbove ?? 0) && amount <= (rule.amountUpTo ?? Infinity);
}

function clock(at: string): string {
  return at.slice(11, 16);
}

/** Works across midnight too, such as 23:30 to 06:00. The end is not included. */
function isWithin(time: string, { from, until }: { from: string; until: string }): boolean {
  return from <= until ? time >= from && time < until : time >= from || time < until;
}
