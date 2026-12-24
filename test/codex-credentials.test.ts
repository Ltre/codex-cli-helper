import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CodexCredentials } from '../apps/server/codex-credentials.js';

const owner = 'a'.repeat(32);
function file(account: string, refresh = account) {
  return JSON.stringify({ tokens: { account_id: 'workspace-' + account, refresh_token: refresh } });
}
function identity(account: string) {
  return { userId: account, workspaceRouting: { chatgptAccountId: 'workspace-' + account },
    account: { type: 'chatgpt', email: account + '@example.test', planType: 'plus' } };
}

test('account switch preserves the latest isolated credentials and can roll back a failed native validation', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-credentials-'));
  const bank = path.join(home, 'account-bank'), codex = path.join(home, '.codex');
  const active = path.join(codex, 'auth.json'), session = path.join(codex, 'session.jsonl');
  const current = new CodexCredentials(home, bank);
  try {
    await current.initialize();
    await writeFile(active, file('a'), { mode: 0o600 });
    await writeFile(session, 'native-history');
    const a = (await current.exclusive(owner, () => current.adopt(async () => identity('a')))).current!;
    const generation = current.activeGeneration();
    const expectedIdentity = async () => identity(JSON.parse(await readFile(active, 'utf8')).tokens.account_id.at(-1));
    const stage = await current.stage();
    await writeFile(path.join(stage, 'auth.json'), file('b'), { mode: 0o600 });
    const { account: { id: b } } = await current.exclusive(owner, () => current.store(stage, identity('b')));
    assert.equal(current.activeGeneration(), generation);
    assert.ok(!JSON.stringify(current.view()).includes('refresh_token'));
    await writeFile(active, file('a', 'rotated-a'));
    await assert.rejects(current.exclusive(owner, () => current.activate(b, async refresh => refresh ? identity('wrong') : identity('a'))), /身份不符/);
    assert.equal(current.view().current, a);
    assert.equal(await readFile(active, 'utf8'), file('a', 'rotated-a'));
    assert.equal(current.activeGeneration(), generation);
    await current.exclusive(owner, () => current.activate(b, expectedIdentity));
    assert.notEqual(current.activeGeneration(), generation);
    assert.equal(await readFile(active, 'utf8'), file('b'));
    await current.exclusive(owner, () => current.activate(a, expectedIdentity));
    assert.equal(await readFile(active, 'utf8'), file('a', 'rotated-a'));
    const beforeRemoval = current.activeGeneration();
    await current.exclusive(owner, () => current.remove(b, async () => assert.fail('Touched the active native credentials')));
    assert.equal(current.activeGeneration(), beforeRemoval);
    await assert.rejects(readFile(path.join(bank, b + '.json')), { code: 'ENOENT' });
    const restarted = new CodexCredentials(home, bank);
    await restarted.initialize();
    assert.equal(restarted.view().current, a);
    await assert.rejects(restarted.exclusive('b'.repeat(32), async () => assert.fail()), /归属已变化/);
    await restarted.exclusive(owner, () => restarted.remove(a, expectedIdentity));
    assert.equal(restarted.view().current, null);
    await assert.rejects(readFile(active), { code: 'ENOENT' });
    assert.equal(await readFile(session, 'utf8'), 'native-history');
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('a restart finishes pending removal and rejects a native multi-account credential file', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-credentials-recover-'));
  const bank = path.join(home, 'account-bank'), active = path.join(home, '.codex', 'auth.json');
  try {
    await mkdir(path.dirname(active), { mode: 0o700 });
    await writeFile(active, JSON.stringify({ ...JSON.parse(file('a')), accounts: [] }), { mode: 0o600 });
    const previous = new CodexCredentials(home, bank);
    await previous.initialize();
    await assert.rejects(previous.exclusive(owner, () => previous.adopt(async () => identity('a'))), /保留现有登录/);
    await writeFile(active, file('a'));
    const { current } = await previous.exclusive(owner, () => previous.adopt(async () => identity('a')));
    const manifest = path.join(bank, 'accounts.json');
    await writeFile(manifest, JSON.stringify({ ...JSON.parse(await readFile(manifest, 'utf8')), removing: current }));
    const restarted = new CodexCredentials(home, bank);
    await restarted.initialize();
    assert.deepEqual(restarted.view().accounts, []);
    await assert.rejects(readFile(active), { code: 'ENOENT' });
  } finally { await rm(home, { recursive: true, force: true }); }
});
