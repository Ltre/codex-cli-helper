import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Accounts, ADMIN_SESSION_SECONDS } from '../apps/server/accounts.js';
import { ClientActivity } from '../apps/server/client-activity.js';
import { DesktopFiles } from '../apps/server/desktop-files.js';
import { Rollouts } from '../apps/server/rollouts.js';
import { totpCode } from '../apps/server/totp.js';

test('historical reader consumes oversized non-public records and preserves later events', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'q2-rollouts-'));
  const filename = path.join(directory, 'rollout.jsonl');
  const publicRow = (type: string, message: string) => JSON.stringify({ type: 'event_msg', payload: { type, message } }) + '\n';
  const logs = new Rollouts(directory);
  try {
    const long = '长'.repeat(450_000);
    await writeFile(filename, publicRow('user_message', long) + '{"payload":"' + 'x'.repeat(17 * 1024 ** 2));
    const [{ id }] = await logs.list();
    const initial = await logs.events(id);
    assert.deepEqual(initial.events.map(entry => entry.text), [long]);
    assert.equal(initial.skipped, 1);
    assert.ok(initial.cursor > 16 * 1024 ** 2);
    await appendFile(filename, 'more"}\n' + publicRow('agent_message', 'readable'));
    const resumed = await logs.events(id, initial.cursor);
    assert.deepEqual(resumed.events.map(entry => entry.text), ['readable']);
  } finally { await logs.close(); await rm(directory, { recursive: true, force: true }); }
});

test('verified administrator session stays in the database for 15 days across restarts', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'q2-admin-'));
  const filename = path.join(dir, 'accounts.sqlite');
  let accounts = new Accounts(filename);
  try {
    const enrollment = accounts.startAdminEnrollment();
    assert.equal(enrollment.maxAge, 600);
    const before = Date.now();
    const result = accounts.confirmTotp(enrollment.account.id, enrollment.token, totpCode(enrollment.secret, Math.floor(before / 30_000)));
    assert.equal(result.maxAge, ADMIN_SESSION_SECONDS);
    assert.equal(result.maxAge, 15 * 24 * 60 * 60);
    const expiry = Number(accounts.db.prepare('SELECT expires FROM sessions').get()?.expires);
    assert.ok(expiry >= before + result.maxAge * 1000);
    accounts.close();
    accounts = new Accounts(filename);
    assert.equal(accounts.session(result.token)?.audience, 'admin');
    assert.equal(accounts.session(result.token)?.mfa, 1);
    accounts.db.prepare('UPDATE sessions SET expires=?').run(Date.now() - 1);
    assert.equal(accounts.session(result.token), undefined);
  } finally { accounts.close(); await rm(dir, { recursive: true, force: true }); }
});

test('activity tracks only metadata with consistent pagination and account ownership', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const activity = new ClientActivity(db);
    const env = 'a'.repeat(32);
    activity.record('first', 'question', env, 100, '2'.repeat(32));
    activity.record('first', 'download', env, 100, '1'.repeat(32));
    activity.record('first', 'upload', env, 120, '3'.repeat(32));
    activity.record('first', 'codex_login', env, 130, '4'.repeat(32));
    activity.record('first', 'codex_login', env, 130, '4'.repeat(32));
    assert.equal(activity.last('first'), 130);
    assert.deepEqual(activity.list('first').map(record => record.kind), ['codex_login', 'upload', 'question', 'download']);
    assert.deepEqual(activity.list('first', { occurred: 100, id: '2'.repeat(32) }).map(record => record.kind), ['download']);
    assert.deepEqual(activity.list('other'), []);
    activity.forget('first');
    assert.equal(activity.last('first'), null);
    assert.deepEqual(activity.list('first'), []);
  } finally { db.close(); }
});

test('desktop files use the noexec root and protect mismatched versions and data', async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'q2-desktop-')));
  const desktopDir = path.join(home, 'mydir/codex/desktop');
  await mkdir(desktopDir, { recursive: true });
  const config = { uid: (await lstat(home)).uid, socket: '', homeDir: home, uploadDir: '', trashDir: '', sessionsDir: '', stateDir: '', desktopDir };
  const mounted = new DesktopFiles(config, async () => '10 1 8:1 / ' + desktopDir + ' rw,noexec - ext4 /dev/fixture rw\n');
  const absent = new DesktopFiles(config, async () => '10 1 8:1 / ' + desktopDir + ' rw - ext4 /dev/fixture rw\n');
  const hash = (content: string) => createHash('sha256').update(content).digest('hex');
  try {
    await assert.rejects(absent.list('notes'), /禁止执行/);
    await mounted.directory('notes/sub');
    await assert.rejects(mounted.download('notes/../bad'), /越界/);
    await mounted.upload('notes/sub/a.txt', 'missing', hash('old'), Readable.from([Buffer.from('old')]));
    await assert.rejects(mounted.upload('notes/sub/a.txt', 'missing', hash('new'), Readable.from([Buffer.from('new')])), /同名/);
    await assert.rejects(mounted.upload('notes/sub/a.txt', hash('wrong'), hash('new'), Readable.from([Buffer.from('new')])), /已变化/);
    await mounted.upload('notes/sub/a.txt', hash('old'), hash('new'), Readable.from([Buffer.from('new')]));
    assert.equal(await readFile(path.join(desktopDir, 'notes/sub/a.txt'), 'utf8'), 'new');
    assert.deepEqual((await mounted.list('notes')).entries.map(entry => entry.path), ['sub', 'sub/a.txt']);
    const read = await mounted.download('notes/sub/a.txt');
    assert.equal((await read.stream.toArray()).map(String).join(''), 'new');
  } finally { await mounted.close(); await absent.close(); await rm(home, { recursive: true, force: true }); }
});
