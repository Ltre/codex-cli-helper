import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Accounts } from '../apps/server/accounts.js';
import { ProQuota } from '../apps/server/pro-quota.js';
import { totpCode } from '../apps/server/totp.js';

test('account quota uses the weekly window, shares limits, and preserves midnight across official reset', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const quota = new ProQuota(db), concurrent = new ProQuota(db);
  const account = 'a'.repeat(64), free = 'b'.repeat(64), other = 'c'.repeat(64);
  const midnight = Date.parse('2026-12-29T00:00:00+08:00'), boundary = midnight + 180_000;
  let now = midnight;
  t.mock.method(Date, 'now', () => now);
  const reading = (remaining: number, resetsAt = boundary, plan = 'plus') => ({ plan, windows: [
    { minutes: 300, remaining: 0, resetsAt: (midnight + 18_000_000) / 1000 },
    { minutes: 10080, remaining, resetsAt: resetsAt / 1000 },
  ] });
  assert.equal(quota.sample(account, reading(90), now)?.midnight, 90);
  assert.equal(quota.sample(free, reading(84, boundary, 'free'), now), undefined);
  assert.equal(quota.sample(other, reading(57), now)?.available, 16);
  now += 120_000;
  assert.equal(concurrent.sample(account, reading(74), now)?.limited, true);
  assert.throws(() => quota.requireSend(account), { code: 'PRO_QUOTA_LIMIT' });
  quota.requireSend(other);
  quota.setLimit(20);
  assert.equal(concurrent.view(account)?.available, 4);
  quota.setLimit(16);
  assert.equal(quota.sample(account, reading(89), now + 1, now + 1)?.verified, false);
  assert.throws(() => concurrent.requireSend(account), { code: 'PRO_QUOTA_LIMIT' });
  assert.equal(quota.sample(account, reading(72), now - 1)?.verified, false);
  now = boundary + 1000;
  const nextWeek = boundary + 604_800_000;
  assert.deepEqual(quota.sample(account, reading(99, nextWeek), now), {
    verified: true, limited: false, remaining: 99, midnight: 90, available: 15, resetAt: boundary,
  });
  quota.setLimit(0);
  assert.throws(() => quota.requireSend(account), { code: 'PRO_QUOTA_LIMIT' });
  quota.requireSend(free);
  quota.setLimit(100);
  now = midnight + 86_400_000;
  assert.equal(quota.due(account, now, false), true);
  assert.equal(quota.sample(account, reading(80, nextWeek), now)?.midnight, 80);
  assert.equal(quota.view(account)?.resetAt, null);
  assert.throws(() => quota.setLimit(101));
});

test('both TOTP secrets work, and removing the first preserves the second and its replay counter', async t => {
  const store = new Accounts(':memory:');
  t.after(() => store.close());
  let now = 1_798_499_040_000;
  t.mock.method(Date, 'now', () => now);
  const next = () => { now += 30_000; };
  const code = (secret: string) => totpCode(secret, Math.floor(now / 30_000));
  const password = 'fixture password only';
  const id = await store.create('multi-key-fixture', password);
  const session = await store.login('multi-key-fixture', password);
  assert.ok('token' in session);
  const first = store.beginTotp(id, session.token, true).secret;
  store.confirmTotp(id, session.token, code(first), true);
  next();
  const second = store.beginTotp(id, session.token, true, true).secret;
  assert.throws(() => store.confirmTotp(id, session.token, code(second), true, true, 'invalid'));
  const added = store.confirmTotp(id, session.token, code(second), true, true, code(first));
  assert.equal(added.token, session.token);
  assert.equal(added.csrf, session.csrf);
  assert.throws(() => store.verifyClientTotp(id, code(first)), /已使用/);
  next();
  const [original, kept] = store.totpInfo(id).keys!;
  assert.deepEqual([Object.keys(original), Object.keys(kept)], [['boundAt'], ['boundAt']]);
  const logIn = async (value: string) => {
    const result = await store.login('multi-key-fixture', password, true);
    assert.ok('challenge' in result);
    return store.loginClientTotp(result.challenge, value);
  };
  const oldSession = await logIn(code(first));
  const extraSession = await logIn(code(second));
  await assert.rejects(logIn(code(second)), /已使用/);
  assert.throws(() => store.unbindTotp(id, code(first)), /已使用/);
  next();
  store.unbindTotp(id, code(first));
  assert.deepEqual(store.totpInfo(id).keys, [kept]);
  assert.ok(store.session(session.token)?.totp_secret);
  assert.equal(store.session(oldSession.token)?.csrf, oldSession.csrf);
  assert.equal(store.session(extraSession.token)?.csrf, extraSession.csrf);
  await assert.rejects(logIn(totpCode(second, Math.floor(now / 30_000) - 1)), /已使用/);
  await assert.rejects(logIn(code(first)), /TOTP无效/);
  await logIn(code(second));
  next();
  const third = store.beginTotp(id, session.token, true, true).secret;
  store.confirmTotp(id, session.token, code(third), true, true, code(second));
  next();
  store.unbindTotp(id, code(third));
  assert.deepEqual(store.totpInfo(id).keys, [kept]);
  store.unbindTotp(id, code(second));
  assert.equal(store.totpInfo(id).enabled, false);
  assert.equal(store.session(oldSession.token)?.csrf, oldSession.csrf);
  const fourth = store.beginTotp(id, session.token, true).secret;
  store.confirmTotp(id, session.token, code(fourth), true);
  next();
  const fifth = store.beginTotp(id, session.token, true, true).secret;
  store.confirmTotp(id, session.token, code(fifth), true, true, code(fourth));
  store.unbindTotp(id, undefined, true);
  assert.equal(store.totpInfo(id).enabled, false);
  assert.equal(store.session(oldSession.token)?.csrf, oldSession.csrf);
  assert.equal(store.session(extraSession.token)?.csrf, extraSession.csrf);
});
