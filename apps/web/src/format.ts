export const taka = (amount: number) => `${amount.toLocaleString('en-IN')} Tk`;
/** City times are written with their own offset, so the clock part can be read as it is. */
export const clock = (at: string) => at.slice(11, 16);
export const usd = (cost: number) => (cost === 0 ? '$0' : cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`);
export const dateTime = (at: string) => new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
export const minutesBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 60_000;

/** Turns a code such as WRONG_CHANNEL into words. Sentences stay as they are. */
export const words = (code: string) => (/^[A-Z][A-Z_]+$/.test(code) ? code.charAt(0) + code.slice(1).toLowerCase().replaceAll('_', ' ') : code);
/** Map.groupBy, for browsers that don't have it yet. */
export function groupBy<K, V>(items: V[], keyOf: (item: V) => K): Map<K, V[]> {
  const groups = new Map<K, V[]>();
  for (const item of items) groups.set(keyOf(item), [...(groups.get(keyOf(item)) ?? []), item]);
  return groups;
}

export const OUTCOMES: Record<string, string> = {
  RECOVERED: 'All money frozen', PARTIAL: 'Part of the money frozen', LOST: 'Money not secured', REJECTED: 'Not a theft',
  RELEASED: 'Freeze lifted', RELEASE_REFUSED: 'Freeze kept', DUPLICATE: 'Covered by another case',
};
export const DECISIONS: Record<string, string> = {
  FREEZE: 'Freeze it', GATHER: 'Collect what the rule needs', WATCH: 'Watch it', LEAVE: 'Leave it alone', FROZEN: 'Frozen', RELEASE: 'Lift the freeze', KEEP: 'Keep it frozen',
};
