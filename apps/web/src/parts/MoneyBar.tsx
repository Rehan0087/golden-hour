import type { CaseView } from '../api.ts';
import { taka } from '../format.ts';

/** Where every stolen Taka is now. Each part has its own pattern and label, so colour is never the only sign. */
export function MoneyBar({ view }: { view: CaseView }) {
  if (view.kind !== 'THEFT' || !view.lost || view.outcome === 'REJECTED') return null;
  const cashKeys = new Set(view.map.nodes.filter((node) => node.bank === 'Cash').map((node) => node.key));
  const frozen = Math.min(view.frozen, view.lost);
  const cash = Math.min(view.map.links.filter((link) => cashKeys.has(link.to)).reduce((sum, link) => sum + link.amount, 0), view.lost - frozen);
  const rest = view.lost - frozen - cash;
  // In an open case, money with a freeze request at the bank is not loose any more, but not frozen yet either.
  const loose = view.status === 'OPEN' ? Math.min(view.atRisk, rest) : rest;
  const parts = [
    { kind: 'frozen', label: 'Frozen', amount: frozen },
    { kind: 'pending', label: 'Freeze on its way', amount: rest - loose },
    { kind: 'loose', label: view.status === 'OPEN' ? 'Can still get away' : 'Not secured', amount: loose },
    { kind: 'cash', label: 'Taken as cash', amount: cash },
  ].filter((part) => part.amount > 0);
  return (
    <div className="money-bar">
      <div className="money-bar-track" role="img" aria-label={parts.map((part) => `${part.label}: ${taka(part.amount)}`).join(', ')}>
        {parts.map((part) => <i key={part.kind} className={part.kind} style={{ flexGrow: part.amount }} />)}
      </div>
      <ul aria-hidden="true">{parts.map((part) => <li key={part.kind}><span className={`swatch ${part.kind}`} />{part.label} <b>{taka(part.amount)}</b></li>)}</ul>
    </div>
  );
}

/** The same idea in one small line, for lists. */
export function FrozenShare({ frozen, lost }: { frozen: number; lost: number }) {
  if (!lost) return null;
  return <span className="share" aria-hidden="true"><i style={{ width: `${Math.min(100, (frozen / lost) * 100)}%` }} /></span>;
}
