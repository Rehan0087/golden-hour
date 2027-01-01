import { findAccountIds, findAmounts, findBareNumbers, findTransferIds } from '../reading/extract.ts';

/** Below this, a number is a time, date or count, which the model may write in another form. */
const SMALLEST_CHECKED = 1_000;
const YEARS = [2026, 2027];

/** Lists ids and amounts in a text that the facts don't contain. The LLM writes the words; it may not add facts. */
export function inventedFacts(text: string, facts: string): string[] {
  const ids = (from: string) => [...findTransferIds(from), ...findAccountIds(from)];
  const numbers = (from: string) => [...findAmounts(from), ...findBareNumbers(from)];
  const knownIds = new Set(ids(facts));
  const knownNumbers = new Set([...numbers(facts), ...YEARS]);
  return [
    ...ids(text).filter((id) => !knownIds.has(id)),
    ...numbers(text).filter((number) => number >= SMALLEST_CHECKED && !knownNumbers.has(number)).map(String),
  ];
}
