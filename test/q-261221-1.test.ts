import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import sharp from 'sharp';
import { Accounts } from '../apps/server/accounts.js';
import { CompressionJobs } from '../apps/server/compression-jobs.js';
import { AppError } from '../apps/server/common.js';
import { CustomerFinance } from '../apps/server/customer-finance.js';
import { Files } from '../apps/server/files.js';
import { compressionSpec, ImageCompression } from '../apps/server/image-compression.js';
import { trafficBlockBytes } from '../apps/server/milk-billing.js';
import { composeRules, defaultOutputRule, Rules } from '../apps/server/rules.js';
import { TransferBilling } from '../apps/server/transfer-billing.js';
import { TaskSlots } from '../apps/server/task-slots.js';
import { totpCode } from '../apps/server/totp.js';
import { gibibyte } from '../packages/storage-units.js';

test('Codex unbind requires a fresh TOTP while enrollment preserves the other device session', async t => {
  const accounts = new Accounts(':memory:');
  try {
    const now = 1_797_850_200_000;
    t.mock.method(Date, 'now', () => now);
    const id = await accounts.create('unbind-fixture', 'fixture password 123');
    const initial = await accounts.login('unbind-fixture', 'fixture password 123');
    const other = await accounts.login('unbind-fixture', 'fixture password 123');
    assert.throws(() => accounts.verifyCodexUnbind(id, '123456'), /请先绑定/);
    const registration = accounts.beginTotp(id, initial.token, true);
    const step = Math.floor(now / 30_000);
    accounts.confirmTotp(id, initial.token, totpCode(registration.secret, step - 1), true);
    assert.equal(accounts.session(initial.token)?.id, id);
    assert.equal(accounts.session(other.token)?.id, id);
    assert.throws(() => accounts.verifyCodexUnbind(id, totpCode(registration.secret, step - 1)), /已使用/);
    accounts.verifyCodexUnbind(id, totpCode(registration.secret, step));
    assert.throws(() => accounts.verifyCodexUnbind(id, totpCode(registration.secret, step)), /已使用/);
    accounts.logout(other.token);
    assert.equal(accounts.session(other.token), undefined);
  } finally { accounts.close(); }
});

test('active billing uses saved prices, and new holds and payments use updated rates', async () => {
  const accounts = new Accounts(':memory:');
  try {
    const id = await accounts.create('price-fixture', 'fixture password 123');
    const billing = accounts.milkBilling, transfers = new TransferBilling(accounts.db, billing), env = 'a'.repeat(32);
    const start = billing.receivePayment(id, { kind: 'recharge', yuan: 10, reference: 'previous-price' });
    assert.equal(start.balance, 1000);
    const old = transfers.start(randomUUID(), id, env, 'up', 1), oldTurn = randomUUID();
    billing.holdMessage(id, oldTurn);
    const previous = billing.prices();
    const prices = { ...previous.prices, sent: 2, commentary: 3, final: 6, transfer: 5, upload: 4, rental: 750, recharge10: 1200 };
    billing.setPrices({ version: previous.version, prices });
    assert.throws(() => billing.setPrices({ version: previous.version, prices }), /已变化/);
    assert.equal(billing.receivePayment(id, { kind: 'recharge', yuan: 10, reference: 'next-price' }).issued, 1200);
    assert.equal(billing.receivePayment(id, { kind: 'recharge', yuan: 10, reference: 'previous-price' }).issued, 1000);
    const next = transfers.start(randomUUID(), id, env, 'up', 1);
    for (const transfer of [old, next]) {
      transfers.progress(transfer, 'part', trafficBlockBytes + 10);
      transfers.finishPart(transfer, 'part');
    }
    const newTurn = randomUUID();
    billing.holdMessage(id, newTurn);
    for (const turn of [oldTurn, newTurn]) {
      for (const kind of ['sent', 'commentary', 'final'] as const) {
        billing.chargeMessage(id, turn, turn + ':' + kind, kind, Date.now());
        billing.chargeMessage(id, turn, turn + ':' + kind, kind, Date.now());
      }
      billing.release(id, turn);
    }
    assert.deepEqual(billing.wallet(id), { balance: 2166, frozen: 0, available: 2166 });
    const tasks = new TaskSlots(accounts.db, billing);
    tasks.receiveRental(id, 'price-rental-fixture', 1, 1, 7.5);
    const forecast = new CustomerFinance(accounts.db, accounts.runtimeSlots, () => billing.prices().prices.rental).view(id, {}).forecast;
    assert.equal(forecast.taskDue, 750);
  } finally { accounts.close(); }
});

test('the built-in rule is copied verbatim and the optional appendix remains tied to one prompt', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'codex-output-rule-'));
  const rules = new Rules(home, process.getuid?.() ?? 0);
  t.after(async () => { await rules.close(); await rm(home, { recursive: true, force: true }); });
  const original = await readFile('doc/usage/web-codex-prompt/path-base-on-CODEX_UPLOAD/' + defaultOutputRule, 'utf8');
  await rules.installDefaultOutputRule(original);
  await rules.installDefaultOutputRule(original);
  assert.equal(await readFile(path.join(rules.directory, defaultOutputRule), 'utf8'), original);
  const snapshot = await rules.snapshot('a'.repeat(64));
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].content, undefined);
  assert.equal(snapshot[0].rule.injectContent, false);
  const prompt = composeRules(snapshot, [], '写 images/1.jpg', '写 images/1.jpg', '/upload/项目`1', home)!;
  assert.equal(prompt.originalPrompt, '写 images/1.jpg');
  assert.ok(prompt.composedPrompt.includes('"/upload/项目\\u00601"'));
  assert.equal(prompt.composedPrompt.split('\n【本次任务的产物保存基准目录补充规则】\n').length, 2);
  assert.doesNotMatch(composeRules(snapshot, prompt.appliedRules, '读取文件', '读取文件', undefined, home)!.composedPrompt, /\n【本次任务的产物保存基准目录补充规则】\n/);
  assert.equal(composeRules([], [], '默认保存', '默认保存'), undefined);
  const reset = composeRules([], [], '默认保存', '默认保存', null)!;
  assert.equal(reset.originalPrompt, '默认保存');
  assert.match(reset.composedPrompt, /【本次任务必须取消之前的产物保存基准目录补充规则】/);
  assert.match(reset.composedPrompt, /交付的相对保存路径以 `~\/mydir\/codex\/upload` 为基准/);
  assert.doesNotMatch(reset.composedPrompt, /【本次任务的产物保存基准目录补充规则】/);
});

test('image compression jobs convert without overwriting and settle the exact number of successful images', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'codex-compression-'));
  const uploadDir = path.join(home, 'upload');
  const files = await Files.create({ uid: process.getuid?.() ?? 1000, socket: '', homeDir: home, uploadDir,
    sessionsDir: path.join(home, 'sessions'), trashDir: path.join(home, 'trash'), stateDir: path.join(home, 'state') });
  const accounts = new Accounts(':memory:'), workerDb = new DatabaseSync(':memory:');
  const engine = new ImageCompression(files, workerDb);
  t.after(async () => { await engine.close(); workerDb.close(); accounts.close(); await files.close(); await rm(home, { recursive: true, force: true }); });
  const account = await accounts.create('image-fixture', 'fixture password 123'), environment = 'a'.repeat(32);
  accounts.adjustMilk(account, 100, 'fixture');
  const owner = { account, environment, uid: 1000 };
  const jobs = new CompressionJobs(accounts.db, accounts.milkBilling, async (_, method, route, body: any) => {
    if (route.endsWith('/quote')) return engine.quote(body);
    const id = route.split('/').at(-1)!;
    if (method === 'GET') return engine.status(environment, id);
    if (method === 'DELETE') return engine.cancel(environment, id);
    return engine.start(environment, id, body.spec, body.total, body.quota);
  });
  const directory = process.platform === 'linux' ? '待压' : '';
  const subfolder = directory ? '产品/颜色' : '';
  if (directory) {
    await mkdir(path.join(uploadDir, directory, subfolder), { recursive: true });
    await writeFile(path.join(uploadDir, directory, '说明.txt'), '保留说明文件');
  }
  const file = path.join(uploadDir, directory, subfolder, '图.png');
  await sharp({ create: { width: 32, height: 16, channels: 3, background: '#006cc0' } }).png().toFile(file);
  const original = await readFile(file);
  const listing = await files.list('');
  const source = listing.find(entry => entry.name === (directory || '图.png'))!;
  const spec = compressionSpec({ path: source.path, version: source.version, scale: 50, quality: 90 });
  assert.throws(() => compressionSpec({ ...spec, path: '../other.jpg' }));
  const id = randomUUID();
  assert.equal((await jobs.submit(owner, id, spec, gibibyte, () => {})).total, 1);
  await assert.rejects(jobs.submit(owner, randomUUID(), spec, gibibyte, () => {}, 99), /计费已变化|正在核对/);
  for (let i = 0; i < 80 && jobs.list(owner)[0].state !== 'done'; i++) { await jobs.tick(); await delay(15); }
  const result = jobs.list(owner)[0];
  assert.equal(result.state, 'done', result.error ?? '');
  assert.equal(result.fee, 1);
  assert.equal(result.done, 1);
  assert.ok(result.destination);
  const output = path.join(uploadDir, result.destination, ...(directory ? [subfolder, '图.jpg'] : []));
  assert.equal((await sharp(output).metadata()).width, 16);
  assert.deepEqual(await readFile(file), original);
  if (directory) assert.equal(await readFile(path.join(uploadDir, result.destination, '说明.txt'), 'utf8'), '保留说明文件');
  assert.equal((await jobs.submit(owner, id, spec, gibibyte, () => {})).state, 'done');
  assert.deepEqual(accounts.milkBilling.wallet(account), { balance: 99, available: 99, frozen: 0 });
  assert.throws(() => jobs.cancel({ ...owner, environment: 'b'.repeat(32) }, id), (error: unknown) => error instanceof AppError && error.statusCode === 404);
  assert.throws(() => jobs.clear({ ...owner, environment: 'b'.repeat(32) }, id), (error: unknown) => error instanceof AppError && error.statusCode === 404);
  jobs.clear(owner, id);
  assert.equal(jobs.list(owner).length, 0);
  assert.equal((await jobs.submit(owner, id, spec, gibibyte, () => {})).state, 'done');
  assert.equal((await sharp(output).metadata()).width, 16);
  await jobs.close();
});

test('finance groups categories at Monday Singapore boundaries and counts only today’s debits', async () => {
  const accounts = new Accounts(':memory:');
  try {
    const account = await accounts.create('calendar-fixture', 'fixture password 123');
    new TaskSlots(accounts.db, accounts.milkBilling);
    const insert = accounts.db.prepare('INSERT INTO milk_entries(account_id,username,delta,balance,note,occurred) VALUES(?,?,?,?,?,?)');
    for (const [at, delta] of [['2026-12-20T23:59:00+08:00', -4], ['2026-12-21T00:00:00+08:00', -8], ['2026-12-21T01:00:00+08:00', 3]] as const)
      insert.run(account, 'calendar-fixture', delta, 100, '运行环境槽位租用', Date.parse(at));
    const finance = new CustomerFinance(accounts.db, accounts.runtimeSlots);
    const now = Date.parse('2026-12-21T02:00:00+08:00');
    assert.deepEqual(finance.view(account, { spendPeriod: '周' }, now).spend.map(row => [row.period, row.amount]), [['2026-12-21', 5], ['2026-12-14', 4]]);
    assert.equal(finance.todaySpend(now).get(account), 8);
    insert.run(account, 'calendar-fixture', -2, 98, '闲置运行环境存储费', Date.parse('2026-12-20T23:59:59+08:00'));
    insert.run(account, 'calendar-fixture', -7, 91, '闲置运行环境存储费', Date.parse('2026-12-21T00:00:00+08:00'));
    for (const [spendPeriod, period, idle, total] of [
      ['日', '2026-12-21', 7, 12], ['周', '2026-12-21', 7, 12], ['月', '2026-12', 9, 18],
    ] as const) {
      const rows = finance.view(account, { spendPeriod }, now).spend.filter(row => row.period === period);
      assert.equal(rows.find(row => row.purpose === '闲置运行环境存储费')?.amount, idle);
      assert.equal(rows.reduce((sum, row) => sum + Number(row.amount), 0), total);
    }
  } finally { accounts.close(); }
});
