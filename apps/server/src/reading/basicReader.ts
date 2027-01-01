import { findAmounts, toLatinDigits } from './extract.ts';
import type { RuleReading } from '../documents/ruleTypes.ts';
import type { MessageReading } from './readingTypes.ts';

/** Keyword rules for when no LLM answers. They are crude, so every result says that it is unsure. */
const NOTE = 'Read by basic keyword rules because no LLM answered';

const FROZEN = /atke\s*(ache|rakh|ase|geche)|\bfrozen\b|unfreeze|\brelease\b|\bcharen\b|ch?h?ere din|(আটকে|ফ্রিজ).{0,20}(আছে|রাখ|রেখ)|ছেড়ে দিন|ছাড়েন/i;
const TRICKED = /\bcode\b|\botp\b|lottery|lotari|bolse|bollo|bole|prize|scam|trick|কোড|লটারি|প্রতারণা/i;
const LOSS = /chole g[ei]|churi|\bgese\b|geche|kata g|shesh|stolen|robbed|hacked|did not make|\batkan\b|চুরি|চলে গে|কেটে নি|হ্যাক/i;
const DISPUTE = /product|delivery|deliver|seller|quality|refund|ponno|প্রোডাক্ট|পণ্য|ডেলিভারি/i;
// "bhai amar account" only greets the reader, so a brother counts only as "bhaier account".
const SOMEONE_ELSE = /\b(ammur|abbur|babar|mayer|bhaier|boner|cheler|meyer|wife|husband|mother's|father's)\b[^.]{0,25}\baccount\b|আম্মুর|বাবার|মায়ের|স্ত্রীর/i;
const MONEY = /taka|\btk\b|money|payment|account|wallet|টাকা|অ্যাকাউন্ট/i;

export function readMessageByRules(text: string): Omit<MessageReading, 'transferIds' | 'accountIds'> {
  const amounts = findAmounts(text);
  const isRelease = FROZEN.test(text);
  const isLoss = !isRelease && LOSS.test(text) && MONEY.test(text);
  const isQuestion = /\?|koto|koyta|kothay|কত|কোথায়|কয়টা/i.test(text);
  return {
    language: /[\u0980-\u09ff]/.test(text) ? (/[a-z]{4}/i.test(text) ? 'MIXED' : 'BANGLA')
      : /\b(amar|ami|taka|apn\w+|kore|ache|koto|ki)\b/i.test(text) ? 'BANGLISH' : 'ENGLISH',
    intent: isRelease ? 'ASK_FOR_RELEASE' : isLoss ? 'REPORT_LOSS' : isQuestion ? 'QUESTION' : 'OTHER',
    lossKind: !isLoss ? null : DISPUTE.test(text) ? 'PURCHASE_DISPUTE' : TRICKED.test(text) ? 'TRICKED' : 'UNCLEAR',
    concerns: SOMEONE_ELSE.test(text) ? 'SOMEONE_ELSE' : 'NOT_STATED',
    otherPerson: null,
    amount: amounts.length === 1 ? amounts[0]! : null,
    summary: text.slice(0, 200),
    givesOrders: false,
    uncertain: [NOTE, ...(amounts.length > 1 ? [`Several amounts: ${amounts.join(', ')}`] : [])],
  };
}

/** Reads a short circular that changes a freeze rule. Long manuals need the LLM or a person. */
export function readRulesByKeywords(title: string, body: string): RuleReading {
  const text = toLatinDigits(`${title}\n${body}`);
  const evidence = ([
    ['TRACE', /\btrace\b/i],
    ['ACCOUNT_CHECK', /account check/i],
    ['STATEMENT', /statement|বক্তব্য/i],
    ['POLICE_REPORT', /police report|\bGD\b|পুলিশ/i],
  ] as const).filter(([, pattern]) => pattern.test(text)).map(([kind]) => kind);
  const isAboutFreezes = /freez|ফ্রিজ/i.test(text) && evidence.length > 0;
  const limit = text.match(/(?:up to|at most|maximum|সর্বোচ্চ)[^\d\n]{0,20}([\d,]+)\s*(?:Tk|টাকা)/i)?.[1];
  const duration = text.match(/(\d+)\s*(?:minutes|মিনিট)/i)?.[1];
  return {
    rules: !isAboutFreezes ? [] : [{
      action: 'FREEZE',
      freezeKind: /temporary|অস্থায়ী/i.test(text) ? 'TEMPORARY' : 'PERMANENT',
      amountAbove: null,
      amountUpTo: null,
      evidence, // Every kind that is mentioned. Sending too much is safer than too little.
      approvalAbove: null,
      requestLimit: limit ? Number(limit.replaceAll(',', '')) : null,
      repeatRequests: 'NOT_STATED',
      durationMinutes: duration ? Number(duration) : null,
      quote: title,
    }],
    nightChannel: null,
    uncertain: [NOTE],
  };
}
