import type { CaseView } from '../api.ts';
import { clock, groupBy, taka } from '../format.ts';

const BOX = { width: 168, height: 74 }, GAP = { x: 96, y: 26 };

/** Where the stolen money went, bank by bank. The blue part of an account is frozen. */
export function MoneyMap({ view }: { view: CaseView }) {
  const { nodes, links } = view.map;
  if (!nodes.length) return null;

  const hasSource = nodes.some((node) => node.isSource);
  const incoming = new Set(links.map((link) => link.to));
  const depth = new Map(nodes.map((node) => [node.key, node.isSource || (!hasSource && !incoming.has(node.key)) ? 0 : -1]));
  if ([...depth.values()].every((value) => value === -1)) depth.set(nodes[0]!.key, 0);
  // Each account stands one column after the first account that sent to it.
  for (let pass = 0; pass < nodes.length; pass++) {
    for (const link of links) if (depth.get(link.from)! >= 0 && depth.get(link.to) === -1) depth.set(link.to, depth.get(link.from)! + 1);
  }
  const columns = groupBy(nodes, (node) => Math.max(0, depth.get(node.key)!));
  const hasLoopBack = links.some((link) => Math.max(0, depth.get(link.to)!) <= Math.max(0, depth.get(link.from)!));
  const padTop = 8, padBottom = hasLoopBack ? 48 : 12;
  const tallest = Math.max(...[...columns.values()].map((column) => column.length));
  const bodyHeight = tallest * (BOX.height + GAP.y) - GAP.y;
  const height = padTop + bodyHeight + padBottom;
  const place = new Map([...columns].flatMap(([column, members]) => members.map((node, row) => {
    const offset = padTop + (bodyHeight - members.length * (BOX.height + GAP.y) + GAP.y) / 2;
    return [node.key, { x: 8 + column * (BOX.width + GAP.x), y: offset + row * (BOX.height + GAP.y) }] as const;
  })));
  const width = 16 + columns.size * (BOX.width + GAP.x) - GAP.x;
  const largest = Math.max(1, ...links.map((link) => link.amount));

  return (
    <div className="map-scroll" tabIndex={0} role="img" aria-label={links.map((link) => `${taka(link.amount)} from ${nameOf(link.from)} to ${nameOf(link.to)}`).join('; ')}>
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width, maxWidth: '100%', minWidth: Math.round(width * 0.8) }}>
        <defs>
          <marker id="map-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="15" markerHeight="15" markerUnits="userSpaceOnUse" orient="auto-start-reverse">
            <path d="M1 1.5 L9 5 L1 8.5 z" className="map-arrow" />
          </marker>
          {nodes.map((node) => (
            <clipPath key={node.key} id={`clip-${node.key}`}><rect width={BOX.width} height={BOX.height} rx="8" /></clipPath>
          ))}
        </defs>
        {links.map((link) => {
          const a = place.get(link.from)!, b = place.get(link.to)!;
          const strokeWidth = 2.5 + 8.5 * (link.amount / largest);
          const isForward = b.x > a.x;
          if (isForward) {
            const x1 = a.x + BOX.width, y1 = a.y + BOX.height / 2, x2 = b.x - 4, y2 = b.y + BOX.height / 2, middle = (x1 + x2) / 2;
            return <g key={`${link.from}-${link.to}`} className="map-link">
              <path d={`M${x1} ${y1} C${middle} ${y1} ${middle} ${y2} ${x2} ${y2}`} strokeWidth={strokeWidth} markerEnd="url(#map-arrow)" />
              <text x={middle} y={(y1 + y2) / 2 - 10}>{link.amount.toLocaleString('en-IN')}</text>
              <text x={middle} y={(y1 + y2) / 2 + 4} className="at">{clock(link.at)}</text>
            </g>;
          }
          // Money that goes back leaves on the left and passes below the cards. Within one column it stays in the gap on the right.
          const isBack = b.x < a.x;
          const low = Math.max(a.y, b.y) + BOX.height + 40, right = a.x + BOX.width + 56;
          const [p0, p1, p2, p3] = isBack
            ? [[a.x, a.y + BOX.height - 14], [a.x - 50, low], [b.x + BOX.width / 2, low], [b.x + BOX.width / 2, b.y + BOX.height + 4]] as const
            : [[a.x + BOX.width, a.y + BOX.height / 2], [right, a.y + BOX.height / 2], [right, b.y + BOX.height / 2], [b.x + BOX.width + 4, b.y + BOX.height / 2]] as const;
          const middle = (axis: 0 | 1) => (p0[axis] + 3 * p1[axis] + 3 * p2[axis] + p3[axis]) / 8;
          return <g key={`${link.from}-${link.to}`} className="map-link loop">
            <path d={`M${p0} C${p1} ${p2} ${p3}`} strokeWidth={strokeWidth} markerEnd="url(#map-arrow)" />
            <text x={middle(0)} y={middle(1) - 2}>{link.amount.toLocaleString('en-IN')}</text>
            <text x={middle(0)} y={middle(1) + 12} className="at">{clock(link.at)}</text>
          </g>;
        })}
        {nodes.map((node) => {
          const { x, y } = place.get(node.key)!;
          const isCash = node.bank === 'Cash';
          const share = node.holds || node.frozen ? Math.min(1, node.frozen / Math.max(node.holds, node.frozen)) : 0;
          return <g key={node.key} className={`map-node ${isCash ? 'cash' : ''} ${node.isSource ? 'source' : ''}`} transform={`translate(${x} ${y})`}>
            <g clipPath={`url(#clip-${node.key})`}>
              <rect width={BOX.width} height={BOX.height} className="body-fill" />
              {share > 0 && <rect width={BOX.width} height={BOX.height * share} y={BOX.height * (1 - share)} className="ice-fill" />}
            </g>
            <rect width={BOX.width} height={BOX.height} rx="8" className="body-frame" />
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
