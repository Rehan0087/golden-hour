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
  const nightRule = inForce.filter(({ doc }) => doc.reading.nightChannel !== null).sort(byPriority)[0]?.doc.reading.nightChannel ?? null;
  const night = Boolean(nightRule && isWithin(clock(query.at), nightRule));

  const options: RuleOption[] = [];
  for (const kind of ['PERMANENT', 'TEMPORARY', null] as const) {
    const isWanted = (rule: Rule) => rule.action === query.action
      && (rule.action === 'FREEZE' ? rule.freezeKind ?? 'PERMANENT' : null) === kind
      && appliesTo(rule, query.amount);
    const winner = inForce.filter(({ doc }) => doc.reading.rules.some(isWanted)).sort(byPriority)[0]?.doc;
    for (const rule of winner?.reading.rules.filter(isWanted) ?? []) {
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

interface RankedDocument {
  doc: RuleDocument;
  order: number;
}

function documentsInForce(documents: RuleDocument[], { bank, at, withdrawn = new Set() }: RuleQuery): RankedDocument[] {
  const today = at.slice(0, 10);
  const started = documents.map((doc, order) => ({ doc, order }))
    .filter(({ doc }) => doc.issuer === bank && doc.effective <= today);
  // Also counts what a withdrawn document had replaced: withdrawing it doesn't bring the older one back.
  const replaced = new Set(started.map(({ doc }) => doc.replaces));
  return started.filter(({ doc }) => !replaced.has(doc.id) && !withdrawn.has(doc.id));
}

function byPriority(a: RankedDocument, b: RankedDocument): number {
  return Number(isCircular(b.doc)) - Number(isCircular(a.doc))
    || b.doc.effective.localeCompare(a.doc.effective)
    || b.order - a.order;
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
