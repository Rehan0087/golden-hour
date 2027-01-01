import assert from 'node:assert/strict';
import { test } from 'node:test';
import pino from 'pino';
import { RateLimiter } from '../src/city/rateLimiter.ts';
import { hidePhoneNumbers, loggerOptions } from '../src/logging/logger.ts';

test('hides phone numbers in every usual form', () => {
  for (const phone of ['01712345678', '+8801712345678', '01712-345678', '01XXX-220871', '০১৭১২৩৪৫৬৭৮', '+880 1712-345678'])
    assert.ok(!hidePhoneNumbers(`call ${phone} now`).includes(phone.slice(-5)), phone);
});

test('leaves ids, amounts and times alone', () => {
  const line = '{"time":1798771680123,"ref":"TX-7043816","account":"BC-1029","amount":85000,"at":"2027-01-01T23:10:00+06:00"}';
  assert.equal(hidePhoneNumbers(line), line);
});

test('the real logger hides phones in messages, fields and errors', () => {
  let written = '';
  const log = pino({ ...loggerOptions, level: 'info' }, { write: (line: string) => { written += line; } });
  log.info({ owner: { phone: '01712345678' } }, 'from 01812345678');
  log.error(new Error('bad phone 01912345678'));
  assert.ok(!/01[789]12345678/.test(written), written);
});

test('the rate limiter keeps the limit and lets urgent work pass', async () => {
  const limiter = new RateLimiter(3, 200);
  const order: string[] = [];
  const start = Date.now();
  const ask = (name: string, priority = 0) => limiter.take(priority).then(() => { order.push(name); });
  await Promise.all([ask('a'), ask('b'), ask('c'), ask('slow'), ask('urgent', 5)]);
  assert.deepEqual(order, ['a', 'b', 'c', 'urgent', 'slow']);
  assert.ok(Date.now() - start >= 195);
});
