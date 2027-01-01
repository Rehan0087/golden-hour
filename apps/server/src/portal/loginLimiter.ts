const WINDOW_MS = 10 * 60_000;

/** Slows down password guessing. It counts in memory, which is enough for one process. */
export class LoginLimiter {
  private readonly mostTries: number;
  private readonly tries = new Map<string, number[]>();

  constructor(mostTries: number) {
    this.mostTries = mostTries;
  }

  allows(who: string): boolean {
    const now = Date.now();
    if (this.tries.size > 10_000) this.tries.clear();
    const recent = (this.tries.get(who) ?? []).filter((at) => now - at < WINDOW_MS);
    this.tries.set(who, [...recent, now]);
    return recent.length < this.mostTries;
  }
}
