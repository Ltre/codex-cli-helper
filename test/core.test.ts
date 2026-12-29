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
import { encodeSecret, totpCode } from '../apps/server/totp.js';
import { loopbackPeerUid } from '../apps/server/enrollment.js';
import { createServer } from 'node:http';
import { privateDirectory } from '../apps/server/common.js';

async function temporary() { return mkdtemp(path.join(tmpdir(), 'codex-web-test-')); }
test('concurrent startup accepts a shared directory created by another request without accepting links', async () => {
  const dir = await temporary();
  try {
    const shared = path.join(dir, 'mydir', 'codex');
    const roots = Array.from({ length: 8 }, (_, index) => path.join(shared, 'workspace-' + index));
    await Promise.all(roots.map(root => privateDirectory(root)));
    assert.deepEqual((await readdir(shared)).sort(), roots.map(root => path.basename(root)));
    if (process.platform === 'linux') {
      const link = path.join(shared, 'linked');
      await symlink(roots[0], link);
      await assert.rejects(privateDirectory(path.join(link, 'cannot-create')), /目录存在链接或类型冲突/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('single internal admin identity, session revocation and customer binding uniqueness', async () => {
  const dir = await temporary(), a = new Accounts(path.join(dir, 'accounts.sqlite'));
  try {
    const first = a.startAdminEnrollment(), secondSetup = a.startAdminEnrollment();
    assert.equal(first.account.id, secondSetup.account.id); assert.equal(a.count(), 1);
    assert.equal(a.session(first.token), undefined); assert.equal(a.session(secondSetup.token)?.mfa, 0);
    const id = await a.create('alice', 'Alice password 123'), second = await a.create('bob', 'Bob password 456');
    const login = await a.login('alice', 'Alice password 123'); assert.equal(a.session(login.token)?.id, id);
    assert.equal((a.db.prepare('SELECT token FROM sessions').get() as any).token.includes(login.token), false);
    a.bind(id, 1010); assert.equal(a.session(login.token)?.id, id); assert.throws(() => a.bind(second, 1010));
    await a.update(id, false); assert.equal((await a.login('alice', 'Alice password 123')).account.enabled, 0);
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
  const dir = await temporary();
  const config = { host: '127.0.0.1', port: 3210, stateDir: dir, workerRegistry: path.join(dir, 'registry'), managerSocket: '' };
  const webRoot = path.join(dir, 'static'); await mkdir(webRoot); await writeFile(path.join(webRoot, 'index.html'), '<main>fixture</main>');
  await mkdir(path.join(webRoot, 'assets'));
  await writeFile(path.join(webRoot, 'assets', 'index-D4T4jK2B.js'), 'export {}');
  await writeFile(path.join(webRoot, 'assets', 'logo.svg'), '<svg/>');
  await writeFile(path.join(webRoot, 'testtest.html'), '<p>probe</p>');
  const release = { web_build_id: '20261224-' + 'a'.repeat(32), profile: 'SG_TEST' };
  await writeFile(path.join(webRoot, 'web-release.json'), JSON.stringify({ ...release, history: [] }));
  // inject没有真实TCP对端；此用例只替换UID查询，Host/Origin/转发头仍走真实校验。
  const app = await gateway(config, webRoot, 'admin', async () => true), client = await gateway(config, webRoot);
  const local = { host: '127.0.0.1:24688' };
  try {
    assert.equal((await app.inject('/')).headers['cache-control'], 'no-store');
    assert.equal((await client.inject('/testtest.html')).headers['cache-control'], 'no-store');
    for (const entry of [client, app]) {
      const version = await entry.inject('/api/web/build-version');
      assert.equal(version.statusCode, 200);
      assert.equal(version.headers['cache-control'], 'no-store');
      assert.deepEqual(version.json(), release);
    }
    const asset = await client.inject('/assets/index-D4T4jK2B.js');
    assert.equal(asset.statusCode, 200);
    assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.doesNotMatch(String((await client.inject('/assets/logo.svg')).headers['cache-control']), /immutable/);
    const missingAsset = await client.inject('/assets/missing-D4T4jK2B.js');
    assert.equal(missingAsset.statusCode, 404);
    assert.doesNotMatch(String(missingAsset.headers['cache-control']), /immutable/);
    assert.equal((await client.inject('/api/bootstrap')).headers['cache-control'], 'private, no-store');
    assert.equal((await app.inject({ url: '/api/bootstrap', headers: { host: 'localhost:24688' } })).json().enrollmentAllowed, true);
    assert.equal((await app.inject({ url: '/api/bootstrap', headers: { host: 'localhost:24688', 'x-forwarded-for': '127.0.0.1' } })).json().enrollmentAllowed, false);
    assert.equal((await client.inject('/api/files')).statusCode, 401);
    assert.equal((await client.inject('/api/desktop/update')).statusCode, 401);
    assert.equal((await client.inject('/api/desktop/download')).statusCode, 401);
    assert.equal((await app.inject('/api/desktop/update')).statusCode, 404);
    assert.equal((await app.inject('/api/files')).statusCode, 404);
    assert.equal((await client.inject('/api/admin/accounts')).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/api/bootstrap', headers: local, payload: { token: 'not-used' } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/totp/start', headers: { host: 'admin.example' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/totp/start', headers: { ...local, 'x-forwarded-for': '127.0.0.1' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/totp/start', headers: { ...local, origin: 'https://evil.example' } })).statusCode, 403);
    const setup = await app.inject({ method: 'POST', url: '/api/admin/totp/start', headers: local });
    assert.equal(setup.statusCode, 200); assert.equal(setup.json().account.totpSetupRequired, true);
    assert.doesNotMatch(String(setup.headers['set-cookie']), /Secure/);
    const setupCookie = String(setup.headers['set-cookie']).split(';')[0], setupHeaders = { ...local, cookie: setupCookie, 'x-csrf-token': setup.json().csrf };
    assert.equal((await app.inject({ url: '/api/admin/accounts', headers: setupHeaders })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/totp/start', headers: { ...setupHeaders, forwarded: 'for=127.0.0.1' } })).statusCode, 403);
    const key = setup.json().secret, step = Math.floor(Date.now() / 30_000);
    const confirm = await app.inject({ method: 'POST', url: '/api/admin/totp/confirm', headers: setupHeaders, payload: { totp: totpCode(key, step) } }); assert.equal(confirm.statusCode, 200);
    assert.equal((await app.inject({ url: '/api/me', headers: { cookie: setupCookie } })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/api/login', payload: { totp: totpCode(key, step) } })).statusCode, 401);
    const login = await app.inject({ method: 'POST', url: '/api/login', headers: { host: 'admin.example', 'x-forwarded-for': '192.0.2.10' }, payload: { totp: totpCode(key, step + 1) } }); assert.equal(login.statusCode, 200);
    const data = login.json(), header = String(login.headers['set-cookie']), cookie = header.split(';')[0]; assert.match(header, /HttpOnly/); assert.match(header, /Secure/); assert.match(header, /SameSite=Strict/); assert.equal('hash' in data.account, false); assert.equal('totp_secret' in data.account, false);
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/accounts', headers: { cookie }, payload: { username: 'alice', password: 'Alice password 123' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/accounts', headers: { cookie, 'x-csrf-token': data.csrf, origin: 'https://evil.example' }, payload: { username: 'alice', password: 'Alice password 123' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/accounts', headers: { cookie, 'x-csrf-token': data.csrf }, payload: { username: 'alice', password: 'Alice password 123' } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/totp/start', headers: local })).statusCode, 409);
    assert.equal((await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'admin', password: 'Admin password 123' } })).statusCode, 401);
    assert.equal((await client.inject({ method: 'POST', url: '/api/login', payload: { totp: totpCode(key, step + 1) } })).statusCode, 401);
    const user = await client.inject({ method: 'POST', url: '/api/login', payload: { username: 'alice', password: 'Alice password 123' } }); const userCookie = String(user.headers['set-cookie']).split(';')[0];
    assert.equal((await app.inject({ url: '/api/admin/accounts', headers: { cookie: userCookie } })).statusCode, 401);
    assert.equal((await app.inject({ url: '/api/admin/codex-usage/rates', headers: { cookie: userCookie } })).statusCode, 401);
    assert.equal((await client.inject({ url: '/api/admin/codex-usage/rates', headers: { cookie: userCookie } })).statusCode, 404);
    assert.equal((await app.inject('/api/admin/codex-pool')).statusCode, 401);
    assert.equal((await client.inject({ url: '/api/admin/codex-pool', headers: { cookie: userCookie } })).statusCode, 404);
    assert.equal((await app.inject({ url: '/api/admin/codex-pool', headers: { cookie: userCookie } })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/codex-pool/bind', headers: { cookie }, payload: {} })).statusCode, 403);
    assert.equal((await app.inject({ url: '/api/admin/codex-pool', headers: { cookie } })).statusCode, 200);
    assert.equal((await client.inject({ url: '/internal/codex-pool/export', headers: { cookie: userCookie } })).statusCode, 404);
    assert.equal((await client.inject({ url: '/api/codex/usage?environment=' + 'a'.repeat(32), headers: { cookie: userCookie } })).statusCode, 403);
    assert.equal((await app.inject({ url: '/api/admin/codex-usage/rates', headers: { cookie } })).statusCode, 200);
    assert.equal((await app.inject({ url: '/api/admin/codex-usage', headers: { cookie } })).statusCode, 200);
    assert.equal((await client.inject({ url: '/api/files?uid=0&socket=/run/docker.sock', headers: { cookie: userCookie } })).statusCode, 403);
    const stale = await client.inject({ method: 'POST', url: '/api/logout', headers: { cookie: userCookie, 'x-csrf-token': 'stale' } });
    assert.equal(stale.statusCode, 403);
    assert.equal(stale.json().code, 'WEB_IDENTITY_CHANGED');
    assert.equal((await client.inject({ url: '/api/me', headers: { cookie: userCookie } })).statusCode, 200);
    const desktop = path.join(dir, 'desktop');
    await mkdir(desktop);
    const image = Buffer.from('desktop build fixture');
    const update = { profile: release.profile, build: '20261227.120000.002', sha256: 'a'.repeat(64), size: image.length, signature: 'A'.repeat(512) };
    await writeFile(path.join(desktop, 'CodexCH.exe'), image);
    const get = (url: string) => client.inject({ url, headers: { cookie: userCookie } });
    assert.equal((await get('/api/desktop/update')).statusCode, 404);
    await writeFile(path.join(desktop, 'desktop-update.json'), JSON.stringify(update));
    const manifest = await get('/api/desktop/update');
    assert.deepEqual(manifest.json(), update);
    assert.equal(manifest.headers['cache-control'], 'private, no-store');
    const download = await get('/api/desktop/download?sha256=' + update.sha256);
    assert.equal(download.headers['content-disposition'], 'attachment; filename="CodexCH.exe"');
    assert.equal(download.headers['x-desktop-build'], update.build);
    assert.deepEqual(download.rawPayload, image);
    assert.equal((await get('/api/desktop/download?sha256=old')).statusCode, 409);
    await writeFile(path.join(desktop, 'desktop-update.json'), JSON.stringify({ ...update, profile: 'SG_PROD' }));
    assert.equal((await get('/api/desktop/update')).statusCode, 503);
    await writeFile(path.join(desktop, 'desktop-update.json'), JSON.stringify({ ...update, size: 2 }));
    assert.equal((await get('/api/desktop/download')).statusCode, 503);
    assert.equal((await client.inject({ url: '/api/sessions/' + 'a'.repeat(64) + '/workspace-files?environment=' + 'a'.repeat(32), headers: { cookie: userCookie } })).statusCode, 403);
    assert.equal((await client.inject({ method: 'POST', url: '/api/logout', headers: { cookie: userCookie, 'x-csrf-token': user.json().csrf } })).statusCode, 200);
    assert.equal((await client.inject({ url: '/api/me', headers: { cookie: userCookie } })).statusCode, 401);
  } finally { await Promise.all([app.close(), client.close()]); await rm(dir, { recursive: true, force: true }); }
});
test('TOTP matches all RFC6238 SHA1 vectors including dates beyond 2038', () => {
  const key = encodeSecret(Buffer.from('12345678901234567890'));
  for (const [time, expected] of [[59,'94287082'],[1111111109,'07081804'],[1111111111,'14050471'],[1234567890,'89005924'],[2000000000,'69279037'],[20000000000,'65353130']] as const) assert.equal(totpCode(key, Math.floor(time / 30), 8), expected);
});
test('Linux enrollment reads the actual loopback TCP peer UID and fails closed without a peer', { skip: process.platform !== 'linux' }, async () => {
  const app = createServer(async (request, response) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ uid: await loopbackPeerUid({ raw: request }) })); });
  await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch('http://127.0.0.1:' + (app.address() as any).port);
    assert.equal((await response.json() as any).uid, process.getuid!());
    assert.equal(await loopbackPeerUid({ raw: { socket: { remotePort: 0, localPort: 3211 } } }), undefined);
  } finally { app.closeAllConnections(); await new Promise<void>(resolve => app.close(() => resolve())); }
});
test('admin enrollment revokes setup session and rejects missing, expired and replayed OTP', async () => {
  const dir = await temporary(), accounts = new Accounts(path.join(dir, 'accounts.sqlite'));
  try {
    const setup = accounts.startAdminEnrollment(), id = setup.account.id;
    assert.equal(accounts.session(setup.token)?.mfa, 0);
    const pending = setup, step = Math.floor(Date.now() / 30_000);
    assert.throws(() => accounts.confirmTotp(id, 'different-session', totpCode(pending.secret, step)));
    const bound = accounts.confirmTotp(id, setup.token, totpCode(pending.secret, step));
    assert.equal(accounts.session(setup.token), undefined); assert.equal(accounts.session(bound.token)?.mfa, 1);
    for (const code of [undefined, totpCode(pending.secret, step - 3), totpCode(pending.secret, step)]) assert.throws(() => accounts.loginAdmin(code));
    assert.throws(() => accounts.startAdminEnrollment());
  } finally { accounts.close(); await rm(dir, { recursive: true, force: true }); }
});
test('TOTP-only upgrade preserves existing key and customers, disables old admin password login', async () => {
  const dir = await temporary(), file = path.join(dir, 'accounts.sqlite');
  let accounts = new Accounts(file);
  try {
    const key = encodeSecret(Buffer.from('12345678901234567890'));
    accounts.db.prepare('INSERT INTO accounts(username,hash,admin,totp_secret) VALUES(?,?,1,?)').run('legacy-admin', await accounts.hash('Old admin password'), key);
    const customer = await accounts.create('alice', 'Alice password 123');
    accounts.close(); accounts = new Accounts(file);
    assert.equal(accounts.adminConfigured(), true); assert.throws(() => accounts.startAdminEnrollment());
    await assert.rejects(accounts.login('legacy-admin', 'Old admin password'));
    assert.equal((await accounts.login('alice', 'Alice password 123')).account.id, customer);
    const step = Math.floor(Date.now() / 30_000), session = accounts.loginAdmin(totpCode(key, step));
    assert.equal(accounts.session(session.token)?.admin, 1);
    assert.equal(accounts.get(session.account.id)?.totp_secret, key);
    assert.deepEqual(accounts.list().map((a: any) => a.username), ['alice']);
    assert.throws(() => accounts.loginAdmin(totpCode(key, step)));
    await assert.rejects(accounts.update(session.account.id, undefined, 'Unwanted admin password'));
  } finally { accounts.close(); await rm(dir, { recursive: true, force: true }); }
});
test('customer provisioning preserves created UID when Worker preparation fails', async () => {
  const calls: string[] = [];
  const app = manager(async (entry, input) => { calls.push(entry); return entry === 'create-user' ? { code: 0, output: JSON.stringify({ linuxUser: 'codex-user-alice', uid: 1234, workerPrepared: false }) } : { code: input === 'worker 1234\n' ? 1 : 99, output: '' }; });
  try {
    const r = await app.inject({ method: 'POST', url: '/provision', payload: { linuxUser: 'codex-user-alice', password: 'fixture password 123' } });
    assert.equal(r.statusCode, 200); assert.equal(r.json().uid, 1234); assert.equal(r.json().workerPrepared, false); assert.deepEqual(calls, ['create-user', 'manage-services']);
  } finally { await app.close(); }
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
