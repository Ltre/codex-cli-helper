import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, readdir, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Accounts } from '../apps/server/accounts.js';
import { Files } from '../apps/server/files.js';
import { FileGuard, parts } from '../apps/server/guard.js';
import { Rollouts } from '../apps/server/rollouts.js';
import { gateway } from '../apps/server/gateway.js';
import { manager } from '../apps/server/manager.js';
import { worker } from '../apps/server/worker.js';

async function temporary() { return mkdtemp(path.join(tmpdir(), 'codex-web-test-')); }
test('bootstrap concurrency, session revocation and binding uniqueness', async () => {
  const dir = await temporary(), a = new Accounts(path.join(dir, 'accounts.sqlite'));
  try {
    const results = await Promise.allSettled([a.bootstrap('admin-one', 'Strong password ONE'), a.bootstrap('admin-two', 'Strong password TWO')]);
    assert.equal(results.filter(x => x.status === 'fulfilled').length, 1); assert.equal(a.count(), 1);
    const id = await a.create('alice', 'Alice password 123'), second = await a.create('bob', 'Bob password 456');
    const login = await a.login('alice', 'Alice password 123'); assert.equal(a.session(login.token)?.id, id);
    assert.equal((a.db.prepare('SELECT token FROM sessions').get() as any).token.includes(login.token), false);
    a.bind(id, 1010); assert.equal(a.session(login.token), undefined); assert.throws(() => a.bind(second, 1010));
    await a.update(id, false); await assert.rejects(a.login('alice', 'Alice password 123'));
    await a.update(id, true, 'New Alice password 789'); await assert.rejects(a.login('alice', 'Alice password 123'));
    assert.equal((await a.login('alice', 'New Alice password 789')).account.id, id);
  } finally { a.close(); await rm(dir, { recursive: true, force: true }); }
});
test('file paths reject traversal and safe upload, rename and trash never overwrite', { timeout: 15_000 }, async () => {
  const dir = await temporary(); const config = { uid: process.getuid?.() ?? 1000, homeDir: dir, socket: '', sessionsDir: path.join(dir, 'sessions'), uploadDir: path.join(dir, 'upload'), trashDir: path.join(dir, 'trash'), stateDir: path.join(dir, 'state') };
  const f = await Files.create(config);
  try {
    for (const name of ['../outside', '/etc/passwd', 'a/../b', 'a\\b', 'a//b', 'a\0b']) assert.throws(() => parts(name));
    const first = await f.save(Readable.from(['hello world\n']), 'hello.txt', 'text/plain');
    const second = await f.save(Readable.from(['second\n']), 'hello.txt', 'text/plain'); assert.notEqual(first.path, second.path);
    assert.equal((await f.list('')).length, 1);
    assert.equal(await readFile(path.join(config.uploadDir, first.path), 'utf8'), 'hello world\n');
    await assert.rejects(f.rename(first.path, second.path)); assert.equal(await readFile(path.join(config.uploadDir, second.path), 'utf8'), 'second\n');
    const deleted = await f.remove(first.path); assert.equal(f.deleted().length, 1);
    await writeFile(path.join(config.uploadDir, first.path), 'preserve'); await assert.rejects(f.restore(deleted.id));
    assert.equal(await readFile(path.join(config.uploadDir, first.path), 'utf8'), 'preserve');
    await rm(path.join(config.uploadDir, first.path)); await f.restore(deleted.id);
    assert.equal(await readFile(path.join(config.uploadDir, first.path), 'utf8'), 'hello world\n');
    await assert.rejects(f.save(Readable.from(['not a PNG']), 'fake.png', 'image/png'));
    await assert.rejects(f.save(Readable.from(['01234567890123456789']), 'too-big.txt', 'text/plain', 10));
    assert.equal((await readdir(path.join(config.uploadDir, first.path.split('/')[0]))).some(name => name.startsWith('.upload-')), false);
  } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
});
test('symlink reads are refused on Linux', { skip: process.platform !== 'linux' }, async () => {
  const dir = await temporary(); await mkdir(path.join(dir, 'root')); await writeFile(path.join(dir, 'secret'), 'do not expose');
  await symlink(path.join(dir, 'secret'), path.join(dir, 'root', 'link'));
  const guard = await new FileGuard(path.join(dir, 'root')).init();
  try { await assert.rejects(guard.read('link')); } finally { await guard.close(); await rm(dir, { recursive: true, force: true }); }
});
test('synthetic Rollout half-line recovery keeps repeated text and hides analysis', async () => {
  const dir = await temporary(), file = path.join(dir, 'rollout-fixture.jsonl');
  const lines = [{ type: 'event_msg', payload: { type: 'user_message', message: 'same text' } }, { type: 'event_msg', payload: { type: 'agent_reasoning', message: 'PRIVATE ANALYSIS' } }, { type: 'event_msg', payload: { type: 'agent_message', message: 'same text' } }];
  const partial = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'later' } });
  await writeFile(file, lines.map(x => JSON.stringify(x)).join('\n') + '\n' + partial.slice(0, -2));
  const reader = new Rollouts(dir);
  try {
    const [session] = await reader.list(), first = await reader.events(session.id);
    assert.equal(first.events.length, 2); assert.notEqual(first.events[0].id, first.events[1].id); assert.equal(JSON.stringify(first).includes('PRIVATE ANALYSIS'), false);
    await writeFile(file, lines.map(x => JSON.stringify(x)).join('\n') + '\n' + partial + '\n');
    const next = await reader.events(session.id, first.cursor); assert.equal(next.events.length, 1); assert.equal(next.events[0].text, 'later');
  } finally { await reader.close(); await rm(dir, { recursive: true, force: true }); }
});
test('Gateway authentication, CSRF, origin, roles and client UID isolation', async () => {
  const dir = await temporary(), tokenFile = path.join(dir, 'token'); await writeFile(tokenFile, 'fixture-bootstrap-token');
  const app = await gateway({ host: '127.0.0.1', port: 3210, stateDir: dir, workerRegistry: path.join(dir, 'registry'), managerSocket: '', bootstrapFile: tokenFile });
  try {
    assert.equal((await app.inject('/api/files')).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/api/bootstrap', payload: { username: 'admin', password: 'Admin password 123', token: 'wrong' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/bootstrap', payload: { username: 'admin', password: 'Admin password 123', token: 'fixture-bootstrap-token' } })).statusCode, 200);
    const login = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'admin', password: 'Admin password 123' } });
    const data = login.json(), header = String(login.headers['set-cookie']), cookie = header.split(';')[0]; assert.match(header, /HttpOnly/); assert.match(header, /Secure/); assert.match(header, /SameSite=Strict/); assert.equal('hash' in data.account, false);
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/accounts', headers: { cookie }, payload: { username: 'alice', password: 'Alice password 123' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/accounts', headers: { cookie, 'x-csrf-token': data.csrf, origin: 'https://evil.example' }, payload: { username: 'alice', password: 'Alice password 123' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/accounts', headers: { cookie, 'x-csrf-token': data.csrf }, payload: { username: 'alice', password: 'Alice password 123' } })).statusCode, 200);
    const user = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'alice', password: 'Alice password 123' } }); const userCookie = String(user.headers['set-cookie']).split(';')[0];
    assert.equal((await app.inject({ url: '/api/admin/accounts', headers: { cookie: userCookie } })).statusCode, 403);
    assert.equal((await app.inject({ url: '/api/files?uid=0&socket=/run/docker.sock', headers: { cookie: userCookie } })).statusCode, 409);
    assert.equal((await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie: userCookie, 'x-csrf-token': user.json().csrf } })).statusCode, 200);
    assert.equal((await app.inject({ url: '/api/me', headers: { cookie: userCookie } })).statusCode, 401);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});
test('management API rejects malformed customer requests before privileged invocation', async () => {
  const app = manager();
  try {
    for (const linuxUser of ['root', 'codex-user-;id', '--help', 'codex-user-a\nroot']) assert.equal((await app.inject({ method: 'POST', url: '/provision', payload: { linuxUser, password: 'fixture password 123' } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/provision', payload: { linuxUser: 'codex-user-alice', password: 'x\ny' } })).statusCode, 400);
  } finally { await app.close(); }
});
test('Worker multipart upload can be downloaded and traversal is rejected', async () => {
  const dir = await temporary(), app = await worker({ uid: process.getuid?.() ?? 1000, homeDir: dir, socket: '', sessionsDir: path.join(dir, 'sessions'), uploadDir: path.join(dir, 'upload'), trashDir: path.join(dir, 'trash'), stateDir: path.join(dir, 'state') });
  try {
    const response = await app.inject({ method: 'POST', url: '/uploads', headers: { 'content-type': 'multipart/form-data; boundary=fixture-boundary' }, payload: '--fixture-boundary\r\nContent-Disposition: form-data; name="file"; filename="sample.txt"\r\nContent-Type: text/plain\r\n\r\nhello multipart\r\n--fixture-boundary--\r\n' });
    assert.equal(response.statusCode, 200); const file = response.json();
    const download = await app.inject('/files/download?path=' + encodeURIComponent(file.path)); assert.equal(download.statusCode, 200); assert.equal(download.body, 'hello multipart'); assert.match(String(download.headers['content-disposition']), /^attachment/);
    assert.equal((await app.inject('/files/download?path=..%2Foutside')).statusCode, 400);
    assert.equal((await app.inject('/files?path=..%2Foutside')).statusCode, 400);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});
