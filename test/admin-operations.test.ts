import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Accounts } from '../apps/server/accounts.js';
import { BusinessAudit } from '../apps/server/business-audit.js';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { parseLinuxUsers, bindable } from '../apps/server/linux-users.js';
import { gateway } from '../apps/server/gateway.js';
import { manager } from '../apps/server/manager.js';
import { totpCode } from '../apps/server/totp.js';
import { Files } from '../apps/server/files.js';
import { server } from '../apps/server/http.js';

test('Linux identity filtering excludes root primary/supplementary group and deployment identities', () => {
  const users = parseLinuxUsers('root:x:0:0:root:/root:/bin/bash\nalice:x:1000:1000::/home/alice:/bin/bash\nprimary:x:1001:0::/home/primary:/bin/bash\nsecondary:x:1002:1002::/home/secondary:/bin/bash\ncodex-web-deploy:x:1004:1004::/home/codex-web-deploy:/bin/bash\ncodex-user-example:x:1005:1005:Codex Web customer:/home/codex-user-example:/bin/bash', 'root:x:0:secondary\nalice:x:1000:\n');
  assert.deepEqual(users.filter(bindable).map(u => u.username), ['alice', 'codex-user-example']);
  assert.equal(users[5].managed, true);
});

test('Web deletion enforces unbinding, revokes login and keeps audit independently', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'account-delete-')), a = new Accounts(path.join(dir, 'accounts.sqlite'));
  try {
    const id = await a.create('alice', 'test password 123'), login = await a.login('alice', 'test password 123');
    a.bind(id, 1001); assert.throws(() => a.remove(id), /先解除/); assert.ok(a.get(id));
    a.bind(id, null); const fresh = await a.login('alice', 'test password 123');
    const audit = new BusinessAudit(a.db);
    await audit.start(1, 'Web 客户账号管理', { accountId: id }).run('删除 Web 客户账号', () => a.remove(id));
    assert.equal(a.get(id), undefined); assert.equal(a.session(fresh.token), undefined); assert.equal(a.session(login.token), undefined); assert.equal(audit.list(Number.MAX_SAFE_INTEGER).records.length, 1);
  } finally { a.close(); await rm(dir, { recursive: true, force: true }); }
});

test('Admin API audits semantic steps and only offers or binds managed ordinary users', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'admin-api-')); await mkdir(path.join(dir, 'registry'));
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\codex-web-' + randomUUID() : path.join(dir, 'manager.sock');
  const fakeManager = createServer((req, res) => {
    req.resume(); res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ linuxUser: 'codex-user-alice', uid: 1003, workerPrepared: false }));
  });
  await new Promise<void>(resolve => fakeManager.listen(socket, resolve));
  const identities = async () => parseLinuxUsers('codex-user-alice:x:1003:1003:Codex Web customer:/home/codex-user-alice:/bin/bash\nbad:x:1004:0::/home/bad:/bin/bash\nlegacy:x:1005:1005::/home/legacy:/bin/bash', 'root:x:0:');
  await writeFile(path.join(dir, 'registry', '1003.json'), '{}');
  await writeFile(path.join(dir, 'registry', '1005.json'), '{}');
  const db = new Accounts(path.join(dir, 'accounts.sqlite'));
  const legacyId = await db.create('older-user', 'another example password');
  db.bind(legacyId, 1005);
  const app = await gateway({ host: '127.0.0.1', port: 3211, stateDir: dir, workerRegistry: path.join(dir, 'registry'), managerSocket: socket }, dir, 'admin', async () => true, identities);
  const headers: Record<string, string> = { host: '127.0.0.1:24688' };
  try {
    const setup = await app.inject({ method: 'POST', url: '/api/admin/totp/start', headers });
    const value = setup.json(); headers.cookie = setup.cookies[0].name + '=' + setup.cookies[0].value; headers['x-csrf-token'] = value.csrf;
    const bound = await app.inject({ method: 'POST', url: '/api/admin/totp/confirm', headers, payload: { totp: totpCode(value.secret, Math.floor(Date.now() / 30000)) } });
    headers.cookie = bound.cookies[0].name + '=' + bound.cookies[0].value; headers['x-csrf-token'] = bound.json().csrf;
    const created = await app.inject({ method: 'POST', url: '/api/admin/accounts', headers, payload: { username: 'alice', password: 'audit secret password 123' } }); assert.equal(created.statusCode, 200);
    const id = created.json().id;
    const rejected = await app.inject({ method: 'PUT', url: '/api/admin/accounts/' + id + '/binding', headers, payload: { uid: 1004 } }); assert.equal(rejected.statusCode, 403);
    assert.equal((await app.inject({ method: 'PUT', url: '/api/admin/accounts/' + id + '/binding', headers, payload: { uid: 1005 } })).statusCode, 403);
    const offered = (await app.inject({ url: '/api/admin/workers', headers })).json().workers;
    assert.deepEqual(offered.map((u: {uid: number}) => u.uid), [1003]);
    const masked = (await app.inject({ url: '/api/admin/accounts', headers })).json().accounts.find((a: {id: number}) => a.id === legacyId);
    assert.equal(masked.legacyBinding, true); assert.equal(masked.linuxUser, null); assert.equal(masked.worker_uid, null);
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/admin/accounts/' + legacyId, headers })).statusCode, 409);
    assert.equal((await app.inject({ method: 'PUT', url: '/api/admin/accounts/' + legacyId + '/binding', headers, payload: { uid: null } })).statusCode, 200);
    assert.equal(db.get(legacyId)?.worker_uid, null);
    assert.equal((await app.inject({ url: '/api/admin/linux-users', headers })).json().users[0].username, 'codex-user-alice');
    const provision = await app.inject({ method: 'POST', url: '/api/admin/provision', headers, payload: { accountId: id, linuxUser: 'codex-user-alice', password: 'test Linux password' } });
    assert.equal(provision.json().bound, false);
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/admin/accounts/' + id, headers, payload: { enabled: false, password: 'updated example password' } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/admin/accounts/' + id, headers })).statusCode, 200);
    const audit = await app.inject({ url: '/api/admin/audit', headers }); assert.equal(audit.statusCode, 200);
    const records = audit.json().records;
    assert.ok(records.every((row: any) => row.ip === '127.0.0.1'));
    assert.deepEqual(records.find((r: any) => r.groupName === '创建客户 Linux 环境').steps, [{ action: '创建 Linux 用户', outcome: 'succeeded' }, { action: '绑定 Web 客户与 Linux 用户', outcome: 'skipped' }]);
    assert.ok(records.some((r: any) => r.steps.some((s: any) => s.action === '删除 Web 客户账号' && s.outcome === 'succeeded')));
    assert.ok(records.some((r: any) => r.steps.length === 2 && r.steps[0].action === '修改 Web 客户密码' && r.steps[1].action === '停用 Web 客户账号'));
    assert.ok(records.some((r: any) => r.steps.some((s: any) => s.action === '绑定 Web 客户与 Linux 用户' && s.outcome === 'failed')));
    await app.inject({ url: '/api/admin/accounts', headers });
    assert.equal((await app.inject({ url: '/api/admin/audit', headers })).body, audit.body);
    for (const secret of ['audit secret password 123', 'test Linux password', 'updated example password', value.secret, value.csrf, headers.cookie, '/api/admin/']) assert.ok(!audit.body.includes(secret));
  } finally { await app.close(); db.close(); await new Promise<void>(resolve => fakeManager.close(() => resolve())); await rm(dir, { recursive: true, force: true }); }
});

test('Customer cleanup rejects injected UIDs/tokens before calling privileged entry', async () => {
  const calls: any[] = []; const app = manager(async (entry, input) => { calls.push({ entry, input }); return { code: 0, output: '{"uid":1003,"blockers":[]}' }; });
  try {
    for (const payload of [{ uid: 0 }, { uid: '1003;rm -rf /' }, { uid: 1003, confirmation: 'a\nstop' }, { uid: 1003 }]) assert.equal((await app.inject({ method: 'POST', url: '/customers/delete', payload })).statusCode, 400);
    assert.equal(calls.length, 0);
    assert.equal((await app.inject({ method: 'POST', url: '/customers/scan', payload: { uid: 1003 } })).statusCode, 200);
    assert.deepEqual(calls, [{ entry: 'manage-services', input: 'customer-scan 1003\n' }]);
  } finally { await app.close(); }
});

test('Worker controls send only an explicit operation and ordinary UID to the privileged helper', async () => {
  const calls: any[] = [];
  const app = manager(async (entry, input) => { calls.push({ entry, input }); return { code: 0, output: '' }; });
  try {
    for (const payload of [{ uid: 0, action: 'stop' }, { uid: 65534, action: 'start' },
      { uid: '1003\n1004', action: 'stop' }, { uid: 1003, action: 'restart; other' }]) {
      assert.equal((await app.inject({ method: 'POST', url: '/workers/service', payload })).statusCode, 400);
    }
    assert.deepEqual(calls, []);
    for (const action of ['start', 'stop', 'restart']) {
      const result = await app.inject({ method: 'POST', url: '/workers/service', payload: { uid: 1003, action } });
      assert.equal(result.statusCode, 200);
    }
    assert.deepEqual(calls, ['start', 'stop', 'restart'].map(action => ({ entry: 'manage-services', input: `worker-${action} 1003\n` })));
  } finally { await app.close(); }
});

test('Directory trash retains contents; cross-mount failure reports specific safe diagnostic', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'directory-trash-'));
  const f = await Files.create({ uid: process.getuid?.() ?? 1000, socket: '', homeDir: dir, sessionsDir: dir, uploadDir: path.join(dir, 'upload'), trashDir: path.join(dir, 'trash'), stateDir: path.join(dir, 'state') });
  const app = server(); app.get('/cross-mount', async () => { throw Object.assign(new Error('/secret/path'), { code: 'EXDEV' }); });
  try {
    await f.mkdir('new-folder'); await writeFile(path.join(dir, 'upload/new-folder/example.txt'), 'preserve');
    const result = await f.remove('new-folder'); assert.equal(await readFile(path.join(dir, 'trash', result.id, 'example.txt'), 'utf8'), 'preserve');
    const error = await app.inject('/cross-mount'); assert.equal(error.statusCode, 409); assert.match(error.json().error, /不同挂载/); assert.ok(!error.body.includes('/secret/path'));
  } finally { await app.close(); await f.close(); await rm(dir, { recursive: true, force: true }); }
});
