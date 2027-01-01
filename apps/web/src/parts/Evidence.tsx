import type { CaseView } from '../api.ts';

type Signals = CaseView['accounts'][number]['signals'];

/** Reasons as weights on a scale: against on the left, for on the right. */
export function Evidence({ signals, claim }: { signals: Signals; claim: string }) {
  const shown = signals.filter((signal) => signal.code !== 'START').sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  if (!shown.length) return <p className="empty">No reasons were recorded.</p>;
  return (
    <table className="evidence">
      <caption>Does the evidence say that {claim}?</caption>
      <thead><tr><th>Against</th><th>For</th><th>Reason</th></tr></thead>
      <tbody>{shown.map((signal) => {
        const size = `${Math.min(100, Math.abs(signal.weight) * 25)}%`;
        return (
          <tr key={signal.code + signal.text} className={signal.code === 'OFFICER_CORRECTION' ? 'from-officer' : ''}>
            <td className="against">{signal.weight < 0 && <i style={{ width: size }}><span className="sr">{signal.weight}</span></i>}</td>
            <td className="for">{signal.weight > 0 && <i style={{ width: size }}><span className="sr">+{signal.weight}</span></i>}</td>
            <td>{signal.text}</td>
          </tr>);
      })}</tbody>
    </table>
  );
}

export function Estimate({ value, meaning }: { value: number; meaning: string }) {
  return (
    <div className="estimate">
      <div className="estimate-bar" aria-hidden="true"><i style={{ left: `${value * 100}%` }} /></div>
      <p><b>{value.toFixed(2)}</b> is our estimate that {meaning}. It is a judgement, not a measured probability.</p>
    </div>
  );
}
