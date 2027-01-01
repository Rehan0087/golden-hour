import OpenAI from 'openai';
import { zodTextFormat } from 'openai/helpers/zod';
import type { ResponseInputContent } from 'openai/resources/responses/responses';
import type { LlmAnswer, LlmProvider, LlmRequest } from './provider.ts';

/** Includes the model's hidden reasoning, so it is far above the size of our answers. */
const MAX_OUTPUT_TOKENS = 16_000;

export class OpenAiProvider implements LlmProvider {
  private readonly client: OpenAI;

  constructor(apiKey: string) {
    // Fixed baseURL so no developer proxy redirects data; maxRetries 0 so Llm.ask owns and records every attempt.
    this.client = new OpenAI({ apiKey, baseURL: 'https://api.openai.com/v1', maxRetries: 0 });
  }

  async ask({ model, instructions, text, pdf, schema, timeoutMs }: LlmRequest): Promise<LlmAnswer> {
    const content: ResponseInputContent[] = [{ type: 'input_text', text }];
    if (pdf) content.unshift({ type: 'input_file', filename: 'file.pdf', file_data: `data:application/pdf;base64,${pdf.toString('base64')}` });

    const response = await this.client.responses.create({
      model,
      instructions,
      input: [{ role: 'user', content }],
      text: { format: zodTextFormat(schema, 'answer') },
      reasoning: { effort: 'low' },
      max_output_tokens: MAX_OUTPUT_TOKENS,
      store: false, // customers' messages are not kept for later retrieval
    }, { timeout: timeoutMs });

    const usage = { inputTokens: response.usage?.input_tokens ?? 0, outputTokens: response.usage?.output_tokens ?? 0 };
    if (response.status !== 'completed') {
      return { json: null, problem: `stopped: ${response.incomplete_details?.reason ?? response.status}`, ...usage };
    }
    // A refusal also counts as completed, but leaves no text.
    return response.output_text ? { json: response.output_text, ...usage } : { json: null, problem: 'refused or empty answer', ...usage };
  }
}
