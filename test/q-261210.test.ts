import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Accounts } from '../apps/server/accounts.js';
import { totpCode } from '../apps/server/totp.js';
import { MilkBilling, messagePrice, storageQuote, trafficBlockBytes } from '../apps/server/milk-billing.js';
import { Rollouts } from '../apps/server/rollouts.js';
import { Conversations } from '../apps/server/conversations.js';
import { Files } from '../apps/server/files.js';
import { defaultStorageQuota } from '../apps/server/storage-quota.js';
import { gibibyte } from '../packages/storage-units.js';

test('customer TOTP retains the full session age and cannot replay binding, challenge or code', async () => {
  const db = new Accounts(':memory:');
  try {
    const password = 'fixture only password 0123';
    await db.create('client-test', password);
    const before = await db.login('client-test', password);
    const other = await db.login('client-test', password);
    assert.equal(before.maxAge, 30 * 24 * 60 * 60);
    const enrollment = db.beginTotp(before.account.id, before.token, true);
    const step = Math.floor(Date.now() / 30_000);
    assert.equal(new URL(enrollment.uri).searchParams.get('issuer'), 'Codex托儿索');
    assert.throws(() => db.confirmTotp(before.account.id, 'different session token', totpCode(enrollment.secret, step), true));
    const binding = db.confirmTotp(before.account.id, before.token, totpCode(enrollment.secret, step - 1), true);
    assert.equal(binding.maxAge, before.maxAge);
    assert.equal(db.session(before.token)?.id, before.account.id);
    assert.equal(db.session(other.token)?.id, before.account.id);
    await assert.rejects(db.login('client-test', password), /TOTP/);
    const challenge = await db.login('client-test', password, true);
    assert.ok('challenge' in challenge);
    assert.throws(() => db.loginClientTotp(challenge.challenge, totpCode(enrollment.secret, step - 1)), /已使用/);
    const verified = db.loginClientTotp(challenge.challenge, totpCode(enrollment.secret, step));
    assert.equal(verified.maxAge, before.maxAge);
    assert.throws(() => db.loginClientTotp(challenge.challenge, totpCode(enrollment.secret, step)), /已失效/);
  } finally { db.close(); }
});

test('milk holds are atomic, scoped and settle once per operation', async () => {
  const db = new Accounts(':memory:');
  try {
    const id = await db.create('billing-user', 'fixture wallet password');
    db.adjustMilk(id, 4000, 'fixture');
    const ledger = new MilkBilling(db.db), request = randomUUID();
    assert.equal(trafficBlockBytes, 10_485_760);
    assert.equal(messagePrice, 1);
    assert.equal(storageQuote(defaultStorageQuota, 1.5 * gibibyte), 1800);
    assert.equal(storageQuote(1.5 * gibibyte, 2.5 * gibibyte), 2700);
    assert.throws(() => storageQuote(999_000_000, 1.5 * gibibyte));
    assert.deepEqual(ledger.setReserveSlotCap(12), { override: 12, automatic: 1 });
    assert.equal(ledger.hold(id, request, 'storage', 1800), 'open');
    assert.deepEqual(ledger.wallet(id), { balance: 4000, frozen: 1800, available: 2200 });
    assert.throws(() => ledger.hold(id, randomUUID(), 'storage', 2400), /余额不足/);
    assert.throws(() => ledger.settle(id, request, 1800, () => { throw new Error('change failed'); }), /change failed/);
    assert.equal(ledger.wallet(id).balance, 4000);
    assert.equal(ledger.settle(id, request, 1800).available, 2200);
    assert.equal(ledger.settle(id, request, 1800).balance, 2200);
    assert.equal(ledger.release(id, request), false);
    assert.equal(ledger.history(id).length, 1);
  } finally { db.close(); }
});

test('file batches are version-scoped and online saves reject stale or non-text targets', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'q210-file-'));
  const config = { uid: 1000, socket: '', homeDir: home, sessionsDir: path.join(home, 'sessions'),
    uploadDir: path.join(home, 'upload'), trashDir: path.join(home, 'trash'), stateDir: path.join(home, 'data') };
  const files = await Files.create(config);
  try {
    await files.mkdir('dest');
    await writeFile(path.join(config.uploadDir, 'demo.ts'), 'let a = 1;');
    const loaded = await files.readText('demo.ts');
    assert.equal(loaded.editable, true);
    const saved = await files.writeText('demo.ts', 'let a = 2;', loaded.version, defaultStorageQuota);
    assert.notEqual(loaded.version, saved.version);
    await assert.rejects(files.writeText('demo.ts', 'let a = 3;', loaded.version, defaultStorageQuota));
    const selection = [{ path: 'demo.ts', version: saved.version }];
    assert.equal((await files.batch('copy', selection, 'dest', defaultStorageQuota)).results[0].ok, true);
    assert.equal(await readFile(path.join(config.uploadDir, 'dest/demo.ts'), 'utf8'), 'let a = 2;');
    assert.equal((await files.batch('move', selection, 'dest', defaultStorageQuota)).results[0].ok, false);
    assert.equal((await files.batch('trash', selection, '', defaultStorageQuota)).results[0].ok, true);
    assert.equal(await readFile(path.join(config.uploadDir, 'dest/demo.ts'), 'utf8'), 'let a = 2;');
  } finally { await files.close(); await rm(home, { recursive: true, force: true }); }
});

test('only a native parent can list or read its separate child Rollout', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'q210-agent-'));
  const config = { uid: 1000, socket: '', homeDir: home, sessionsDir: path.join(home, 'sessions'),
    uploadDir: home, trashDir: home, stateDir: path.join(home, 'data') };
  await mkdir(config.sessionsDir); await mkdir(config.stateDir);
  const rollouts = new Rollouts(config.sessionsDir), conversations = new Conversations(config, rollouts);
  try {
    const record = (type: string, payload: object) => JSON.stringify({ type, timestamp: '2026-12-10T02:45:00Z', payload }) + '\n';
    await writeFile(path.join(config.sessionsDir, 'first.jsonl'), record('session_meta', { id: 'parent', source: 'cli' }));
    await writeFile(path.join(config.sessionsDir, 'other.jsonl'), record('session_meta', { id: 'other', source: 'cli' }));
    await writeFile(path.join(config.sessionsDir, 'child.jsonl'), record('session_meta', {
      id: 'child', source: { subagent: { thread_spawn: { parent_thread_id: 'parent', agent_nickname: '校对' } } },
    }) + record('event_msg', { type: 'agent_message', message: '已完成' }));
    const list = await conversations.list();
    assert.deepEqual(list.map(item => item.nativeId).sort(), ['other', 'parent']);
    const parent = list.find(item => item.nativeId === 'parent'), other = list.find(item => item.nativeId === 'other');
    assert.equal(parent.hasSubagents, true);
    const result = await conversations.subagents(parent.id);
    assert.ok('children' in result && result.children);
    const [child] = result.children;
    assert.equal(child.title, '校对');
    assert.equal((await conversations.subagents(parent.id, child.id)).messages?.[0].text, '已完成');
    await assert.rejects(conversations.subagents(other.id, child.id), /未找到/);
    await assert.rejects(conversations.send(child.id, { text: '无法提交' }, []), /仅供查看/);
  } finally { conversations.close(); await rollouts.close(); await rm(home, { recursive: true, force: true }); }
});
