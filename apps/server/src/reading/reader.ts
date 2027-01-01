import type { CityDocument } from '../city/cityClient.ts';
import { RuleReadingSchema, type RuleReading } from '../documents/ruleTypes.ts';
import type { Llm } from '../llm/llm.ts';
import { hidePhoneNumbers } from '../logging/logger.ts';
import { readMessageByRules, readRulesByKeywords } from './basicReader.ts';
import { findAccountIds, findAmounts, findBareNumbers, findTransferIds } from './extract.ts';
import { READ_DOCUMENT, READ_FILE, READ_MESSAGE } from './instructions.ts';
import { pdfText } from './pdf.ts';
import { FileClaimsSchema, MessageClaimsSchema, type FileReading, type MessageReading, type Method } from './readingTypes.ts';

export interface Read<T> {
  reading: T;
  method: Method;
}

/** Turns messages, files and bank documents into data. It decides nothing. */
export class Reader {
  private readonly llm: Llm;

  constructor(llm: Llm) {
    this.llm = llm;
  }

  async message(runUid: string, messageId: string, text: string): Promise<Read<MessageReading>> {
    const claims = await this.llm.ask({
      purpose: 'read message', runUid, sourceId: messageId, schema: MessageClaimsSchema,
      instructions: READ_MESSAGE, text: asData('message', hidePhoneNumbers(text)),
    });
    const reading = { ...(claims ?? readMessageByRules(text)), ...idsIn(text) };
    // Banglish always mixes in English words. Without Bangla letters, the writer should get Latin letters back.
    if (reading.language === 'MIXED' && !/[\u0980-\u09ff]/.test(text)) reading.language = 'BANGLISH';
    if (claims) reading.uncertain.push(...doubtsAboutAmount(claims.amount, text));
    return { reading, method: claims ? 'LLM' : 'BASIC' };
  }

  async file(runUid: string, fileId: string, pdf: Buffer): Promise<Read<FileReading>> {
    const inside = await pdfText(pdf).catch(() => null);
    const claims = await this.llm.ask({
      purpose: 'read file', runUid, sourceId: fileId, schema: FileClaimsSchema, instructions: READ_FILE,
      ...(inside ? { text: asData('file', hidePhoneNumbers(inside)) } : { text: 'Read the attached file.', pdf }),
    });
    // Where the file holds real text, that text is exact, so it replaces the LLM's copy.
    const text = inside ?? claims?.text ?? '';
    const reading = { ...(claims ?? unreadFile(text)), text, ...idsIn(text) };
    if (claims) reading.uncertain.push(...doubtsAboutAmount(claims.amount, text));
    return { reading, method: claims ? 'LLM' : 'BASIC' };
  }

  async document(runUid: string | null, document: Pick<CityDocument, 'id' | 'title'>, body: string | null, pdf?: Buffer): Promise<Read<RuleReading>> {
    // Extract embedded text from PDFs first: cheaper, faster, and usable by keyword fallback if the LLM fails.
    const textBody = body ?? (pdf ? await pdfText(pdf).catch(() => null) : null);
    const reading = await this.llm.ask({
      purpose: 'read bank document', runUid, sourceId: document.id, schema: RuleReadingSchema, instructions: READ_DOCUMENT,
      ...(textBody ? { text: asData('document', `${document.title}\n\n${textBody}`) } : { text: 'Read the attached document.', pdf }),
    });
    return reading ? { reading: withoutUnprovenRules(reading), method: 'LLM' } : { reading: readRulesByKeywords(document.title, textBody ?? ''), method: 'BASIC' };
  }
}

/** The JSON string can't be closed early by quotes or tags inside the text. */
function asData(name: string, text: string): string {
  return `The ${name}, as a JSON string:\n${JSON.stringify(text)}`;
}

function idsIn(text: string): { transferIds: string[]; accountIds: string[] } {
  return { transferIds: findTransferIds(text), accountIds: findAccountIds(text) };
}

/** No bank acts on nothing. A rule without evidence is a misreading, and could override the bank's real rule. */
function withoutUnprovenRules({ rules, uncertain, ...rest }: RuleReading): RuleReading {
  const kept = rules.filter((rule) => rule.evidence.length > 0);
  const dropped = rules.filter((rule) => rule.evidence.length === 0)
    .map((rule) => `Ignored a ${rule.action} rule that names no evidence: "${rule.quote}"`);
  return { ...rest, rules: kept, uncertain: [...uncertain, ...dropped] };
}

/** The LLM picks which amount was lost, but it must be one that plain code can also see. */
function doubtsAboutAmount(amount: number | null, text: string): string[] {
  if (amount === null || findAmounts(text).includes(amount) || findBareNumbers(text).includes(amount)) return [];
  return [`The amount ${amount} was not found in the text by plain code`];
}

function unreadFile(text: string): Omit<FileReading, 'transferIds' | 'accountIds'> {
  const amounts = findAmounts(text);
  return {
    kind: /general diary|\bGD\b|police|জিডি|থানা/i.test(text) ? 'POLICE_REPORT' : 'OTHER',
    text, amount: amounts.length === 1 ? amounts[0]! : null, happenedAt: null, peopleNamed: [], givesOrders: false,
    uncertain: [text ? 'Read by basic keyword rules because no LLM answered' : 'This scan could not be read'],
  };
}
