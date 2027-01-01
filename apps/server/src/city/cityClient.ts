import type { ActionRequest, ActionResult } from '../actions/actionTypes.ts';
import type { CityEvent } from '../events/types.ts';
import type { CityAccount, CityAccountTransfer, CityFreeze, CityTransfer } from './records.ts';
import { RateLimiter } from './rateLimiter.ts';

/** The documented limit is 10 a second. One less leaves room for clock differences. */
const REQUESTS_PER_SECOND = 9;
const TIMEOUT_MS = 10_000;
/** Actions go before every lookup, whose priority is the amount of money at risk. */
const URGENT = 1_000_000_000;
const SLOW_DOWN_RETRIES = 5;

/**
 * REFUSED: the city said no, and the same request will fail again.
 * NOT_DONE: it didn't happen, so it is safe to repeat.
 * UNKNOWN: it may have happened. Check the real state before repeating it.
 */
export type FailureKind = 'REFUSED' | 'NOT_DONE' | 'UNKNOWN';

export class CityError extends Error {
  readonly code: string;
  readonly failure: FailureKind;
  readonly httpStatus: number | undefined;
  /** With MESSAGE_IN_CASE: the case that already has the message. */
  readonly caseId: string | undefined;

  constructor(code: string, message: string, failure: FailureKind, caseId?: string, httpStatus?: number) {
    super(`${code}: ${message}`);
    this.code = code;
    this.failure = failure;
    this.caseId = caseId;
    this.httpStatus = httpStatus;
  }
}

export interface CityFile {
  id: string;
  name: string;
  url: string;
}

export interface CityDocument {
  id: string;
  issuer: string;
  title: string;
  issued: string;
  effective: string;
  replaces: string | null;
  body: string | null;
  attachment: CityFile | null;
}

/** Requests outside a run share one limit of their own. */
const LIBRARY = 'library';

export class CityClient {
  private readonly baseUrl: string;
  private readonly key: string;
  private readonly limiters = new Map<string, RateLimiter>();

  constructor(baseUrl: string, key: string) {
    this.baseUrl = baseUrl;
    this.key = key;
  }

  connectBank(runId: string, bank: string, token: string): Promise<unknown> {
    return this.request(runId, 'POST', `/v1/runs/${runId}/banks/${bank}/connect`, { token });
  }

  async inbox(runId: string): Promise<CityEvent[]> {
    const answer = await this.request<{ events: CityEvent[] }>(runId, 'GET', `/v1/runs/${runId}/inbox?after=0`);
    return answer.events;
  }

  async documents(): Promise<CityDocument[]> {
    const all: CityDocument[] = [];
    for (let path: string | null = '/v1/documents?limit=50'; path;) {
      const page: { documents: CityDocument[]; next: string | null } = await this.request(LIBRARY, 'GET', path);
      all.push(...page.documents);
      path = page.next;
    }
    return all;
  }

  libraryFile(url: string): Promise<Buffer> {
    return this.file(LIBRARY, url);
  }

  callerFile(runId: string, file: CityFile): Promise<Buffer> {
    return this.file(runId, file.url);
  }

  /** City time now, and the city's own file of our cases. */
  run(runId: string): Promise<{
    at: string;
    status: string;
    ends_at: string;
    cases: { case_id: string; opened_at?: string; closed_at?: string | null; outcome?: string | null; message_ids: string[]; action_ids: string[]; freeze_ids?: string[] }[];
  }> {
    return this.request(runId, 'GET', `/v1/runs/${runId}`, undefined, URGENT);
  }

  action(runId: string, actionId: string): Promise<{ action_id: string; case_id?: string; type: string; started_at?: string; ready_at: string; result: ActionResult | null }> {
    return this.request(runId, 'GET', `/v1/runs/${runId}/actions/${actionId}`, undefined, URGENT);
  }

  freeze(runId: string, freezeId: string): Promise<CityFreeze> {
    return this.request(runId, 'GET', `/v1/runs/${runId}/freezes/${freezeId}`, undefined, URGENT);
  }

  startAction(runId: string, caseId: string, action: ActionRequest, idempotencyKey: string): Promise<{ action_id: string; ready_at: string }> {
    return this.request(runId, 'POST', `/v1/runs/${runId}/cases/${caseId}/actions`, action, URGENT, { 'Idempotency-Key': idempotencyKey });
  }

  async openCase(runId: string, messageIds: string[]): Promise<string> {
    return (await this.request<{ case_id: string }>(runId, 'POST', `/v1/runs/${runId}/cases`, { message_ids: messageIds }, URGENT)).case_id;
  }

  async addMessage(runId: string, caseId: string, messageId: string): Promise<void> {
    await this.request(runId, 'POST', `/v1/runs/${runId}/cases/${caseId}/messages`, { message_id: messageId }, URGENT);
  }

  async closeCase(runId: string, caseId: string, closing: { outcome: string; message_to_caller: string; report_to_bank: string; evidence: string[] }): Promise<void> {
    await this.request(runId, 'POST', `/v1/runs/${runId}/cases/${caseId}/close`, closing, URGENT);
  }

  async reply(runId: string, messageId: string, message: string): Promise<void> {
    await this.request(runId, 'POST', `/v1/runs/${runId}/messages/${messageId}/reply`, { message });
  }

  transfer(runId: string, ref: string, priority: number): Promise<CityTransfer | null> {
    return this.find(runId, `/v1/runs/${runId}/transfers/${ref}`, priority);
  }

  account(runId: string, id: string, priority: number): Promise<CityAccount | null> {
    return this.find(runId, `/v1/runs/${runId}/accounts/${id}`, priority);
  }

  /** Newest first, at most 200. */
  async accountTransfers(runId: string, id: string, priority: number): Promise<CityAccountTransfer[] | null> {
    const answer = await this.find<{ transfers: CityAccountTransfer[] }>(runId, `/v1/runs/${runId}/accounts/${id}/transfers`, priority);
    return answer && answer.transfers;
  }

  /** Null when the city has nothing with this id. */
  private async find<T>(runId: string, path: string, priority: number): Promise<T | null> {
    try {
      return await this.request<T>(runId, 'GET', path, undefined, priority);
    } catch (error) {
      if (error instanceof CityError && ['TRANSFER_NOT_FOUND', 'ACCOUNT_NOT_FOUND'].includes(error.code)) return null;
      throw error;
    }
  }

  private async file(limitedBy: string, path: string): Promise<Buffer> {
    const response = await this.fetchOk(limitedBy, 'GET', path);
    return Buffer.from(await wholeBody(response.arrayBuffer()));
  }

  private async request<T>(limitedBy: string, method: 'GET' | 'POST', path: string, body?: object, priority = 0, headers: Record<string, string> = {}): Promise<T> {
    const response = await this.fetchOk(limitedBy, method, path, body, priority, headers);
    return await wholeBody(response.json()) as T;
  }

  private async fetchOk(limitedBy: string, method: 'GET' | 'POST', path: string, body?: object, priority = 0, headers: Record<string, string> = {}): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      await this.limiterFor(limitedBy).take(priority);
      const response = await this.send(method, path, body, headers);
      if (response.ok) return response;
      const error = await toCityError(response);
      if (error.code !== 'SLOW_DOWN' || attempt > SLOW_DOWN_RETRIES) throw error;
      await new Promise((resume) => setTimeout(resume, 300 * attempt));
    }
  }

  private async send(method: string, path: string, body: object | undefined, headers: Record<string, string>): Promise<Response> {
    try {
      return await fetch(this.baseUrl + path, {
        method,
        headers: { ...headers, Authorization: `Bearer ${this.key}`, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new CityError('NO_ANSWER', error instanceof Error ? error.message : String(error), 'UNKNOWN');
    }
  }

  private limiterFor(name: string): RateLimiter {
    let limiter = this.limiters.get(name);
    if (!limiter) this.limiters.set(name, limiter = new RateLimiter(REQUESTS_PER_SECOND));
    return limiter;
  }
}

/** An answer can also break off, or time out, after its headers. The request may have worked, so that counts as no answer. */
async function wholeBody<T>(reading: Promise<T>): Promise<T> {
  try {
    return await reading;
  } catch (error) {
    throw new CityError('NO_ANSWER', error instanceof Error ? error.message : String(error), 'UNKNOWN');
  }
}

async function toCityError(response: Response): Promise<CityError> {
  const body = await response.json().catch(() => ({})) as { error?: string; message?: string; case_id?: string };
  const code = body.error ?? `HTTP_${response.status}`;
  return new CityError(code, body.message ?? response.statusText, failureKind(response.status, code), body.case_id, response.status);
}

function failureKind(status: number, code?: string): FailureKind {
  if (status === 429 || status === 503 || code === 'RUN_NOT_STARTED') return 'NOT_DONE';
  return status >= 500 ? 'UNKNOWN' : 'REFUSED';
}
