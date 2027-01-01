import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CaseFile } from '../src/cases/caseFile.ts';
import type { ReleaseInvestigation } from '../src/cases/investigator.ts';
import { RELEASE_WEIGHTS } from '../src/decisions/config.ts';
import { signal } from '../src/decisions/signals.ts';
import type { Llm } from '../src/llm/llm.ts';
import { writeChecked } from '../src/writing/writeChecked.ts';
import { messageToCaller } from '../src/writing/callerMessage.ts';

/** A suspected thief asks for the money back. Our reasons name the victim. The thief must learn nothing about it. */
const result: ReleaseInvestigation = {
  kind: 'RELEASE', uncertain: [],
  freezes: [{
    freezeId: 'FZ-3', accountId: 'BC-8836', bank: 'BCB', type: 'SALARY', basis: [], amount: 130_000, payment: null, decision: 'KEEP', estimate: 0.01, rule: null,
    signals: [signal(RELEASE_WEIGHTS, 'SENDER_IS_NEW', 'BC-6471 had never paid this account before TX-9167090'), signal(RELEASE_WEIGHTS, 'REPORTED_AS_STOLEN', 'This money was traced from a theft that its owner reported tonight')],
  }],
};
const file = { runUid: 'r', files: new Map(), messages: [{ message: { id: 'MSG-1', customer: { accounts: ['BC-8836'] } }, reading: { language: 'ENGLISH' } }] } as unknown as CaseFile;
const closing = { outcome: 'RELEASE_REFUSED', lost: 0, frozen: 130_000, frozenForNow: 0, cashedOut: 0 } as const;

test('the LLM never even sees the victim\'s account, the transfer or that a theft was reported', async () => {
  let seen = '';
  await messageToCaller({ ask: async ({ text }: { text: string }) => { seen = text; return null; } } as unknown as Llm, file, result, closing);
  assert.ok(seen.includes('no earlier payments from this sender'));
  for (const secret of ['BC-6471', 'TX-9167090', 'theft', 'stolen', 'reported']) assert.ok(!seen.includes(secret), secret);
});

test('if the LLM names another account anyway, the plain message is sent instead', async () => {
  const llm = { ask: async () => ({ message: 'The money came from BC-6471.' }) } as unknown as Llm;
  assert.match(await messageToCaller(llm, file, result, closing), /stays for now/);
});

test('an answer in the wrong letters is written again, and unsafe text is never used', async () => {
  const tries: string[] = [];
  const write = async (reminder: string) => { tries.push(reminder); return tries.length === 1 ? 'আপনার টাকা আছে' : 'Apnar taka ache'; };
  assert.equal(await writeChecked(write, 'BANGLISH', () => true), 'Apnar taka ache');
  assert.match(tries[1]!, /Latin letters/);
  assert.equal(await writeChecked(async () => 'text', 'ENGLISH', () => false), null);
});
