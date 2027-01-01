/** Prints what the service concluded in the newest runs. Run: npm run show-cases [-- R-7 ...] */
import { loadConfig } from '../src/config/config.ts';
import { openDatabase } from '../src/db/database.ts';

const db = openDatabase(loadConfig().databaseUrl);
const wanted = process.argv.slice(2);
const cases = (await db.query(
  `SELECT c.*, r.run_id, (SELECT result FROM investigations i WHERE i.case_uid = c.case_uid ORDER BY id DESC LIMIT 1) AS result
   FROM cases c JOIN (SELECT DISTINCT ON (run_id) * FROM runs ORDER BY run_id, created_at DESC) r USING (run_uid)
   WHERE cardinality($1::text[]) = 0 OR r.run_id = ANY($1) ORDER BY r.created_at, c.opened_at`, [wanted])).rows;
for (const found of cases) {
  console.log(`\n=== ${found.run_id} ${found.kind} ${found.owner_name ?? ''} ${found.claimed_amount ?? ''}`);
  for (const step of (await db.query('SELECT * FROM case_steps WHERE case_uid = $1 ORDER BY id', [found.case_uid])).rows) {
    console.log(`  ${step.city_time.toLocaleTimeString('en-GB', { timeZone: 'Asia/Dhaka' }).slice(0, 5)} ${step.summary}`);
  }
  const signs = (signals: { weight: number; text: string }[]) => signals.map(({ weight, text }) => `        ${weight > 0 ? '+' : ''}${weight} ${text}`).join('\n');
  for (const theft of found.result?.thefts ?? []) console.log(`    theft ${theft.ref} ${theft.amount} → ${theft.to}: ${theft.estimate}\n${signs(theft.signals)}`);
  for (const a of found.result?.accounts ?? []) console.log(`    ${a.accountId} ${a.type} holds ${a.stolen}: ${a.estimate} ${a.decision} ${a.rule?.basis ?? ''} ${a.requests} missing [${a.missing}]\n${signs(a.signals)}`);
  for (const f of found.result?.freezes ?? []) console.log(`    ${f.freezeId} ${f.accountId} ${f.amount}: ${f.estimate} ${f.decision}\n${signs(f.signals)}`);
  for (const text of found.result?.uncertain ?? []) console.log(`    ? ${text}`);
}
const replies = (await db.query(
  `SELECT r.run_id, p.*, e.payload->>'text' AS question FROM replies p JOIN runs r USING (run_uid) JOIN events e ON e.run_uid = p.run_uid AND e.payload->>'id' = p.message_id
   WHERE cardinality($1::text[]) = 0 OR r.run_id = ANY($1) ORDER BY e.received_at`, [wanted])).rows;
for (const reply of replies) console.log(`\n--- ${reply.run_id} ${reply.message_id}: ${reply.question}\n    → ${reply.text} [${reply.documents}] ${reply.sent_at ? 'sent' : 'NOT SENT'}`);
await db.end();
