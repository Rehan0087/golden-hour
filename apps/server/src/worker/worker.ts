import type { FastifyBaseLogger } from 'fastify';
import { CityError } from '../city/cityClient.ts';
import type { Database } from '../db/database.ts';
import { handleEvent, type HandlerTools } from '../events/eventHandlers.ts';
import { claimEvents, markDone, markFailed, type StoredEvent } from '../events/eventStore.ts';
import type { SimulatorSource } from '../runs/runIdentity.ts';

const PARALLEL = 10;
const POLL_MS = 1000;

/** Processes stored events for the configured simulator source. `wake` starts it at once; the poll picks up retries. */
export class Worker {
  private readonly db: Database;
  private readonly source: SimulatorSource;
  private readonly tools: HandlerTools;
  private readonly log: FastifyBaseLogger;
  private readonly active = new Set<Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private filling: Promise<void> | undefined;
  private wokenWhileFilling = false;
  private stopped = false;

  constructor(tools: HandlerTools, source: SimulatorSource, log: FastifyBaseLogger) {
    this.db = tools.db;
    this.source = source;
    this.tools = tools;
    this.log = log;
  }

  start(): void {
    this.timer = setInterval(() => this.wake(), POLL_MS);
    this.wake();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.filling;
    await Promise.allSettled(this.active);
  }

  wake(): void {
    if (this.filling) this.wokenWhileFilling = true;
    else this.filling = this.fill().finally(() => { this.filling = undefined; });
  }

  private async fill(): Promise<void> {
    try {
      do {
        this.wokenWhileFilling = false;
        const free = PARALLEL - this.active.size;
        if (this.stopped || free <= 0) break;
        for (const event of await claimEvents(this.db, this.source, free)) this.run(event);
      } while (this.wokenWhileFilling);
    } catch (error) {
      this.log.error(error, 'could not claim events');
    }
  }

  private run(event: StoredEvent): void {
    const work = this.process(event)
      .catch((error) => this.log.error(error, 'could not record the result of an event'))
      .finally(() => {
        this.active.delete(work);
        if (!this.stopped) this.wake();
      });
    this.active.add(work);
  }

  private async process(event: StoredEvent): Promise<void> {
    const about = { runId: event.payload.run_id, n: event.n, kind: event.payload.kind };
    try {
      await handleEvent(this.tools, event);
      await markDone(this.db, event);
      this.log.info(about, 'event processed');
    } catch (thrown) {
      const error = thrown instanceof Error ? thrown : new Error(String(thrown));
      const canRetry = !(error instanceof CityError && error.failure === 'REFUSED');
      this.log.warn({ ...about, attempt: event.attempts, error: error.message }, 'event failed');
      await markFailed(this.db, event, error, canRetry);
    }
  }
}
