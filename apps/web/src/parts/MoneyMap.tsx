import type { CaseView } from '../api.ts';
import { clock, taka } from '../format.ts';

const BOX = { width: 168, height: 74 }, GAP = { x: 92, y: 24 };

/** Where the stolen money went, bank by bank. The blue part of an account is frozen. */
export function MoneyMap({ view }: { view: CaseView }) {
  const { nodes, links } = view.map;
  if (!nodes.length) return null;
  const depth = new Map(nodes.map((node) => [node.key, node.isSource ? 0 : -1]));
  // Each account stands one column after the first account that sent to it.
  for (let pass = 0; pass < nodes.length; pass++) {
    for (const link of links) if (depth.get(link.from)! >= 0 && depth.get(link.to) === -1) depth.set(link.to, depth.get(link.from)! + 1);
  }
  const columns = Map.groupBy(nodes, (node) => Math.max(0, depth.get(node.key)!));
  const tallest = Math.max(...[...columns.values()].map((column) => column.length));
  const height = tallest * (BOX.height + GAP.y) - GAP.y + 8;
  const place = new Map([...columns].flatMap(([column, members]) => members.map((node, row) => {
    const offset = (height - members.length * (BOX.height + GAP.y) + GAP.y) / 2;
    return [node.key, { x: 4 + column * (BOX.width + GAP.x), y: offset + row * (BOX.height + GAP.y) }] as const;
  })));
  const width = 8 + columns.size * (BOX.width + GAP.x) - GAP.x;
  const largest = Math.max(...links.map((link) => link.amount));

  return (
    <div className="map-scroll" tabIndex={0} role="img" aria-label={links.map((link) => `${taka(link.amount)} from ${nameOf(link.from)} to ${nameOf(link.to)}`).join('; ')}>
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width, maxWidth: width > 900 ? 'none' : '100%' }}>
        {links.map((link) => {
          const a = place.get(link.from)!, b = place.get(link.to)!;
          const x1 = a.x + BOX.width, y1 = a.y + BOX.height / 2, x2 = b.x, y2 = b.y + BOX.height / 2, middle = (x1 + x2) / 2;
          return <g key={`${link.from}${link.to}`} className="map-link">
            <path d={`M${x1} ${y1} C${middle} ${y1} ${middle} ${y2} ${x2} ${y2}`} strokeWidth={3 + 11 * (link.amount / largest)} />
            <text x={middle} y={(y1 + y2) / 2 - 10}>{link.amount.toLocaleString('en-IN')}</text><text x={middle} y={(y1 + y2) / 2 + 4} className="at">{clock(link.at)}</text>
          </g>;
        })}
        {nodes.map((node) => {
          const { x, y } = place.get(node.key)!;
          const isCash = node.bank === 'Cash';
          const share = node.holds || node.frozen ? Math.min(1, node.frozen / Math.max(node.holds, node.frozen)) : 0;
          return <g key={node.key} className={`map-node ${isCash ? 'cash' : ''} ${node.isSource ? 'source' : ''}`} transform={`translate(${x} ${y})`}>
            <rect width={BOX.width} height={BOX.height} rx="8" className="body" />
            {share > 0 && <rect width={BOX.width} height={BOX.height * share} y={BOX.height * (1 - share)} rx="8" className="ice-fill" />}
            <text x="12" y="22" className="bank">{isCash ? node.label : node.bank}</text>
            {!isCash && <text x="12" y="41" className="id">{node.label}</text>}
            {!isCash && <text x="12" y="61" className="state">{node.isSource ? "Victim's account" : node.frozen ? `${taka(node.frozen)} frozen` : node.holds ? `${taka(node.holds)} not frozen` : 'Passed it all on'}</text>}
          </g>;
        })}
      </svg>
    </div>
  );

  function nameOf(key: string) {
    const node = nodes.find((entry) => entry.key === key)!;
    return `${node.label} at ${node.bank}`;
  }
}
