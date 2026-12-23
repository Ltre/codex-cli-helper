import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Accounts } from '../apps/server/accounts.js';
import { ClientActivity } from '../apps/server/client-activity.js';
import { gateway } from '../apps/server/gateway.js';
import { manager } from '../apps/server/manager.js';
import { Rollouts } from '../apps/server/rollouts.js';
import { worker } from '../apps/server/worker.js';

test('password rotation, milk records, expiry and disabled-account API isolation', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-account-status-'));
  const stateDir = path.join(root, 'state');
  await mkdir(stateDir);
  const accounts = new Accounts(path.join(stateDir, 'accounts.sqlite'));
  const app = await gateway({ host: '127.0.0.1', port: 0, stateDir, workerRegistry: root, managerSocket: '', secureCookie: false });
  try {
    const id = await accounts.create('account-fixture', 'Fixture old password');
    accounts.addEnvironment(id, 1001); accounts.setEnvironmentLabel(1001, '测试环境');
    const login = async (password: string) => await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'account-fixture', password } });
    const first = await login('Fixture old password');
    const headers = { cookie: first.cookies[0].name + '=' + first.cookies[0].value, 'x-csrf-token': first.json().csrf };
    const firstEnv = first.json().account.environments[0].id;
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().account.milk, 200);
    assert.deepEqual(accounts.adjustMilk(id, 450, 'fixture credit'), { milk: 650 });
    assert.deepEqual(accounts.adjustMilk(id, -30, 'fixture debit'), { milk: 620 });
    assert.throws(() => accounts.adjustMilk(id, -621, 'invalid'), /余额/);
    assert.equal(accounts.milkEntries(1, 150).total, 3);
    const rotation = await app.inject({ method: 'POST', url: '/api/account/password', headers,
      payload: { oldPassword: 'Fixture old password', password: 'abcdefg12', repeat: 'abcdefg12' } });
    assert.equal(rotation.statusCode, 200);
    assert.equal(rotation.json().account.milk, 620);
    assert.equal((await app.inject({ url: '/api/me', headers })).statusCode, 200);
    assert.equal((await login('Fixture old password')).statusCode, 401);
    accounts.configure(id, { enabled: false, reason: '测试说明', note: '仅管理员备注' });
    const disabled = await login('abcdefg12');
    assert.equal(disabled.statusCode, 200);
    assert.deepEqual(disabled.json().account, { id, username: 'account-fixture', admin: false, enabled: false, reason: '测试说明', environments: [], totpSetupRequired: false });
    const restricted = { cookie: disabled.cookies[0].name + '=' + disabled.cookies[0].value, 'x-csrf-token': disabled.json().csrf };
    for (const url of ['/api/prompts', '/api/files?environment=' + firstEnv, '/api/desktop/download', '/desktop-download']) {
      const response = await app.inject({ url, headers: restricted });
      assert.equal(response.statusCode, 403);
      assert.equal(response.json().code, 'ACCOUNT_UNAVAILABLE');
    }
    accounts.configure(id, { enabled: true, expiresAt: Date.now() - 1 });
    assert.equal((await app.inject({ url: '/api/me', headers: restricted })).json().account.reason, '该账号已到期');
    const audit = new ClientActivity(accounts.db);
    for (let i = 0; i < 151; i++) audit.record(String(id), 'upload', firstEnv);
    const page = audit.page(1, 150), remainder = audit.page(2, 150);
    assert.equal(page.records.length, 150);
    assert.equal(page.records[0].label, '测试环境');
    assert.equal(page.records.length + remainder.records.length, page.total);
    assert.equal(new Set([...page.records, ...remainder.records].map(record => record.id)).size, page.total);
  } finally { await app.close(); accounts.close(); await rm(root, { recursive: true, force: true }); }
});

test('uploads validate MKV and continue after a partial request without duplicate publication', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-chunk-')), env = 'a'.repeat(32);
  const app = await worker({ uid: process.getuid?.() ?? 1000, homeDir: root, socket: '', sessionsDir: path.join(root, 'sessions'),
    uploadDir: path.join(root, 'mydir/codex/upload'), trashDir: path.join(root, 'trash'), stateDir: path.join(root, 'state') });
  const headers = { 'x-codex-environment': env };
  const start = (name: string, size: number, mime: string, id = randomUUID()) => app.inject({ method: 'POST', url: '/uploads/chunks', headers, payload: { id, name, size, mime } });
  const write = (route: string, offset: number, payload: Buffer, owner = env) => app.inject({
    method: 'PUT', url: route + '?offset=' + offset, headers: { 'x-codex-environment': owner, 'content-type': 'application/octet-stream' }, payload });
  try {
    const video = await readFile(new URL('./fixtures/q208-2-video.mkv', import.meta.url));
    const invalid = await start('large.mkv', 50_000_001, 'video/x-matroska');
    assert.equal(invalid.statusCode, 413);
    assert.equal((await start('blocked.exe', 20, 'application/octet-stream')).statusCode, 415);
    const { id } = (await start('clip.mkv', video.length, 'video/x-matroska')).json();
    const route = '/uploads/chunks/' + id;
    assert.equal((await write(route, 0, video, 'b'.repeat(32))).statusCode, 404);
    assert.equal((await write(route, 0, video.subarray(0, 10))).statusCode, 400);
    assert.equal((await write(route, 0, video)).json().received, video.length);
    assert.equal((await write(route, 0, video)).json().received, video.length);
    const finish = () => app.inject({ method: 'POST', url: route + '/finish', headers, payload: {} });
    const result = await finish();
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(await readFile(result.json().realPath), video);
    const retry = await finish();
    assert.equal(retry.json().path, result.json().path);
    assert.equal(retry.headers['x-codex-upload-replayed'], '1');
    const text = Buffer.alloc(2 * 1024 ** 2 + 128, 'x');
    const larger = (await start('two-parts.txt', text.length, 'text/plain')).json();
    const destination = '/uploads/chunks/' + larger.id;
    assert.equal((await write(destination, 0, text.subarray(0, larger.chunkSize))).json().received, larger.chunkSize);
    assert.equal((await start('two-parts.txt', text.length, 'text/plain', larger.id)).json().received, larger.chunkSize);
    assert.equal((await write(destination, larger.chunkSize, text.subarray(larger.chunkSize))).json().received, text.length);
    assert.equal((await app.inject({ method: 'POST', url: destination + '/finish', headers, payload: {} })).json().size, text.length);
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});

test('history starts at its tail, pages without duplication and preserves the forward cursor', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-tail-'));
  const rollouts = new Rollouts(root), file = path.join(root, 'rollout-2026-12-08-fixture.jsonl');
  const line = (i: number) => JSON.stringify({ timestamp: '2026-12-08T00:00:00Z', type: 'event_msg', payload: { type: 'user_message', message: String(i) } }) + '\n';
  try {
    await writeFile(file, Array.from({ length: 67 }, (_, i) => line(i)).join('') + line(67).slice(0, 19));
    const [session] = await rollouts.list();
    const latest = await rollouts.recent(session.id, 25);
    assert.equal(latest.events.length, 25);
    assert.equal(latest.events[0].text, '42');
    assert.equal(latest.events.at(-1)?.text, '66');
    const older = await rollouts.recent(session.id, 25, latest.older!, latest.generation);
    assert.equal(older.events.length, 25);
    assert.equal(older.events[0].text, '17');
    assert.equal(older.events.at(-1)?.text, '41');
    const first = await rollouts.recent(session.id, 25, older.older!, latest.generation);
    assert.equal(first.events.length, 17);
    assert.equal(first.older, null);
    await appendFile(file, line(67).slice(19));
    assert.equal((await rollouts.events(session.id, latest.cursor, latest.generation)).events[0].text, '67');
  } finally { await rollouts.close(); await rm(root, { recursive: true, force: true }); }
});

test('manager stop hands off only a fixed UID and start-time process identity', async () => {
  const calls: string[] = [];
  const app = manager(async (_entry, input) => { calls.push(input); return { code: 0, output: '{"pid":2345,"stopped":true}' }; });
  try {
    for (const process of ['-1:123', '2345', '2345:2; id', '0:123']) {
      const result = await app.inject({ method: 'POST', url: '/customers/stop', payload: { uid: 1001, process } });
      assert.equal(result.statusCode, 400);
    }
    assert.equal(calls.length, 0);
    const result = await app.inject({ method: 'POST', url: '/customers/stop', payload: { uid: 1001, process: '2345:600' } });
    assert.equal(result.statusCode, 200);
    assert.deepEqual(calls, ['customer-stop 1001 2345:600\n']);
  } finally { await app.close(); }
});
