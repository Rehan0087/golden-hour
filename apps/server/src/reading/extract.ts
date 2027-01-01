/** Plain-code extraction: fast, free, and it never invents anything. */

const BANGLA_ZERO = '০'.charCodeAt(0);
const UNITS: Record<string, number> = {
  k: 1_000, hajar: 1_000, hazar: 1_000, thousand: 1_000, 'হাজার': 1_000,
  lakh: 100_000, lac: 100_000, lakhs: 100_000, 'লাখ': 100_000, 'লক্ষ': 100_000,
};
const UNIT = Object.keys(UNITS).join('|');
const CURRENCY = 'taka|tk|bdt|টাকা|৳';
const AMOUNT = new RegExp(
  `(?<![\\w.-])(?:(${CURRENCY})\\.?\\s*)?(\\d[\\d,]*(?:\\.\\d+)?)\\s*(?:(${UNIT})(?![a-z]))?(?:\\s*(${CURRENCY})(?![a-z]))?`, 'giu');

export function toLatinDigits(text: string): string {
  return text.replace(/[০-৯]/g, (digit) => String(digit.charCodeAt(0) - BANGLA_ZERO));
}

export function findTransferIds(text: string): string[] {
  return findIds(text, /\bTX[-\s]?(\d{4,})\b/gi, () => 'TX');
}

export function findAccountIds(text: string): string[] {
  return findIds(text, /\b(BC|DW|NB|OH|SK)[-\s]?(\d{4})\b/gi, (match) => match[1]!.toUpperCase());
}

function findIds(text: string, pattern: RegExp, prefix: (match: RegExpMatchArray) => string): string[] {
  const ids = [...toLatinDigits(text).matchAll(pattern)].map((match) => `${prefix(match)}-${match.at(-1)}`);
  return [...new Set(ids)];
}

/** Numbers without any unit, such as 85000. They may be anything, so they can only back up an amount found elsewhere. */
export function findBareNumbers(text: string): number[] {
  return [...withoutIds(text).matchAll(/(?<![\d,.])\d+(?![\d,]*\d)/g)].map(([digits]) => Number(digits));
}

function withoutIds(text: string): string {
  return toLatinDigits(text).replace(/\b(?:TX|BC|DW|NB|OH|SK)[-\s]?\d+\b/gi, ' ');
}

/** Amounts of money in whole Taka. A bare number counts only with a unit or currency, or with a thousands comma. */
export function findAmounts(text: string): number[] {
  const plain = withoutIds(text);
  const amounts: number[] = [];
  let previousEnd = -1;
  let previousUnit = 0;
  for (const match of plain.matchAll(AMOUNT)) {
    const [whole, before, digits, unitName, after] = match;
    const unit = UNITS[unitName?.toLowerCase() ?? ''] ?? 1;
    const isMoney = Boolean(before || after || unitName || /\d,\d/.test(digits!));
    if (!isMoney) continue;
    const value = Math.round(Number(digits!.replaceAll(',', '')) * unit);
    // "1 lakh 30 hajar" is one amount.
    const continues = previousUnit > unit && plain.slice(previousEnd, match.index).trim() === '';
    if (continues) amounts[amounts.length - 1]! += value;
    else amounts.push(value);
    previousEnd = match.index + whole.length;
    previousUnit = after ? 0 : unit;
  }
  return [...new Set(amounts.filter((amount) => amount > 0))];
}
