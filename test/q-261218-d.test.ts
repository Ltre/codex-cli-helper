import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Accounts } from '../apps/server/accounts.js';
import { ClientActivity } from '../apps/server/client-activity.js';
import { DirectoryChanges } from '../apps/server/directory-changes.js';
import { FileGuard } from '../apps/server/guard.js';
import { gateway } from '../apps/server/gateway.js';
import { encodeSecret, totpCode } from '../apps/server/totp.js';

test('first successful customer web login credits 200g and records it once', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-first-login-'));
  const accounts = new Accounts(path.join(root, 'accounts.sqlite'));
  const activity = new ClientActivity(accounts.db);
  const app = await gateway({ host: '127.0.0.1', port: 0, stateDir: root, workerRegistry: root, managerSocket: '' });
  const password = 'fixture login password';
  const login = (username: string, headers?: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/api/login', headers, payload: { username, password } });
  try {
    const id = await accounts.create('first-login', password);
    assert.equal((await login('first-login', { 'user-agent': 'Go-http-client/1.1' })).json().account.milk, 0);
    assert.equal((await login('first-login', { 'x-codex-client': 'desktop' })).json().account.milk, 0);
    const responses = await Promise.all([login('first-login'), login('first-login')]);
    for (const response of responses) {
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().account.milk, 200);
    }
    const headers = { cookie: 'session=' + responses[0].cookies[0].value };
    const wallet = await app.inject({ url: '/api/account/milk', headers });
    assert.equal(wallet.statusCode, 200);
    const rewards = wallet.json().entries.filter((item: { purpose: string }) => item.purpose === '首次登录体验奖励');
    assert.equal(rewards.length, 1);
    assert.equal(rewards[0].delta, 200);
    assert.equal(accounts.milkBilling.wallet(id).balance, 200);

    const returning = await accounts.create('returning-web', password);
    activity.record(String(returning), 'web_login', '');
    assert.equal((await login('returning-web')).json().account.milk, 0);

    const restricted = await accounts.create('restricted-web', password);
    accounts.configure(restricted, { enabled: false });
    await login('restricted-web');
    assert.equal(accounts.milkBilling.wallet(restricted).balance, 0);
    accounts.configure(restricted, { enabled: true });
    assert.equal((await login('restricted-web')).json().account.milk, 200);

    const secured = await accounts.create('secured-web', password);
    const key = encodeSecret(Buffer.alloc(20, 7));
    accounts.db.prepare('UPDATE accounts SET totp_secret=? WHERE id=?').run(key, secured);
    const { challenge } = (await login('secured-web')).json();
    assert.ok(challenge);
    assert.equal(accounts.milkBilling.wallet(secured).balance, 0);
    const completed = await app.inject({ method: 'POST', url: '/api/login',
      payload: { challenge, totp: totpCode(key, Math.floor(Date.now() / 30_000)) } });
    assert.equal(completed.statusCode, 200);
    assert.equal(completed.json().account.milk, 200);
  } finally { await app.close(); accounts.close(); await rm(root, { recursive: true, force: true }); }
});

test('directory changes notify shared waiters and keep the revision stable while idle', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-directory-events-'));
  const guard = await new FileGuard(root).init();
  const changes = new DirectoryChanges(guard, 400);
  const signal = new AbortController().signal;
  const folder = path.join(root, 'selected');
  await mkdir(folder);
  const file = path.join(folder, 'hello.txt');
  try {
    let { revision } = await changes.wait('selected', undefined, signal);
    assert.deepEqual(await changes.wait('selected', revision, signal), { revision });
    for (const change of [() => writeFile(file, 'first'), () => writeFile(file, 'changed'), () => rm(file)]) {
      const waiters = [changes.wait('selected', revision, signal), changes.wait('selected', revision, signal)];
      await change();
      const [first, second] = await Promise.all(waiters);
      assert.notEqual(first.revision, revision);
      assert.deepEqual(second, first);
      revision = first.revision;
    }
    await rename(folder, path.join(root, 'moved'));
    await mkdir(folder);
    const replacement = await changes.wait('selected', revision, signal);
    assert.notEqual(replacement.revision, revision);
    await assert.rejects(changes.wait('../outside', undefined, signal));
    const cancellation = new AbortController();
    const pending = changes.wait('selected', replacement.revision, cancellation.signal).catch(error => {
      // 取消可能发生在目录检查完成前，也可能发生在订阅登记后。
      assert.equal(error, cancellation.signal.reason);
    });
    await changes.wait('selected', undefined, signal);
    cancellation.abort();
    await pending;
  } finally { changes.close(); await guard.close(); await rm(root, { recursive: true, force: true }); }
});
