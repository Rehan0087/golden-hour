import { z } from 'zod';

export const EVIDENCE = ['TRACE', 'ACCOUNT_CHECK', 'STATEMENT', 'POLICE_REPORT'] as const;
export type EvidenceKind = (typeof EVIDENCE)[number] | 'APPROVAL';

const amount = z.number().int().nullable();

export const RuleSchema = z.object({
  action: z.enum(['FREEZE', 'CONFIRM', 'RELEASE']),
  freezeKind: z.enum(['PERMANENT', 'TEMPORARY']).nullable().describe('Only for FREEZE. PERMANENT unless the document calls the freeze temporary'),
  amountAbove: amount.describe('The rule applies only above this amount, or null'),
  amountUpTo: amount.describe('The rule applies only up to and including this amount, or null'),
  evidence: z.array(z.enum(EVIDENCE)).describe('Everything the request must carry, except an approval'),
  approvalAbove: amount.describe("Above this amount the bank's approval is needed first, or null"),
  requestLimit: amount.describe('The most that one request may ask for, or null'),
  repeatRequests: z.enum(['ALLOWED', 'FORBIDDEN', 'NOT_STATED']).describe('May one case send a second request for the same account?'),
  durationMinutes: z.number().int().nullable().describe('How long a temporary freeze lasts, or null'),
  quote: z.string().describe('The sentence or clause this comes from, copied exactly in its own language'),
});

export const RuleReadingSchema = z.object({
  rules: z.array(RuleSchema).describe('Empty when the document sets no rule about fraud freezes'),
  nightChannel: z.object({ from: z.string().describe('HH:MM'), until: z.string().describe('HH:MM') }).nullable()
    .describe('Hours in which freeze requests must use the NIGHT channel, or null'),
  uncertain: z.array(z.string()).describe('Anything unclear or contradictory, in English'),
});

export type Rule = z.infer<typeof RuleSchema>;
export type RuleReading = z.infer<typeof RuleReadingSchema>;

/** A document with the rules read from it: all that rule selection needs to know. */
export interface RuleDocument {
  id: string;
  issuer: string;
  title: string;
  effective: string; // YYYY-MM-DD
  replaces: string | null;
  reading: RuleReading;
}
