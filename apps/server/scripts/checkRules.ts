/**
 * Reads every bank document with the LLM and compares the result with library/rules.json.
 * It changes nothing: a person decides which side is right.
 * Run: npm run check-rules [-- DOCUMENT-ID ...]
 */
import { isDeepStrictEqual } from 'node:util';
import { loadConfig } from '../src/config/config.ts';
import { openDatabase } from '../src/db/database.ts';
import { loadPreparedRules } from '../src/documents/library.ts';
import type { RuleReading } from '../src/documents/ruleTypes.ts';
import { OpenAiProvider } from '../src/llm/openaiProvider.ts';
import { Llm } from '../src/llm/llm.ts';
import { Reader } from '../src/reading/reader.ts';

const PARALLEL = 14;
const config = loadConfig();
if (!config.llmKey) throw new Error('Set OPENAI_API_KEY first');
const db = openDatabase(config.databaseUrl);
const reader = new Reader(new Llm(db, new OpenAiProvider(config.llmKey), config.llmModels));
const prepared = new Map((await loadPreparedRules()).map((document) => [document.id, document.reading]));
const wanted = process.argv.slice(2);
const queue = (await db.query('SELECT id, title, body, pdf FROM documents ORDER BY id')).rows
  .filter((document) => !wanted.length || wanted.includes(document.id));
const total = queue.length;
let different = 0;

await Promise.all(Array.from({ length: PARALLEL }, async () => {
  for (let document = queue.shift(); document; document = queue.shift()) {
    const { reading, method } = await reader.document(null, document, document.body, document.pdf ?? undefined);
    const expected = comparable(prepared.get(document.id));
    if (method === 'LLM' && isDeepStrictEqual(comparable(reading), expected)) continue;
    different++;
    console.log(`\n${document.id} ${document.title} (${method})\n  file: ${JSON.stringify(expected)}\n  read: ${JSON.stringify(comparable(reading))}\n  unsure: ${reading.uncertain.join('; ')}`);
  }
}));
console.log(`\n${total - different} of ${total} documents agree`);
await db.end();

/** Leaves out wording, order and "not stated" details, which don't change any decision. */
function comparable(reading: RuleReading | undefined) {
  const rules = (reading?.rules ?? []).map(({ quote, repeatRequests, evidence, ...rule }) => JSON.stringify(
    { ...rule, evidence: [...evidence].sort(), mayRepeat: repeatRequests !== 'FORBIDDEN' }, Object.keys({ ...rule, evidence, mayRepeat: 0 }).sort()));
  return { rules: rules.sort(), nightChannel: reading?.nightChannel ?? null };
}
