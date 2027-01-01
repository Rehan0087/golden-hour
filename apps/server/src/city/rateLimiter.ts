interface Waiting {
  priority: number;
  start: () => void;
}

/** Lets at most `limit` requests start in any `windowMs`. When busy, higher priority goes first. */
export class RateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly started: number[] = [];
  private readonly waiting: Waiting[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(limit: number, windowMs = 1000) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  take(priority = 0): Promise<void> {
    return new Promise((start) => {
      const before = this.waiting.findIndex((other) => other.priority < priority);
      this.waiting.splice(before === -1 ? this.waiting.length : before, 0, { priority, start });
      this.drain();
    });
  }

  private drain(): void {
    const now = Date.now();
    while (this.started.length && now - this.started[0]! >= this.windowMs) this.started.shift();
    while (this.waiting.length && this.started.length < this.limit) {
      this.started.push(now);
      this.waiting.shift()!.start();
    }
    if (this.waiting.length && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.drain();
      }, this.windowMs - (now - this.started[0]!));
    }
  }
}
