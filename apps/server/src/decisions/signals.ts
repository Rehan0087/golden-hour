/** One reason for or against, in words that a bank officer can check. */
export interface Signal {
  code: string;
  weight: number;
  text: string;
}

export function signal<K extends string>(weights: Record<K, number>, code: K, text: string): Signal {
  return { code, weight: weights[code], text };
}

/** Turns added weights into an estimate. It never claims to be certain, so it stays between 0.01 and 0.99. */
export function estimate(signals: Signal[]): number {
  const sum = signals.reduce((total, { weight }) => total + weight, 0);
  const likelihood = Math.round(100 / (1 + Math.exp(-sum))) / 100;
  return Math.min(0.99, Math.max(0.01, likelihood));
}

export function taka(amount: number): string {
  return `${amount.toLocaleString('en-IN')} Tk`;
}
