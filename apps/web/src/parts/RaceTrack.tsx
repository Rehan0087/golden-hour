import type { CaseView } from '../api.ts';
import { clock, minutesBetween, taka } from '../format.ts';

interface Mark {
  at: string;
  kind: string;
  label: string;
}

const WIDTH = 1000, LEFT = 20, RIGHT = 150, ROW = 20;
const LABEL_WIDTH = 6.6;

/** One clock, two lanes: what the money did, and what we did. It shows who got there first. */
export function RaceTrack({ view }: { view: CaseView }) {
  const money: Mark[] = group(view.track.money.map((move) => ({ at: move.at, kind: move.kind, label: move.kind === 'CASH' ? `${taka(move.amount)} taken as cash` : `${taka(move.amount)} to ${move.to}` })));
  const ours: Mark[] = group(view.track.ours.map((step) => ({ at: step.at, kind: step.kind, label: step.text })));
  const times = [...money, ...ours].map((mark) => mark.at).sort((a, b) => Date.parse(a) - Date.parse(b));
  if (times.length < 2) return null;
  const start = times[0]!, length = Math.max(5, minutesBetween(start, times.at(-1)!));
  const x = (at: string) => LEFT + (minutesBetween(start, at) / length) * (WIDTH - LEFT - RIGHT);
  const ticks = Array.from({ length: 6 }, (_, index) => new Date(Date.parse(start) + 6 * 3_600_000 + (index / 5) * length * 60_000).toISOString());
  const above = stagger(money, x), below = stagger(ours, x);
  const top = 30 + Math.max(0, ...above) * ROW, LANE = { money: top, ours: top + 52 };
  const height = LANE.ours + 36 + Math.max(0, ...below) * ROW;

  return (
    <figure className="race">
      <div className="race-scroll" tabIndex={0} role="img" aria-label={`Timeline. Money: ${money.map((mark) => `${clock(mark.at)} ${mark.label}`).join('; ')}. Service: ${ours.map((mark) => `${clock(mark.at)} ${mark.label}`).join('; ')}`}>
        <svg viewBox={`0 0 ${WIDTH} ${height}`}>
          {ticks.map((tick, index) => { const at = LEFT + (index / 5) * (WIDTH - LEFT - RIGHT); return <g key={tick}><line x1={at} x2={at} y1={LANE.money} y2={LANE.ours} className="race-tick" /><text x={at} y={(LANE.money + LANE.ours) / 2 + 4} className="race-time">{clock(tick)}</text></g>; })}
          <line x1={LEFT} x2={WIDTH - RIGHT} y1={LANE.money} y2={LANE.money} className="lane money" />
          <line x1={LEFT} x2={WIDTH - RIGHT} y1={LANE.ours} y2={LANE.ours} className="lane ours" />
          {money.map((mark, index) => <Point key={`m${index}`} x={x(mark.at)} y={LANE.money} textY={LANE.money - 16 - above[index]! * ROW} mark={mark} lane="money" />)}
          {ours.map((mark, index) => <Point key={`o${index}`} x={x(mark.at)} y={LANE.ours} textY={LANE.ours + 24 + below[index]! * ROW} mark={mark} lane="ours" />)}
        </svg>
      </div>
      <figcaption><span className="key money" />The money <span className="key ours" />Golden Hour</figcaption>
    </figure>
  );
}

function Point({ x, y, textY, mark, lane }: { x: number; y: number; textY: number; mark: Mark; lane: string }) {
  const isUp = textY < y;
  return (
    <g className={`mark ${lane} ${mark.kind.toLowerCase()}`}>
      <line x1={x} x2={x} y1={y} y2={isUp ? textY + 4 : textY - 12} />
      <circle cx={x} cy={y} r={mark.kind === 'FROZEN' || mark.kind === 'CASH' ? 9 : 6} />
      <text x={x + 5} y={textY}>{mark.label}</text>
    </g>
  );
}

/** Marks of one kind in the same minute become one, so that a split theft stays readable. */
function group(marks: Mark[]): Mark[] {
  const groups = Map.groupBy(marks, (mark) => `${mark.kind} ${clock(mark.at)} ${mark.label}`);
  return [...groups.values()].map((same) => ({ ...same[0]!, label: same.length > 1 ? `${same[0]!.label} (${same.length} times)` : same[0]!.label }));
}

/**
 * Gives each label the nearest free row, so that labels close in time don't cover each other.
 * It goes from the last mark to the first: then no label's line has to cross another label.
 */
function stagger(marks: Mark[], x: (at: string) => number): number[] {
  const rowStarts: number[] = [];
  const rows = [...marks].reverse().map((mark) => {
    const from = x(mark.at), to = from + 14 + mark.label.length * LABEL_WIDTH;
    const lowest = rowStarts.findLastIndex((start) => start < to) + 1;
    rowStarts[lowest] = from;
    rowStarts.length = lowest + 1;
    return lowest;
  });
  return rows.reverse();
}
