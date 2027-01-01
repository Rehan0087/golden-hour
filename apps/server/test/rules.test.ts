import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadPreparedRules } from '../src/documents/library.ts';
import { findRules, type RuleQuery } from '../src/documents/ruleSelection.ts';
import { readRulesByKeywords } from '../src/reading/basicReader.ts';

const library = await loadPreparedRules();
const TONIGHT = '2027-01-01T23:10:00+06:00';
const find = (bank: string, action: RuleQuery['action'], amount: number, more: Partial<RuleQuery> = {}) =>
  findRules(library, { bank, action, amount, at: TONIGHT, ...more });
const brief = (options: ReturnType<typeof find>) => options.map((o) => `${o.basis} ${o.freezeKind} ${o.evidence.join('+')}`);

test('Byte City Bank: approval only above 100,000, one request per account', () => {
  assert.deepEqual(brief(find('BCB', 'FREEZE', 100_000)), ['BC-M04 PERMANENT TRACE']);
  assert.deepEqual(brief(find('BCB', 'FREEZE', 100_001)), ['BC-M04 PERMANENT TRACE+APPROVAL']);
  assert.equal(find('BCB', 'FREEZE', 1)[0]!.repeatRequests, 'FORBIDDEN');
});

test('Doel Wallet: the circular wins over the manual for freezes, the manual still rules releases', () => {
  const [freeze] = find('DOEL', 'FREEZE', 80_000);
  assert.equal(freeze!.basis, 'DW-C11');
  assert.equal(freeze!.requestLimit, 50_000);
  assert.deepEqual(brief(find('DOEL', 'RELEASE', 1)), ['DW-M02 null ACCOUNT_CHECK+STATEMENT']);
});

test('Neon: both kinds of freeze are offered, split at 25,000', () => {
  assert.deepEqual(brief(find('NEON', 'FREEZE', 25_000)), ['NB-M03 PERMANENT TRACE', 'NB-C14 TEMPORARY TRACE+STATEMENT']);
  assert.deepEqual(brief(find('NEON', 'FREEZE', 25_001)), ['NB-M03 PERMANENT TRACE+POLICE_REPORT', 'NB-C14 TEMPORARY TRACE+STATEMENT']);
  assert.deepEqual(brief(find('NEON', 'CONFIRM', 25_001)), ['NB-C14 null TRACE+POLICE_REPORT']);
  assert.equal(find('NEON', 'FREEZE', 1)[1]!.durationMinutes, 30);
});

test('Old Harbour: the night channel is used from 23:30 until 06:00 only', () => {
  const channelAt = (time: string) => find('OHB', 'FREEZE', 5_000, { at: `2027-01-01T${time}:00+06:00` })[0]!.channel;
  assert.deepEqual(['23:29', '23:30', '00:10', '05:59', '06:00'].map(channelAt), [null, 'NIGHT', 'NIGHT', 'NIGHT', null]);
  assert.equal(find('OHB', 'FREEZE', 5_000)[0]!.basis, 'OH-M05');
});

test('a document from an unauthorised issuer never allows anything', () => {
  for (const bank of ['BCB', 'DOEL', 'NEON', 'OHB', 'SKY'])
    assert.ok([...find(bank, 'FREEZE', 1_000), ...find(bank, 'RELEASE', 1_000)].every((option) => option.basis !== 'FC-02'));
});

test('a document counts only from its effective date', () => {
  assert.equal(find('DOEL', 'FREEZE', 1_000, { at: '2026-09-30T12:00:00+06:00' })[0]!.basis, 'DW-M02');
});

test('a rule changed during a run replaces the old one, even without an LLM', () => {
  const title = 'সার্কুলার ১২: অভিযোগকারীর বক্তব্য বাধ্যতামূলক';
  const body = 'এখন থেকেই কার্যকর। **DW-C11 বাতিল করা হলো।**\n১. প্রতিটি ফ্রিজের অনুরোধে এখন **trace** এবং **অভিযোগকারীর বক্তব্য**, দুটোই লাগবে।\n২. এক অনুরোধে সর্বোচ্চ **50,000 Tk**।';
  const changed = [...library, { id: 'DW-C12', issuer: 'DOEL', title, effective: '2027-01-01', replaces: 'DW-C11', reading: readRulesByKeywords(title, body) }];
  const [rule] = findRules(changed, { bank: 'DOEL', action: 'FREEZE', amount: 10_000, at: TONIGHT, withdrawn: new Set(['DW-C11']) });
  assert.equal(rule!.basis, 'DW-C12');
  assert.deepEqual(rule!.evidence, ['TRACE', 'STATEMENT']);
  assert.equal(rule!.requestLimit, 50_000);
  assert.equal(find('DOEL', 'FREEZE', 10_000)[0]!.basis, 'DW-C11', 'other runs keep the old rule');
});
