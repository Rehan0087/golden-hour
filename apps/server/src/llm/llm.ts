import type { z } from 'zod';
import type { Database } from '../db/database.ts';
import { costUsd } from './models.ts';
import type { LlmAnswer, LlmProvider } from './provider.ts';

export interface LlmModels {
  text: string;
  vision: string;
  backup: string;
}

interface Question<T> {
  purpose: string;
  /** What the work is for: the run and the city's id of the message, file or document. */
  runUid: string | null;
  sourceId: string;
  instructions: string;
  text: string;
  pdf?: Buffer;
  schema: z.ZodType<T>;
}

const TIMEOUT_MS = { text: 15_000, pdf: 40_000 };

/** Asks an LLM for data in a fixed shape, and records what every request cost. */
export class Llm {
  private readonly db: Database;
  private readonly provider: LlmProvider | null;
  private readonly models: LlmModels;

  constructor(db: Database, provider: LlmProvider | null, models: LlmModels) {
    this.db = db;
    this.provider = provider;
    this.models = models;
  }

  get isAvailable(): boolean {
    return this.provider !== null;
  }

  /** Tries the usual model twice, then the backup. Returns null when all fail: callers then use basic rules. */
  async ask<T>(question: Question<T>): Promise<T | null> {
    if (!this.provider) return null;
    const usual = question.pdf ? this.models.vision : this.models.text;
    const plan = [usual, usual, this.models.backup];
    for (let index = 0; index < plan.length; index++) {
      const { value, retryDelayMs } = await this.tryModel(this.provider, plan[index]!, question);
      if (value !== null) return value;
      if (retryDelayMs > 0 && index + 1 < plan.length) await new Promise((resume) => setTimeout(resume, retryDelayMs));
    }
    return null;
  }

  private async tryModel<T>(provider: LlmProvider, model: string, question: Question<T>): Promise<{ value: T | null; retryDelayMs: number }> {
    const { instructions, text, pdf, schema } = question;
    const started = Date.now();
    let answer: LlmAnswer;
    let value: T | null = null;
    try {
      answer = await provider.ask({ model, instructions, text, pdf, schema, timeoutMs: pdf ? TIMEOUT_MS.pdf : TIMEOUT_MS.text });
      if (answer.json !== null) ({ value, problem: answer.problem } = parse(answer.json, schema));
    } catch (error) {
      answer = { json: null, problem: error instanceof Error ? `${error.name}: ${error.message}` : String(error), inputTokens: 0, outputTokens: 0 };
    }
    await this.record(question, model, answer, Date.now() - started);
    const isThrottled = /\b429\b|rate.?limit|502|503|overloaded/i.test(answer.problem ?? '');
    return { value, retryDelayMs: isThrottled ? 250 + Math.floor(Math.random() * 200) : 0 };
  }

  private async record(question: Question<unknown>, model: string, answer: LlmAnswer, durationMs: number): Promise<void> {
    await this.db.query(
      `INSERT INTO llm_calls (run_uid, source_id, purpose, model, input_tokens, output_tokens, cost_usd, duration_ms, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [question.runUid, question.sourceId, question.purpose, model, answer.inputTokens, answer.outputTokens,
        costUsd(model, answer.inputTokens, answer.outputTokens), durationMs, answer.problem?.slice(0, 500) ?? null],
    );
  }
}

function parse<T>(json: string, schema: z.ZodType<T>): { value: T | null; problem?: string } {
  try {
    const result = schema.safeParse(JSON.parse(json));
    return result.success ? { value: result.data } : { value: null, problem: `wrong shape: ${result.error.message}` };
  } catch {
    return { value: null, problem: 'not valid JSON' };
  }
}
