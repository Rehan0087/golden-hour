/** US dollars per million tokens, from OpenAI's price list on 1 January 2027. Cached input is cheaper, so real costs can be lower. */
const PRICES: Record<string, { input: number; output: number }> = {
  'gpt-6-luna': { input: 0.1, output: 0.5 },
  'gpt-6.1-terra': { input: 1, output: 5 },
  'gpt-6.2-sol': { input: 2, output: 10 },
  'gpt-6.3-astra': { input: 8, output: 40 },
};

/** An unknown model is priced like the dearest one, so the cost is never understated. */
const UNKNOWN_MODEL = PRICES['gpt-6.3-astra']!;

export function costUsd(model: string, inputTokens: number, outputTokens: number): number {
  const price = PRICES[model] ?? UNKNOWN_MODEL;
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}
