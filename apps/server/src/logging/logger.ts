import type { FastifyServerOptions } from 'fastify';

/** Bangladeshi mobile numbers, also spaced/hyphenated or partly masked ones such as 017-1234-5678 or 01***-220871, in Latin or Bangla digits. */
const PHONE = /(?<![\d০-৯])(?:\+?(?:88|৮৮)[-\s.]?)?[0০][-\s.]?[1১](?:[-\s.]?[\dXx*০-৯]){9}(?![\d০-৯])/g;

export function hidePhoneNumbers(text: string): string {
  return text.replace(PHONE, '[phone hidden]');
}

/** Every log line passes through hidePhoneNumbers, so no caller has to remember it. */
export const loggerOptions = {
  level: process.env.LOG_LEVEL ?? 'info',
  redact: ['req.headers.authorization', 'token', '*.token', 'code', '*.code', 'phone', '*.phone', 'customer.phone'],
  hooks: { streamWrite: hidePhoneNumbers },
} satisfies FastifyServerOptions['logger'];
