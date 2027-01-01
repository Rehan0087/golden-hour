import type { z } from 'zod';

export interface LlmRequest {
  model: string;
  instructions: string;
  text: string;
  /** A PDF for the model to look at, as pages rather than extracted text. */
  pdf?: Buffer;
  schema: z.ZodType;
  timeoutMs: number;
}

export interface LlmAnswer {
  /** The raw JSON text, or null when the model gave no usable answer; `problem` then says why. */
  json: string | null;
  problem?: string;
  inputTokens: number;
  outputTokens: number;
}

/** The only thing the rest of the code knows about an LLM company. Another one needs one new file. */
export interface LlmProvider {
  ask(request: LlmRequest): Promise<LlmAnswer>;
}
