import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { Accounts } from '../apps/server/accounts.js';
import { CustomerFinance } from '../apps/server/customer-finance.js';
import { gateway } from '../apps/server/gateway.js';
import { RechargeTickets } from '../apps/server/recharge-tickets.js';
import { contextUsagePercent } from '../apps/server/rollouts.js';
import { classifySkillReviewEvent, skillReviewTargets } from '../apps/server/skills.js';
import { TaskSlots } from '../apps/server/task-slots.js';

test('cash refund uses the original tier, checks balance again and is consumed only once', async () => {
  const book = new Accounts(':memory:');
  try {
    const account = await book.create('fixture', 'sample passphrase 123');
    const other = await book.create('other', 'sample passphrase 123');
    const billing = book.milkBilling;
    billing.receivePayment(account, { kind: 'recharge', yuan: 10, reference: 'small-fixture' });
    billing.receivePayment(account, { kind: 'recharge', yuan: 100, reference: 'large-fixture' });
    book.adjustMilk(account, -9_399, '测试消费');
    assert.throws(() => billing.refundQuote(other, 'large-fixture', -1), /不存在/);
    const quote = billing.refundQuote(account, 'large-fixture', -1);
    assert.equal(quote.grams, 2101);
    assert.equal(quote.cents, 2100);
    book.adjustMilk(account, -1, '测试消费');
    assert.throws(() => billing.refund(account, quote), /金额已变化/);
    const exact = billing.refundQuote(account, 'large-fixture', -1);
    assert.equal(exact.cents, 2000);
    assert.equal(billing.refund(account, exact).balance, 0);
    assert.throws(() => billing.refund(account, exact), /已经登记退款/);
    assert.equal(billing.refundRecords(account).recharge.find(row => row.reference === 'large-fixture')?.cents, 2000);
  } finally { book.close(); }
});

test('current monthly cancellation removes only the tier upgrade and future cancellation prevents release', async () => {
  const book = new Accounts(':memory:');
  try {
    const account = await book.create('fixture', 'sample passphrase 123');
    const billing = book.milkBilling, tasks = new TaskSlots(book.db);
    billing.receivePayment(account, { kind: 'monthly', yuan: 50, months: 2, reference: 'monthly-fixture' });
    billing.releaseMonthly();
    assert.equal(tasks.base(account), 2);
    assert.equal(billing.wallet(account).balance, 5100);
    const future = billing.refundQuote(account, 'monthly-fixture', 1);
    assert.equal(future.cents, 5000);
    assert.equal(future.grams, 0);
    billing.refund(account, future);
    book.adjustMilk(account, -3825, '测试消费');
    const active = billing.refundQuote(account, 'monthly-fixture', 0);
    assert.equal(active.cents, 1250);
    assert.equal(billing.refund(account, active).balance, 0);
    assert.equal(tasks.base(account), 1);
    assert.deepEqual(billing.monthlyPeriods(account), []);
    const now = Date.now();
    assert.equal(billing.monthlyQuote(account, 30, 1, now).starts, now);
    book.db.prepare('UPDATE milk_monthly_periods SET starts=? WHERE reference=? AND period=1').run(Date.now() - 1000, 'monthly-fixture');
    billing.releaseMonthly();
    assert.equal(billing.wallet(account).balance, 0);
  } finally { book.close(); }
});

test('finance estimates from real debit days and does not infer a new monthly package', async () => {
  const book = new Accounts(':memory:');
  try {
    const account = await book.create('fixture', 'sample passphrase 123'), now = Date.parse('2026-12-16T12:00:00+08:00');
    new TaskSlots(book.db);
    book.adjustMilk(account, 5091, '测试余额');
    book.milkBilling.recordAdjustment(account, 'fixture', -39, '运行环境槽位租用', 5091);
    book.db.prepare('UPDATE milk_entries SET occurred=? WHERE account_id=?').run(now, account);
    book.db.prepare('INSERT INTO milk_payment_receipts VALUES(?,?,?,?,?,?,?,?)').run('month-observed', account, 'monthly', 50, 5100, 0, now, now);
    book.db.prepare('INSERT INTO milk_monthly_periods VALUES(?,?,?,?,?,?,?,?)').run(
      'month-observed', 0, account, 50, Date.parse('2026-12-01T00:00:00+08:00'), Date.parse('2027-01-01T00:00:00+08:00'), 5100, now);
    const finance = new CustomerFinance(book.db, book.runtimeSlots).view(account, {}, now);
    assert.equal(finance.core.activeDays, 1);
    assert.equal(finance.core.days, 130);
    assert.equal(finance.forecast.plan?.tier, 50);
    assert.equal(finance.forecast.nextPlan, undefined);
    assert.equal(finance.forecast.planDue, null);
  } finally { book.close(); }
});

test('recharge tickets expose only owned details and keep submitted and actual monthly rental breakdowns', async () => {
  const book = new Accounts(':memory:');
  try {
    const account = await book.create('fixture', 'sample passphrase 123');
    const other = await book.create('other', 'sample passphrase 123');
    const tasks = new TaskSlots(book.db);
    const tickets = new RechargeTickets(book.db, book.runtimeSlots, book.milkBilling, tasks);
    const proof = (await sharp({ create: { width: 2, height: 2, channels: 3, background: '#102030' } }).png().toBuffer()).toString('base64');
    await tickets.configure({ qr: proof });
    const id = randomUUID(), quote = book.runtimeSlots.quote(account, 2, 2);
    await tickets.submit(account, 'fixture', { id, monthly: 0, months: 1, slots: 2, slotMonths: 2, exchange: 0,
      expectedSlotYuan: quote.total / 100, note: '核对月租', proof: [proof] });
    assert.equal(tickets.customerList(account, 1).total, 1);
    assert.equal(tickets.customerList(other, 1).total, 0);
    assert.throws(() => tickets.detail(id, other), /不存在/);
    assert.equal(tickets.detail(id, account).proof, undefined);
    assert.deepEqual(tickets.detail(id, account).items.slotQuote, quote);
    assert.equal(tickets.detail(id).proof?.length, 1);
    const changed = randomUUID();
    await tickets.submit(other, 'other', { id: changed, monthly: 0, months: 1, slots: 1, slotMonths: 1, exchange: 0,
      expectedSlotYuan: 12, note: '待核对', proof: [proof] });
    const current = book.runtimeSlots.quote(other, 10, 1);
    book.runtimeSlots.purchase(other, { operation: randomUUID(), slots: 10, months: 1, expected: current.total },
      { reference: 'fixture-10', yuan: current.total / 100, milkPerYuan: 100 });
    for (let uid = 3000; uid <= 3010; uid++) book.addEnvironment(other, uid, true);
    const revised = tickets.runtimeQuote(changed);
    assert.deepEqual([revised.minimum, revised.currentSlots, revised.slots, revised.maximum], [10, 10, 11, 11]);
    assert.throws(() => tickets.runtimeQuote(changed, 12), /1～11/);
    assert.throws(() => tickets.runtimeQuote(changed, 1), /腾出/);
    assert.throws(() => book.runtimeSlots.purchase(other, { operation: changed, slots: 11, months: 1, expected: revised.total, expectedDetails: revised.details },
      { reference: 'fixture-11', yuan: 12, milkPerYuan: 100 }), /实收金额/);
    book.runtimeSlots.purchase(other, { operation: changed, slots: 11, months: 1, expected: revised.total, expectedDetails: revised.details },
      { reference: 'fixture-11', yuan: revised.yuan, milkPerYuan: 100 });
    book.addEnvironment(other, 3011, true);
    assert.equal(book.runtimeSlots.active(other).size, 12);
    assert.equal(tickets.detail(changed).items.slots, 1);
    assert.equal(tickets.detail(changed).results.runtime?.slots, 11);
    const order = tickets.runtimeOrder(id);
    assert.match(order.reference, /^ticket-.*-runtime$/);
    assert.throws(() => book.runtimeSlots.purchase(account, { operation: id, slots: 2, months: 2, expected: quote.total, expectedDetails: [] }), /明细已变化/);
    book.runtimeSlots.purchase(account, { operation: id, slots: 2, months: 2, expected: quote.total, expectedDetails: quote.details },
      { reference: order.reference, yuan: quote.total / 100, milkPerYuan: 100 }, () => tickets.saveHandling(id, 'runtime', '已核对'));
    assert.deepEqual(tickets.detail(id, account).actualRent, quote);
    assert.equal(tickets.detail(id, account).projectNotes.runtime, '已核对');
  } finally { book.close(); }
});

test('skill review chooses a verified model and separates diagnostics and blocked tools', () => {
  assert.deepEqual(skillReviewTargets([
    { model: 'gpt-5.4-mini', label: 'GPT-5.4 mini', efforts: ['low', 'medium'] },
    { model: 'gpt-6-luna-release', label: 'GPT-6 Luna', efforts: ['high', 'medium'] },
    { model: 'gpt-5.6-luna', label: 'GPT-5.6 Luna', efforts: ['medium'] },
    { model: 'unknown-model', label: 'Model', efforts: ['high'] },
  ]), [
    { model: 'gpt-6-luna-release', effort: 'high' },
    { model: 'gpt-5.6-luna', effort: 'medium' },
    { model: 'gpt-5.4-mini', effort: 'medium' },
  ]);
  assert.equal(classifySkillReviewEvent({ type: 'item.completed', item: { type: 'error' } }).kind, 'diagnostic');
  assert.equal(classifySkillReviewEvent({ type: 'item.updated', item: { type: 'todo_list' } }).kind, 'state');
  assert.equal(classifySkillReviewEvent({ type: 'item.started', item: { type: 'command_execution' } }).kind, 'tool');
  assert.equal(classifySkillReviewEvent({ type: 'item.completed', item: { type: 'future_event' } }).kind, 'unknown');
  assert.equal(classifySkillReviewEvent({ type: 'turn.failed' }).kind, 'failure');
  assert.equal(contextUsagePercent(64, 100), 64);
  assert.equal(contextUsagePercent(10, undefined), undefined);
});

test('independent browsers read the same account marker without crossing an environment, session or account', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-subagent-reads-'));
  const registry = path.join(root, 'registry');
  await mkdir(registry);
  const book = new Accounts(path.join(root, 'accounts.sqlite'));
  let app: Awaited<ReturnType<typeof gateway>> | undefined;
  try {
    const password = 'fixture passphrase 123';
    const owner = await book.create('marker-owner', password), stranger = await book.create('marker-stranger', password);
    book.bind(owner, 1000);
    book.bind(stranger, 1001);
    const a = await book.login('marker-owner', password), b = await book.login('marker-owner', password);
    const c = await book.login('marker-stranger', password);
    assert.notEqual(a.token, b.token);
    const [env] = book.environments(owner), [otherEnv] = book.environments(stranger);
    const session = 'a'.repeat(64), child = 'b'.repeat(64), marker = 'answer:' + 'c'.repeat(64);
    app = await gateway({ host: '127.0.0.1', port: 0, stateDir: root, workerRegistry: registry, managerSocket: 'unused' }, root, 'client');
    book.db.prepare('INSERT INTO subagent_read_marks VALUES(?,?,?,?,?)').run(owner, env.id, session, child, marker);
    const read = (token: string, environment: string, id = session) => app!.inject({
      url: '/api/sessions/' + id + '/subagent-read?environment=' + environment,
      headers: { cookie: 'session=' + token },
    });
    for (const browser of [a, b]) {
      const response = await read(browser.token, env.id);
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { read: { [child]: marker } });
    }
    assert.deepEqual((await read(b.token, env.id, 'e'.repeat(64))).json(), { read: {} });
    assert.deepEqual((await read(c.token, otherEnv.id)).json(), { read: {} });
    assert.notEqual((await read(c.token, env.id)).statusCode, 200);
  } finally { await app?.close(); book.close(); await rm(root, { recursive: true, force: true }); }
});
