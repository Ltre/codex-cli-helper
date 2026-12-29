import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Accounts } from '../apps/server/accounts.js';
import { CodexPool } from '../apps/server/codex-pool.js';
import { quotaPlan, quotaView } from '../apps/server/codex.js';
import { gateway } from '../apps/server/gateway.js';
import { totpCode } from '../apps/server/totp.js';

test('admin quota applies to the posted IDs only and initializes the first verified reading per account', async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'q261229-quota-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  let now = Date.parse('2026-12-29T12:31:00+08:00');
  t.mock.method(Date, 'now', () => now);
  const [a, b, c, free] = ['a', 'b', 'c', 'd'].map(value => value.repeat(64));
  const remaining = new Map([[a, 75], [b, 48], [c, 62]]);
  const observations: string[] = [];
  let bUnavailable = true;
  t.mock.method(CodexPool.prototype, 'quotaReading', async (id: string) => {
    observations.push(id);
    if (id === b && bUnavailable) throw new Error('fixture service unavailable');
    const result = { rateLimitsByLimitId: { codex: { planType: 'plus',
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: null },
      secondary: { usedPercent: 100 - remaining.get(id)!, windowDurationMins: 10080, resetsAt: null },
    } } };
    return { plan: quotaPlan(result, undefined), windows: quotaView(result).windows };
  });
  const admin = await gateway({ host: '127.0.0.1', port: 3211, stateDir, workerRegistry: path.join(stateDir, 'registry'), managerSocket: '' },
    path.join(stateDir, 'web'), 'admin', async () => true, async () => []);
  const catalog = new DatabaseSync(path.join(stateDir, 'codex-pool', 'pool.sqlite'));
  const accountDb = new DatabaseSync(path.join(stateDir, 'accounts.sqlite'));
  try {
    for (const id of [a, b, c, free]) catalog.prepare('INSERT INTO pool_accounts(id,metadata) VALUES(?,?)')
      .run(id, JSON.stringify({ id, type: 'chatgpt', plan: id === free ? 'free' : 'plus' }));
    accountDb.exec('CREATE TABLE pro_quota_config(id INTEGER PRIMARY KEY,limit_points REAL NOT NULL); INSERT INTO pro_quota_config VALUES(1,3)');
    const headers = { host: '127.0.0.1:24688' };
    const setup = await admin.inject({ method: 'POST', url: '/api/admin/totp/start', headers });
    assert.equal(setup.statusCode, 200);
    const proof = await admin.inject({ method: 'POST', url: '/api/admin/totp/confirm', headers: {
      ...headers, cookie: String(setup.headers['set-cookie']).split(';')[0], 'x-csrf-token': setup.json().csrf,
    }, payload: { totp: totpCode(setup.json().secret, Math.floor(now / 30_000)) } });
    assert.equal(proof.statusCode, 200);
    const session = { ...headers, cookie: String(proof.headers['set-cookie']).split(';')[0], 'x-csrf-token': proof.json().csrf };
    const save = (payload: object) => admin.inject({ method: 'PUT', url: '/api/admin/codex-pool/daily-limit', headers: session, payload });
    const list = async () => (await admin.inject({ url: '/api/admin/codex-pool', headers: session })).json().accounts;
    assert.equal((await list()).find((row: any) => row.id === c).quota.limit, null);
    assert.equal((await save({ limit: 7 })).statusCode, 400);
    assert.equal((await save({ limit: 7, ids: [a, free] })).statusCode, 409);
    const first = await save({ limit: 12, ids: [a, b] });
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(observations.sort(), [a, b]);
    const changed = first.json().accounts;
    assert.equal(changed[0].quota.available, 12);
    assert.equal(changed[0].quota.midnight, 75);
    assert.equal(changed[0].quota.firstSettingBaseline, true);
    assert.equal(changed[1].quota.verified, false);
    assert.equal(changed[1].quota.available, null);
    bUnavailable = false;
    const retry = await save({ limit: 12, ids: [b] });
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal(retry.json().accounts[0].quota.midnight, 48);
    const states = await list();
    assert.deepEqual(states.map((row: any) => [row.id, row.quota?.limit]), [[a, 12], [b, 12], [c, null], [free, undefined]]);
    assert.deepEqual(accountDb.prepare('SELECT account,limit_points,initial_remaining FROM pro_quota_account_limits ORDER BY account').all()
      .map(row => [row.account, row.limit_points, row.initial_remaining]), [[a, 12, 75], [b, 12, 48]]);

    const clients = new Accounts(path.join(stateDir, 'accounts.sqlite'));
    try {
      const name = 'customer-totp-fixture', password = 'fixture password';
      const id = await clients.create(name, password);
      const client = await clients.login(name, password);
      assert.ok('token' in client);
      const firstKey = clients.beginTotp(id, client.token, true).secret;
      const code = (key: string) => totpCode(key, Math.floor(now / 30_000));
      clients.confirmTotp(id, client.token, code(firstKey), true);
      now += 30_000;
      const secondKey = clients.beginTotp(id, client.token, true, true).secret;
      clients.confirmTotp(id, client.token, code(secondKey), true, true, code(firstKey));
      const root = '/api/admin/accounts/' + id + '/totp';
      const listed = await admin.inject({ url: root, headers: session });
      const [first, second] = listed.json().keys;
      assert.deepEqual(Object.keys(first).sort(), ['boundAt', 'id']);
      const route = root + '/keys/' + first.id + '/unbind';
      assert.equal((await admin.inject({ method: 'POST', url: route, headers: { ...headers, cookie: session.cookie } })).statusCode, 403);
      const removed = await admin.inject({ method: 'POST', url: route, headers: session });
      assert.equal(removed.statusCode, 200);
      assert.deepEqual(removed.json().keys, [second]);
      assert.equal((await admin.inject({ method: 'POST', url: route, headers: session })).statusCode, 409);
      const cleared = await admin.inject({ method: 'POST', url: root + '/unbind', headers: session });
      assert.equal(cleared.json().enabled, false);
      assert.equal(clients.session(client.token)?.csrf, client.csrf);
    } finally { clients.close(); }
  } finally {
    accountDb.close();
    catalog.close();
    await admin.close();
  }
});
