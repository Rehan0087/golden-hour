import type { LlmModels } from '../llm/llm.ts';
import type { FirstLogin } from '../portal/accounts.ts';

export interface Config {
  cityUrl: string;
  cityKey: string;
  databaseUrl: string;
  port: number;
  /** Without a key the service still runs, on basic rules. */
  llmKey: string | null;
  llmModels: LlmModels;
  /** Logins that exist from the start: our admin, and one officer each for BCB and NEON. */
  firstLogins: FirstLogin[];
  /** True online, where pages come over https. */
  isProduction: boolean;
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
    firstLogins: [
      { email: 'admin@goldenhour.test', name: 'Golden Hour admin', bank: null, password: process.env.ADMIN_PASSWORD },
      { email: 'officer@bcb.test', name: 'BCB fraud officer', bank: 'BCB', password: process.env.BCB_PASSWORD },
      { email: 'officer@neon.test', name: 'Neon fraud officer', bank: 'NEON', password: process.env.NEON_PASSWORD },
    ].filter((login): login is FirstLogin => Boolean(login.password)),
    isProduction: process.env.NODE_ENV === 'production',
  };
}
