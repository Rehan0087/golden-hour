import type { LlmModels } from '../llm/llm.ts';

export interface Config {
  cityUrl: string;
  cityKey: string;
  databaseUrl: string;
  port: number;
  /** Without a key the service still runs, on basic rules. */
  llmKey: string | null;
  llmModels: LlmModels;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Environment variable ${name} is missing`);
  return value;
}

export function loadConfig(): Config {
  return {
    cityUrl: required('CITY_URL').replace(/\/+$/, ''),
    cityKey: required('CITY_KEY'),
    databaseUrl: required('DATABASE_URL'),
    port: Number(process.env.PORT ?? 9000),
    llmKey: process.env.OPENAI_API_KEY || null,
    llmModels: {
      text: process.env.LLM_TEXT_MODEL || 'gpt-6-luna',
      vision: process.env.LLM_VISION_MODEL || 'gpt-6.2-sol',
      backup: process.env.LLM_BACKUP_MODEL || 'gpt-6.1-terra',
    },
  };
}
