import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CodexCredentials } from '../apps/server/codex-credentials.js';
import { CodexPool, type PoolEnvironment } from '../apps/server/codex-pool.js';
import { AppError } from '../apps/server/common.js';

const owner = 'a'.repeat(32);
function file(account: string, refresh = account) {
  return JSON.stringify({ tokens: { account_id: 'workspace-' + account, refresh_token: refresh } });
}
function identity(account: string) {
  return { userId: account, workspaceRouting: { chatgptAccountId: 'workspace-' + account },
    account: { type: 'chatgpt', email: account + '@example.test', planType: 'plus' } };
}

test('pool keeps a private credential through unbind and restart, validates identity, and skips duplicate bindings', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-pool-'));
  const environments = ['a', 'b'].map((name, index) => ({ id: name.repeat(32), uid: 1001 + index, customer: name, label: name, username: 'fixture-' + name }));
  const banks = new Map<string, CodexCredentials>();
  const secret = 'fixture-private-credential';
  let installations = 0;
  const call = async (env: PoolEnvironment, route: string, data?: any) => {
    const bank = banks.get(env.id)!;
    if (!route) return bank.poolSnapshot();
    assert.equal(data.generation, bank.view().generation);
    if (route === '/export') return bank.poolExport(data.id, data.fingerprint);
    if (route === '/refresh') return bank.exclusive(env.id, () => bank.refreshActive(data.id, data.expected, async refresh => {
      if (refresh) await writeFile(path.join(root, env.customer, '.codex', 'auth.json'), file('a', 'refreshed-fixture'));
      return identity('a');
    }));
    assert.equal(route, '/install');
    installations++;
    return bank.exclusive(env.id, () => bank.poolInstall(data.id, data.data, data.expected, async () => identity('a')));
  };
  let revoked = false;
  const create = () => CodexPool.create(root, async () => environments, call, async (id, bytes) => {
    if (revoked) throw new AppError(401, 'revoked');
    return { account: { id, type: 'chatgpt', email: 'a@example.test' }, bytes };
  });
  let pool: CodexPool | undefined;
  try {
    for (const env of environments) {
      const home = path.join(root, env.customer);
      const bank = new CodexCredentials(home, path.join(home, 'bank'));
      await bank.initialize();
      banks.set(env.id, bank);
    }
    const source = banks.get(owner)!;
    await writeFile(path.join(root, 'a', '.codex', 'auth.json'), file('a', secret), { mode: 0o600 });
    const { current: id } = await source.exclusive(owner, () => source.adopt(async () => identity('a')));
    pool = await create();
    await pool.collect();
    assert.equal((await pool.list()).accounts[0].status, 'valid');
    assert.doesNotMatch(JSON.stringify(await pool.list()), /fixture-private|fingerprint|sealed|refresh_token/);
    const clock = Date.now;
    try {
      Date.now = () => clock() + 7 * 3600_000;
      await pool.collect();
    } finally { Date.now = clock; }
    assert.equal(await readFile(path.join(root, 'a', '.codex', 'auth.json'), 'utf8'), file('a', 'refreshed-fixture'));
    assert.equal(await readFile(path.join(root, 'a', 'bank', id + '.json'), 'utf8'), file('a', 'refreshed-fixture'));
    await pool.unbind(environments[0], id!, () => source.exclusive(owner, () => source.remove(id!, async () => identity('a'))));
    assert.equal((await pool.list()).accounts[0].bindings.length, 0);
    await pool.close();
    pool = undefined;
    assert.equal((await readFile(path.join(root, 'codex-pool', 'pool.sqlite'))).includes(secret), false);
    pool = await create();
    assert.equal(await pool.bind(environments[1], id!), 'bound');
    assert.equal(await pool.bind(environments[1], id!), 'existing');
    assert.equal(installations, 1);
    assert.equal((await pool.list()).accounts[0].bindings[0].uid, 1002);
    assert.equal(await readFile(path.join(root, 'b', '.codex', 'auth.json'), 'utf8'), file('a', 'refreshed-fixture'));
    revoked = true;
    await assert.rejects(pool.bind(environments[0], id!), /重新登录/);
    assert.equal((await pool.list()).accounts[0].status, 'expired');
    assert.equal(installations, 1);
    await assert.rejects(source.exclusive(owner, () => source.poolInstall(id!, Buffer.from(file('b')).toString('base64'), undefined, async () => identity('b'))), /身份不符/);
    assert.equal(source.view().current, null);
  } finally {
    await pool?.close();
    await rm(root, { recursive: true, force: true });
  }
});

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
