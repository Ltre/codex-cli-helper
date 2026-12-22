import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Accounts } from '../apps/server/accounts.js';
import { Backups, coreBackupSources, decryptBackup } from '../apps/server/backups.js';
import type { S3Exchange } from '../apps/server/backup-s3.js';
import { backupChunkBytes, WorkerBackupSources } from '../apps/server/backup-sources.js';
import { FileGuard } from '../apps/server/guard.js';
import { Files } from '../apps/server/files.js';
import { installedSkills, uninstallSkill } from '../apps/server/skills.js';
import { TaskSlots } from '../apps/server/task-slots.js';
import { taskRentalChanges } from '../packages/task-rental.js';

test('refund request collects milk once, and cash verification is separate and account scoped', async () => {
  const book = new Accounts(':memory:');
  try {
    const account = await book.create('refund-fixture', 'fixture passphrase 123');
    const other = await book.create('other-fixture', 'fixture passphrase 123');
    const billing = book.milkBilling;
    billing.receivePayment(account, { kind: 'recharge', yuan: 20, reference: 'fixture-charge' });
    const quote = billing.refundQuote(account, 'fixture-charge', -1);
    assert.equal(billing.refund(account, quote).status, 'pending');
    assert.equal(billing.refundRecords(account).recharge[0].verified, null);
    assert.throws(() => billing.verifyRefund(other, quote, 1), /不存在/);
    assert.throws(() => billing.verifyRefund(account, { ...quote, cents: 0 }, 1), /金额已变化/);
    const verified = billing.verifyRefund(account, quote, 1);
    assert.ok(verified?.verified);
    assert.deepEqual(billing.verifyRefund(account, quote, 1), verified);
    assert.equal(billing.wallet(account).balance, 0);
  } finally { book.close(); }
});

test('parallel-slot price rounds both directions, refuses low balances, and settles expiry and milk atomically', async () => {
  const book = new Accounts(':memory:');
  const day = 86_400_000;
  try {
    const account = await book.create('slot-fixture', 'fixture passphrase 123');
    const tasks = new TaskSlots(book.db, book.milkBilling);
    const now = Math.floor(Date.now() / 1000) * 1000;
    const end = now + day * 30, extended = end + 1000;
    assert.deepEqual(taskRentalChanges([end, extended], [extended, end], now), [1, -1]);
    book.adjustMilk(account, 519, 'fixture balance');
    const initial = tasks.quote(account, 2, [end], now);
    assert.equal(initial.total, 500);
    assert.throws(() => tasks.configure(account, 2, [end], initial), /低于20g/);
    assert.equal(tasks.view(account).rentals.length, 0);
    book.adjustMilk(account, 1, 'fixture balance');
    tasks.configure(account, 2, [end], initial);
    assert.equal(book.milkBilling.wallet(account).balance, 20);
    assert.throws(() => tasks.configure(account, 2, [end], initial), /已变化/);
    const shorten = tasks.quote(account, 2, [end - 1000], now);
    assert.equal(shorten.total, -1);
    tasks.configure(account, 2, [end - 1000], shorten);
    assert.equal(book.milkBilling.wallet(account).balance, 21);
    assert.ok(book.milkBilling.statement(account).some(row => row.purpose === '附加租用任务槽位调整（多退少补）'));
  } finally { book.close(); }
});

test('saving unrelated slot changes preserves an expiry that elapsed with the form open', async () => {
  const book = new Accounts(':memory:');
  try {
    const account = await book.create('expiry-fixture', 'fixture passphrase 123');
    const tasks = new TaskSlots(book.db, book.milkBilling);
    const expired = Math.floor(Date.now() / 1000) * 1000 - 4_678;
    book.db.prepare('INSERT INTO rented_task_slots(account,slot,expires) VALUES(?,1,?)').run(account, expired);
    const submitted = [Math.floor(expired / 1000) * 1000];
    const quote = tasks.quote(account, 3, submitted);
    assert.equal(quote.total, 0);
    assert.deepEqual(quote.previous, [expired]);
    assert.throws(() => tasks.quote(account, 3, [submitted[0] - 1000]), /须晚于/);
    tasks.configure(account, 3, submitted, quote);
    assert.equal(tasks.base(account), 3);
    assert.equal(tasks.view(account).rentals.length, 0);
    assert.equal(book.db.prepare('SELECT expires FROM rented_task_slots WHERE account=? AND slot=1').get(account)?.expires, expired);
  } finally { book.close(); }
});

test('future environment cancellation preserves current rights and refunds only the selected tail once', async () => {
  const book = new Accounts(':memory:');
  try {
    const account = await book.create('runtime-fixture', 'fixture passphrase 123');
    book.adjustMilk(account, 20000, 'fixture balance');
    const slots = book.runtimeSlots;
    const purchase = slots.quote(account, 3, 5);
    slots.purchase(account, { operation: randomUUID(), slots: 3, months: 5, expected: purchase.total });
    const [current, next, candidate] = purchase.details;
    assert.throws(() => slots.quote(account, 3, 0, Date.now(), current.month), /只能从次月起/);
    assert.equal(slots.quote(account, 3, 0, Date.now(), next.month).total, -11200);
    const quote = slots.quote(account, 3, 0, Date.now(), candidate.month);
    assert.equal(quote.total, -8400);
    const input = { operation: randomUUID(), slots: 3, months: 0, expected: quote.total, cancelFrom: candidate.month, expectedDetails: quote.details };
    const result = slots.purchase(account, input);
    assert.equal(result.balance, 14400);
    assert.equal(slots.purchase(account, input).balance, 14400);
    assert.equal(slots.view(account).periods.length, 2);
    assert.ok(book.milkBilling.statement(account).some(row => row.purpose === '运行环境槽位租用(退订)'));
    book.milkBilling.recordAdjustment(account, 'runtime-fixture', 6800, '运行环境槽位租用', 14400);
    assert.ok(book.milkBilling.statement(account).some(row => row.delta === 6800 && row.purpose === '运行环境槽位租用'));
  } finally { book.close(); }
});

test('user-installed and system skills are listed separately, and uninstall refuses system and multi-file skills', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'codex-test-skills-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const relative of ['.agents/skills/one-skill', '.agents/skills/with-assets', '.codex/skills/.system/system-skill']) {
    await mkdir(path.join(home, relative), { recursive: true });
    await writeFile(path.join(home, relative, 'SKILL.md'), '# fixture');
  }
  await writeFile(path.join(home, '.agents/skills/with-assets/helper.txt'), 'fixture');
  const list = await installedSkills(home);
  assert.deepEqual(list.user, [{ name: 'one-skill', removable: true }, { name: 'with-assets', removable: false }]);
  assert.deepEqual(list.system, [{ name: 'system-skill', removable: false }]);
  await assert.rejects(uninstallSkill(home, 'system-skill'));
  await assert.rejects(uninstallSkill(home, 'with-assets'), /独立资源/);
  await uninstallSkill(home, 'one-skill');
  assert.ok(!(await installedSkills(home)).user.some(row => row.name === 'one-skill'));
});

test('backup encrypts complete ordered segments and failure cleanup keeps earlier backup objects', async t => {
  const state = await mkdtemp(path.join(tmpdir(), 'codex-test-backups-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const data = Buffer.alloc(backupChunkBytes + 37, 101), objects = new Map<string, Buffer>();
  let firstWrite: { key: string; body: Buffer } | undefined, retried = false;
  const reading: S3Exchange = async (url, input) => {
    const key = url.pathname;
    if (input.method === 'PUT' && !firstWrite) {
      firstWrite = { key, body: input.body };
      return { status: 500, body: Buffer.from('<Error><Code>InternalError</Code></Error>'), headers: { 'x-amz-request-id': 'fixture-500' } };
    }
    if (input.method === 'PUT' && !retried) {
      assert.equal(key, firstWrite?.key);
      assert.strictEqual(input.body, firstWrite?.body);
      retried = true;
    }
    if (input.method === 'PUT') objects.set(key, input.body);
    if (input.method === 'DELETE') objects.delete(key);
    assert.match(input.headers.authorization, /AWS4-HMAC-SHA256/);
    return { status: 200, body: Buffer.alloc(0), headers: {} };
  };
  let fail = false;
  const manager = await Backups.create(state, { core: async (_id, sources) => {
    sources.push({ path: 'fixture.bin', size: data.length, read: async (offset, length) => {
      if (fail && offset) throw Error('fixture read failed');
      return data.subarray(offset, offset + length);
    } });
  }, user: async () => {} }, reading);
  try {
    await manager.configure('core', { endpoint: 'https://example.com/S3API', bucket: 'fixture', accessKey: 'fixture', secretKey: 'fixture-secret' });
    const completed = manager.start('core');
    const wait = async () => {
      for (let count = 0; count < 100 && manager.view(1).active; count++) await delay(20);
      assert.ok(!manager.view(1).active);
      return manager.view(1).history[0];
    };
    const ready = await wait();
    assert.equal(ready.status, 'completed');
    assert.equal(retried, true);
    const key = Buffer.from(manager.recoveryKey(), 'base64url'), objectKey = String(ready.detail);
    const manifest = JSON.parse(decryptBackup(key, objects.get('/S3API/fixture/' + objectKey)!, objectKey).toString());
    assert.match(objectKey, /^000001-\d{8}\/[a-f0-9]{32}\/manifest\.cwmb$/);
    const file = manifest.files[0];
    assert.deepEqual(file.segments.map((segment: { size: number }) => segment.size), [backupChunkBytes, 37]);
    assert.ok(Buffer.concat(file.segments.map((segment: { key: string }) => decryptBackup(key, objects.get('/S3API/fixture/' + segment.key)!, segment.key))).equals(data));
    assert.throws(() => decryptBackup(key, objects.get('/S3API/fixture/' + objectKey)!, 'different-object'));
    await assert.rejects(manager.clean(completed.id));
    fail = true;
    const failed = manager.start('core');
    assert.equal((await wait()).status, 'failed');
    assert.equal(objects.size, 4);
    await manager.clean(failed.id);
    assert.equal(objects.size, 3);
  } finally { await manager.close(); }
});

test('failed-backup cleanup uses the rotated Secret for its original storage identity only', async t => {
  const state = await mkdtemp(path.join(tmpdir(), 'codex-test-backup-rotation-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const objects = new Map<string, Buffer>();
  const original = { endpoint: 'https://example.com/S3API', bucket: 'original', accessKey: 'fixture', secretKey: 'old-fixture-secret', region: 'us-east-1' };
  const rotated = 'new-fixture-secret';
  let allowedSecret = original.secretKey;
  const response = (status: number) => ({ status, body: Buffer.alloc(0), headers: {} });
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const sign = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest();
  const signed = 'host;x-amz-content-sha256;x-amz-date';
  const exchange: S3Exchange = async (url, input) => {
    if (input.method === 'HEAD') return response(200);
    if (input.method === 'PUT') {
      objects.set(url.pathname, input.body);
      return response(500); // The provider stored the object before the failure reached the client.
    }
    const time = input.headers['x-amz-date'], date = time.slice(0, 8), hash = input.headers['x-amz-content-sha256'];
    const scope = `${date}/us-east-1/s3/aws4_request`;
    const canonical = [input.method, url.pathname, '', `host:${url.host}\nx-amz-content-sha256:${hash}\nx-amz-date:${time}\n`, signed, hash].join('\n');
    const key = sign(sign(sign(sign('AWS4' + allowedSecret, date), 'us-east-1'), 's3'), 'aws4_request');
    const signature = sign(key, `AWS4-HMAC-SHA256\n${time}\n${scope}\n${digest(canonical)}`).toString('hex');
    if (url.origin !== 'https://example.com' || !url.pathname.startsWith('/S3API/original/') ||
      input.headers.authorization !== `AWS4-HMAC-SHA256 Credential=fixture/${scope}, SignedHeaders=${signed}, Signature=${signature}`) return response(403);
    objects.delete(url.pathname);
    return response(204);
  };
  const manager = await Backups.create(state, { core: async (_id, sources) => {
    sources.push({ path: 'fixture', size: 1, read: async () => Buffer.from('a') });
  }, user: async () => {} }, exchange);
  try {
    await manager.configure('core', original);
    const job = manager.start('core');
    for (let count = 0; count < 350 && manager.view(1).active; count++) await delay(20);
    assert.equal(manager.view(1).history[0].status, 'failed');
    assert.equal(objects.size, 1);
    allowedSecret = rotated;
    await manager.configure('core', { ...original, accessKey: 'other-access-key', secretKey: rotated });
    await assert.rejects(manager.clean(job.id), /HTTP 403/);
    assert.equal(objects.size, 1);
    await manager.configure('core', { ...original, secretKey: rotated });
    await manager.configure('core', { ...original, bucket: 'other-bucket', secretKey: 'unrelated-secret' });
    await manager.clean(job.id);
    assert.equal(objects.size, 0);
    assert.equal(manager.view(1).history[0].residue, 0);
  } finally { await manager.close(); }
});

test('user backup stages SQLite and rejects files changed after inventory', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'codex-test-user-backup-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = { uid: 1001, socket: '', homeDir: home, stateDir: path.join(home, 'state'), uploadDir: path.join(home, 'upload'),
    trashDir: path.join(home, 'trash'), sessionsDir: path.join(home, '.codex', 'sessions') };
  for (const folder of [config.stateDir, config.uploadDir, config.trashDir, config.sessionsDir]) await mkdir(folder, { recursive: true });
  for (const name of ['conversations.sqlite', 'files.sqlite', 'client-activity.sqlite']) {
    const db = new DatabaseSync(path.join(config.stateDir, name));
    db.exec('CREATE TABLE fixture(value INTEGER); INSERT INTO fixture VALUES(42);'); db.close();
  }
  await writeFile(path.join(config.uploadDir, 'fixture.txt'), 'original');
  await writeFile(path.join(home, '.codex', 'auth.json'), 'fixture token excluded');
  const guard = await new FileGuard(home).init(), sources = new WorkerBackupSources(config, guard, () => 0), id = 'a'.repeat(32);
  try {
    const inventory = [];
    for await (const item of sources.inventory(id)) inventory.push(item);
    assert.ok(!inventory.some(item => item.path.includes('auth.json')));
    const db = inventory.find(item => item.path === 'state/conversations.sqlite')!;
    assert.equal((await sources.read(id, db.index!, 0, 15)).toString(), 'SQLite format 3');
    const file = inventory.find(item => item.path === 'upload/fixture.txt')!;
    assert.equal((await sources.read(id, file.index!, 0, file.size)).toString(), 'original');
    await writeFile(path.join(config.uploadDir, 'fixture.txt'), 'changed contents');
    await assert.rejects(sources.read(id, file.index!, 0, file.size), /已变化/);
  } finally { await sources.close(); await guard.close(); }
});

test('a deletion during backup succeeds and the captured trash index cannot be published as a complete inventory', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'codex-test-trash-backup-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = { uid: 1001, socket: '', homeDir: home, stateDir: path.join(home, 'state'), uploadDir: path.join(home, 'upload'),
    trashDir: path.join(home, 'trash'), sessionsDir: path.join(home, '.codex', 'sessions') };
  const files = await Files.create(config), guard = await new FileGuard(home).init();
  for (const name of ['conversations.sqlite', 'client-activity.sqlite']) new DatabaseSync(path.join(config.stateDir, name)).close();
  await writeFile(path.join(config.uploadDir, 'fixture.txt'), 'keep me');
  const sources = new WorkerBackupSources(config, guard, () => files.trashBackupRevision()), job = 'b'.repeat(32);
  try {
    let deletion: { id: string } | undefined;
    await assert.rejects(async () => {
      for await (const item of sources.inventory(job)) {
        if (item.path === 'state/files.sqlite') deletion = await files.remove('fixture.txt');
      }
    }, /回收站已变化/);
    assert.ok(deletion);
    const deletedId = deletion.id;
    assert.equal(files.deleted()[0].path, 'fixture.txt');
    await assert.rejects(sources.read(job, 0, 0, 0), /备份文件编号无效/);
    const items = [];
    for await (const item of sources.inventory(job)) items.push(item);
    const staged = items.find(item => item.path === 'state/files.sqlite')!;
    const restored = path.join(home, 'restored.sqlite');
    await writeFile(restored, await sources.read(job, staged.index!, 0, staged.size));
    const db = new DatabaseSync(restored, { readOnly: true });
    try { assert.equal(db.prepare('SELECT path FROM trash WHERE id=?').get(deletedId)?.path, 'fixture.txt'); }
    finally { db.close(); }
    const trash = items.find(item => item.path === 'trash/' + deletedId)!;
    assert.equal((await sources.read(job, trash.index!, 0, trash.size)).toString(), 'keep me');
    assert.ok(!items.some(item => item.path === 'upload/fixture.txt'));
    await sources.close(job);
    const restoredOriginal = 'c'.repeat(32);
    await assert.rejects(async () => {
      for await (const item of sources.inventory(restoredOriginal)) {
        if (item.path === 'state/files.sqlite') await files.restore(deletedId);
      }
    }, /回收站已变化/);
    assert.equal(files.deleted().length, 0);
    await files.remove('fixture.txt');
    await assert.rejects(async () => {
      for await (const item of sources.inventory(restoredOriginal)) {
        if (item.path === 'state/files.sqlite') assert.equal((await files.emptyTrash()).deleted, 1);
      }
    }, /回收站已变化/);
    assert.equal(files.deleted().length, 0);
  } finally { await sources.close(); await files.close(); await guard.close(); }
});
