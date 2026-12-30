import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { endJson } from '../apps/server/http.js';
import { ProQuota, type QuotaReading } from '../apps/server/pro-quota.js';
import { linuxHomeUsage } from '../apps/server/storage-quota.js';

test('DELETE JSON forwarded to a Worker keeps the exact UTF-8 body', async t => {
  const data = { path: '生图-20261230-123456/会话-2/深层/原图.jpg', expected: 'current-version' };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    res.end(JSON.stringify({ type: req.headers['content-type'], length: req.headers['content-length'],
      method: req.method, body: Buffer.concat(chunks).toString() }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const result = await new Promise<unknown>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/files/item', method: 'DELETE' }, async res => {
      const chunks: Buffer[] = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve(JSON.parse(Buffer.concat(chunks).toString()));
    });
    req.on('error', reject);
    endJson(req, data);
  });
  assert.deepEqual(result, { type: 'application/json', length: String(Buffer.byteLength(JSON.stringify(data))), method: 'DELETE', body: JSON.stringify(data) });
});

test('Linux home scan repeats only on entries removed during one bounded scan', async t => {
  const logger = t.mock.method(console, 'warn', () => {});
  const home = '/home/fixture';
  const timeouts: number[] = [];
  assert.equal(await linuxHomeUsage(home, async (directory, timeout) => {
    assert.equal(directory, home);
    timeouts.push(timeout);
    if (timeouts.length === 1) throw { code: 1, stderr: "/usr/bin/du: cannot access '/home/fixture/changed': No such file or directory\n" };
    return '786432\t' + home + '\n';
  }), 786432);
  assert.equal(timeouts.length, 2);
  assert.ok(timeouts[1] <= timeouts[0] && timeouts[0] <= 20_000);
  for (const error of [{ code: 1, stderr: "du: cannot access '/home/fixture/secret': Permission denied" }, { killed: true }]) {
    let repeated = 0;
    await assert.rejects(linuxHomeUsage(home, async () => { repeated++; throw error; }), { code: 'STORAGE_USAGE_UNAVAILABLE' });
    assert.equal(repeated, 1);
  }
  assert.deepEqual(logger.mock.calls.map(call => call.arguments[1]), ['scan-failed', 'timeout']);
});

test('verified official refill with an unchanged weekly boundary does not roll back to older windows', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const quota = new ProQuota(db), otherEnvironment = new ProQuota(db);
  const account = 'd'.repeat(64);
  const midnight = Date.parse('2026-12-30T00:00:00+08:00');
  const weeklyEnd = midnight + 6 * 86_400_000;
  let now = midnight;
  t.mock.method(Date, 'now', () => now);
  const reading = (short: number, week: number, drift = 0): QuotaReading => ({ plan: 'plus', windows: [
    { minutes: 300, remaining: short, resetsAt: (midnight + 18_000_000) / 1000 },
    { minutes: 10080, remaining: week, resetsAt: weeklyEnd / 1000 + drift },
  ] });
  quota.sample(account, reading(100, 52), now);
  now += 3_600_000;
  quota.setLimits([account], 16);
  const old = reading(49, 44);
  assert.deepEqual(quota.sample(account, old, now), {
    limit: 16, verified: true, limited: false, remaining: 44, midnight: 52, firstSettingBaseline: false, available: 8, resetAt: null,
  });
  now += 3000;
  const resetAt = now;
  assert.equal(otherEnvironment.sample(account, reading(100, 100, -1), now)?.resetAt, resetAt);
  quota.fail(account, now);
  quota.requireSend(account);
  now += 1000;
  assert.equal(quota.sample(account, old, resetAt - 1)?.remaining, 100);
  assert.equal(otherEnvironment.sample(account, old, now)?.remaining, 100);
  assert.equal(quota.view(account)?.midnight, 52);
  assert.equal(quota.view(account)?.available, 16);
  assert.deepEqual(quota.official(account)?.windows.map(window => window.remaining), [100, 100]);
  now += 65_000;
  otherEnvironment.sample(account, reading(98, 98), now);
  assert.equal(quota.view(account)?.available, 14);
  quota.setLimits([account], 15);
  assert.equal(quota.view(account)?.available, 13);
  assert.equal(quota.view(account)?.midnight, 52);
  now += 2000;
  otherEnvironment.fail(account, now);
  const delayed = quota.view(account);
  assert.equal(delayed?.remaining, 98);
  assert.ok(delayed && 'confirmedAt' in delayed);
  assert.equal(delayed.confirmedAt, now - 2000);
  assert.throws(() => quota.requireSend(account), { code: 'PRO_QUOTA_UNVERIFIED' });
  now += 3_600_001;
  assert.equal(quota.view(account)?.verified, false);
});

test('only the first setting can fill a missing midnight record', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const quota = new ProQuota(db);
  const account = 'e'.repeat(64);
  let now = Date.parse('2026-12-30T10:05:00+08:00');
  t.mock.method(Date, 'now', () => now);
  const remaining = (value: number) => ({ plan: 'plus', windows: [{ minutes: 10080, remaining: value, resetsAt: 1_799_072_400 }] });
  quota.setLimits([account], 16);
  assert.equal(quota.sample(account, remaining(52), now)?.firstSettingBaseline, true);
  now += 60_000;
  quota.setLimits([account], 15);
  const next = quota.sample(account, remaining(44), now);
  assert.equal(next?.midnight, 52);
  assert.equal(next?.available, 7);
  now = Date.parse('2026-12-31T10:05:00+08:00');
  quota.setLimits([account], 17);
  const followingDay = quota.sample(account, remaining(35), now);
  assert.equal(followingDay?.firstSettingBaseline, false);
  assert.equal(followingDay?.midnight, null);
  assert.equal(followingDay?.available, null);
});

test('an early official weekly restart remains verifiable after usage has already reduced the balance to 88%', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const quota = new ProQuota(db);
  const account = 'f'.repeat(64);
  const seconds = (time: string) => Date.parse(time) / 1000;
  let now = Date.parse('2026-12-30T09:05:00+08:00');
  t.mock.method(Date, 'now', () => now);
  const reading = (short: number, week: number, shortEnd: string, weekEnd: string): QuotaReading => ({ plan: 'plus', windows: [
    { minutes: 300, remaining: short, resetsAt: seconds(shortEnd) },
    { minutes: 10080, remaining: week, resetsAt: seconds(weekEnd) },
  ] });
  const prior = (week: number) => reading(49, week, '2026-12-30T13:18:55+08:00', '2027-01-05T09:09:08+08:00');
  const newCycle = (week: number) => reading(24, week, '2026-12-30T15:29:40+08:00', '2027-01-06T10:29:40+08:00');
  quota.setLimits([account], 16);
  assert.equal(quota.sample(account, prior(52), now)?.midnight, 52);
  now = Date.parse('2026-12-30T09:37:41+08:00');
  quota.sample(account, prior(44), now);
  now = Date.parse('2026-12-30T11:34:22+08:00');
  const unrelatedShortWindow = reading(24, 88, '2026-12-30T15:13:05+08:00', '2027-01-06T10:29:40+08:00');
  assert.equal(quota.sample(account, unrelatedShortWindow, now)?.verified, false);
  now += 1000;
  const resetAt = Date.parse('2026-12-30T10:29:40+08:00');
  assert.deepEqual(quota.sample(account, newCycle(88), now), {
    limit: 16, verified: true, limited: false, remaining: 88, midnight: 52, firstSettingBaseline: true, available: 4, resetAt,
  });
  quota.requireSend(account);
  now += 90_000;
  assert.equal(quota.sample(account, prior(44), now)?.remaining, 88);
  assert.equal(quota.view(account)?.verified, true);
  assert.throws(() => quota.requireSend(account), { code: 'PRO_QUOTA_UNVERIFIED' });
  now += 1000;
  assert.equal(quota.sample(account, newCycle(87), now)?.available, 3);
  assert.equal(quota.view(account)?.resetAt, resetAt);
  quota.requireSend(account);
});
