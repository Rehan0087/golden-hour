import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Database } from '../src/db/database.ts';
import { learnFromCorrections, overlap } from '../src/decisions/corrections.ts';

const withRows = (...rows: object[]) => ({ query: async () => ({ rows }) }) as unknown as Database;
const correction = { id: '7', verdict: 'HONEST', reason: 'Tuition teachers receive this every month', signals: ['FAR_ABOVE_OWN_HISTORY', 'NEW_RECIPIENT'] };
const query = { bank: 'NEON', accountType: 'PERSONAL', basis: ['FAR_ABOVE_OWN_HISTORY', 'NEW_RECIPIENT'], caseUid: 'later' } as const;

test('a similar later case uses the officer\'s correction and says so', async () => {
  const [theft] = await learnFromCorrections(withRows(correction), { ...query, basis: [...query.basis], kind: 'THEFT' });
  assert.ok(theft!.weight < 0 && theft!.text.includes('Tuition teachers'));
  const [release] = await learnFromCorrections(withRows(correction), { ...query, basis: [...query.basis], kind: 'RELEASE' });
  assert.ok(release!.weight > 0);
});

test('a different situation is not affected', async () => {
  assert.deepEqual(await learnFromCorrections(withRows(correction), { ...query, basis: ['FAST_PASS_THROUGH', 'SEVERAL_VICTIMS', 'NEW_RECIPIENT'], kind: 'THEFT' }), []);
  assert.equal(overlap([], []), 0);
});
