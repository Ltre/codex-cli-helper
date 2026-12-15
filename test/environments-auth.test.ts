import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Accounts } from '../apps/server/accounts.js';
import { CodexAccount } from '../apps/server/codex-account.js';
import type { Codex } from '../apps/server/codex.js';
import { gateway } from '../apps/server/gateway.js';

test('Legacy binding migration, revocation and prompt ownership keep environments separate', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'codex-environment-fixture-'));
  const registry = path.join(temp, 'registry');
  await mkdir(registry);
  const db = new Accounts(path.join(temp, 'accounts.sqlite'));
  let app: Awaited<ReturnType<typeof gateway>> | undefined;
  try {
    const first = await db.create('first-customer', 'fixture password 123');
    const second = await db.create('second-customer', 'fixture password 456');
    db.db.prepare('UPDATE accounts SET worker_uid=1010 WHERE id=?').run(first);
    app = await gateway({ host: '127.0.0.1', port: 0, stateDir: temp, workerRegistry: registry, managerSocket: 'unused' }, temp);
    const old = db.environments(first)[0];
    assert.equal(old.uid, 1010);
    db.runtimeSlots.assignFree(first, old.id);
    assert.throws(() => db.addEnvironment(first, 1011, true), /槽位已满/);
    db.adjustMilk(first, 2400, '租用槽位夹具');
    db.runtimeSlots.purchase(first, { operation: 'd'.repeat(36), slots: 1, months: 1, expected: 1200 });
    db.addEnvironment(first, 1011, true);
    assert.throws(() => db.addEnvironment(second, 1010), /已经绑定/);
    db.addEnvironment(second, 1012);
    db.setEnvironmentLabel(1011, '备用账号');
    const other = db.environments(second)[0];
    const setup = await db.login('first-customer', 'fixture password 123');
    const headers = { cookie: 'session=' + setup.token, 'x-csrf-token': setup.csrf };
    const me = (await app.inject({ url: '/api/me', headers })).json().account;
    assert.equal(me.environments[1].label, '备用账号');
    assert.ok(!('uid' in me.environments[0]));
    assert.equal((await app.inject({ url: '/api/sessions?environment=' + other.id, headers })).statusCode, 403);
    assert.equal((await app.inject({ url: '/api/codex/account?environment=' + other.id, headers })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/linux-users/1010/terminal', headers })).statusCode, 404);
    const saved = (await app.inject({ method: 'POST', url: '/api/prompts', headers, payload: { text: '保存这个提示词' } })).json();
    const foreign = db.saveSnippet(second, '另一个账号的词');
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/prompts/' + foreign.id, headers })).statusCode, 404);
    assert.deepEqual((await app.inject({ url: '/api/prompts', headers })).json().prompts, [saved]);
    db.removeEnvironment(first, old.id);
    assert.equal((await app.inject({ url: '/api/sessions?environment=' + old.id, headers })).statusCode, 403);
    assert.equal(db.get(first)?.worker_uid, 1011);
    assert.equal(db.session(setup.token)?.id, first);
    assert.throws(() => db.remove(first), /先解除/);
  } finally {
    await app?.close();
    db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('Device-code attempt survives status reads and is only visible to its binding', async () => {
  class Fixture extends EventEmitter {
    closed = false;
    ready = Promise.resolve();
    signedIn = false;
    starts = 0;
    async request(method: string, params: any) {
      if (method === 'account/read') return this.signedIn ? { account: { type: 'chatgpt' } } : { requiresOpenaiAuth: true };
      if (method === 'account/login/start') {
        assert.equal(params.type, 'chatgptDeviceCode');
        this.starts++;
        return { loginId: 'fixture-attempt', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'FIXTURE-CODE' };
      }
      return {};
    }
    close() { this.closed = true; this.emit('disconnect'); }
  }
  const fixture = new Fixture();
  const auth = new CodexAccount(() => fixture as unknown as Codex);
  try {
    assert.deepEqual(await auth.status('one'), { status: 'required' });
    assert.equal((await auth.start('device', undefined, 'one')).code, 'FIXTURE-CODE');
    assert.equal((await auth.status('one')).status, 'pending');
    assert.equal((await auth.start('device', undefined, 'one')).status, 'pending');
    assert.deepEqual(await auth.status('two'), { status: 'required' });
    await auth.cancel('two');
    assert.equal((await auth.status('one')).status, 'pending');
    assert.equal(fixture.starts, 1);
    fixture.signedIn = true;
    fixture.emit('notification', { method: 'account/login/completed', params: { loginId: 'fixture-attempt', success: true } });
    assert.deepEqual(await auth.status('one'), { status: 'ready' });
  } finally { auth.close(); }
});
