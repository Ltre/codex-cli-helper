import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import sharp from 'sharp';
import { Accounts } from '../apps/server/accounts.js';
import { CustomerFinance } from '../apps/server/customer-finance.js';
import { zipPrice } from '../apps/server/folder-archive.js';
import { addSingaporeMonths } from '../apps/server/milk-billing.js';
import { RechargeTickets } from '../apps/server/recharge-tickets.js';
import { TaskSlots } from '../apps/server/task-slots.js';
import { mebibyte } from '../packages/storage-units.js';

test('recharge projects credit only the selected project, preserve original Telegram documents and defer future monthly credits', async () => {
  const book = new Accounts(':memory:'), account = await book.create('fixture', 'sample passphrase 123');
  const billing = book.milkBilling, slots = new TaskSlots(book.db);
  const tickets = new RechargeTickets(book.db, book.runtimeSlots, billing, slots);
  const image = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#294057' } }).png().toBuffer();
  const proof = image.toString('base64'), id = randomUUID(), realFetch = globalThis.fetch;
  try {
    await tickets.configure({ qr: proof, bot: '12345:sample-token-only-for-tests', chat: '-123456' });
    const paidUntil = addSingaporeMonths(Date.now(), 1);
    book.db.prepare('UPDATE accounts SET expires_at=? WHERE id=?').run(paidUntil, account);
    book.db.prepare('INSERT INTO milk_payment_receipts VALUES(?,?,?,?,?,?,?,?)')
      .run('fixture-legacy-paid-month', account, 'monthly', 30, 3000, 0, paidUntil, Date.now());
    await tickets.submit(account, 'fixture', { id, monthly: 50, months: 2, slots: 0, slotMonths: 1, exchange: 20,
      taskSlots: 2, taskMonths: 2, note: '请核对凭证', proof: [proof] });
    assert.equal(billing.wallet(account).balance, 0);
    const order = tickets.project(id, 'monthly');
    assert.equal(order.kind, 'monthly');
    assert.equal(order.starts, paidUntil);
    const activation = { yuan: 100, starts: paidUntil, note: '已核对两个月' };
    tickets.fulfill(id, 'monthly', activation);
    tickets.fulfill(id, 'monthly', activation);
    assert.equal(billing.wallet(account).balance, 0);
    const periods = billing.monthlyPeriods(account);
    assert.deepEqual(periods.map(row => [row.tier, row.milk, row.released]), [[50, 5100, null], [50, 5100, null]]);
    assert.equal(periods[0].starts, paidUntil);
    assert.equal(periods[0].ends, periods[1].starts);
    book.db.prepare('UPDATE milk_monthly_periods SET starts=? WHERE account=? AND period=0').run(Date.now() - 1, account);
    billing.releaseMonthly(); billing.releaseMonthly();
    assert.equal(billing.wallet(account).balance, 5100);
    tickets.fulfill(id, 'exchange', { yuan: 20, note: '' });
    tickets.fulfill(id, 'parallel', { yuan: 20, note: '已确认到账' });
    assert.equal(billing.wallet(account).balance, 7150);
    assert.equal(slots.view(account).rentals.length, 2);
    assert.throws(() => tickets.resolve(id, 'returned', ''), /已.*代办/);
    const requests: string[] = [];
    globalThis.fetch = (async (url, options) => {
      const target = String(url).split('/').at(-1)!;
      requests.push(target);
      if (target === 'sendMessage') assert.match(String(options?.body), /基础月费 100 元.*奶粉兑换 20 元.*并行任务槽位租用 20 元.*请核对凭证/);
      else {
        const document = (options?.body as FormData).get('document') as File;
        assert.equal(document.type, 'image/png');
        assert.deepEqual(Buffer.from(await document.arrayBuffer()), image);
      }
      return Response.json({ ok: true });
    }) as typeof fetch;
    await tickets.notify(); await tickets.notify();
    assert.deepEqual(requests, ['sendMessage', 'sendDocument']);
    assert.equal(tickets.detail(id).notified, 1);
    assert.equal(tickets.detail(id).projectNotes.monthly, '已核对两个月');
  } finally { globalThis.fetch = realFetch; book.close(); }
});

test('8-hour activity periods are limited per account and ZIP independently rounds all three dimensions', async () => {
  const book = new Accounts(':memory:'), account = await book.create('fixture', 'sample passphrase 123');
  try {
    const billing = book.milkBilling, first = Date.parse('2026-12-16T00:00:00+08:00');
    for (const hour of [0, 1, 7, 8, 15, 16, 22]) billing.rewardActivity(account, first + hour * 3600_000);
    assert.equal(billing.wallet(account).balance, 45);
    assert.equal(billing.statement(account).filter(row => row.purpose === '每日活跃奖励').length, 3);
    assert.equal(zipPrice(40 * mebibyte, 100, 200), 3);
    assert.equal(zipPrice(40 * mebibyte + 1, 101, 201), 6);
    assert.equal(zipPrice(0, 0, 1), 1);
  } finally { book.close(); }
});

test('finance isolates the account and deducts slot refunds from their category in the filtered CSV', async () => {
  const book = new Accounts(':memory:'), account = await book.create('fixture', 'sample passphrase 123');
  const other = await book.create('other', 'sample passphrase 123');
  try {
    new TaskSlots(book.db);
    book.adjustMilk(account, 5000, '测试发放');
    book.adjustMilk(other, 1000, '另一个客户');
    const billing = book.milkBilling;
    billing.recordAdjustment(account, 'fixture', -900, '运行环境槽位结算', 4100);
    billing.recordAdjustment(account, 'fixture', 300, '运行环境槽位租用', 4400);
    const finance = new CustomerFinance(book.db, book.runtimeSlots), summary = finance.view(account, {});
    assert.equal(summary.core.net, 600);
    assert.equal(summary.core.refund, 300);
    assert.equal(summary.composition[0].purpose, '运行环境槽位租用');
    const csv = [...finance.csv(account, { kind: '退款' })].join('');
    assert.match(csv, /运行环境槽位租用.*300/);
    assert.doesNotMatch(csv, /测试发放|另一个客户|"-900"/);
  } finally { book.close(); }
});

test('finance distinguishes a lease ending mid-month from a balance still due', async () => {
  const book = new Accounts(':memory:'), account = await book.create('fixture', 'sample passphrase 123');
  try {
    new TaskSlots(book.db);
    const now = Date.parse('2026-12-16T12:00:00+08:00'), month = 2026 * 12 + 11;
    const january = Date.parse('2027-01-01T00:00:00+08:00'), expiry = Date.parse('2027-01-15T12:00:00+08:00');
    const save = book.db.prepare('INSERT OR REPLACE INTO runtime_slot_months VALUES(?,?,?,?,?)');
    save.run(account, month, 2, 2000, null);
    const finance = new CustomerFinance(book.db, book.runtimeSlots);
    const forecast = () => finance.view(account, {}, now).forecast;
    assert.equal(forecast().runtimeDue, 2000);
    assert.equal(forecast().runtimeUntil, january);
    save.run(account, month + 1, 2, 2000, expiry);
    assert.equal(forecast().runtimeUntil, expiry);
    assert.equal(forecast().runtimeRenewalNeeded, true);
    assert.equal(forecast().runtimeDue, 0);
    assert.equal(book.runtimeSlots.quote(account, 2, 0, expiry).total, 0);
    save.run(account, month + 1, 1, 1200, null);
    assert.equal(forecast().runtimeDue, 800);
    assert.equal(forecast().runtimeUntil, january);
    assert.equal(forecast().runtimeRenewalNeeded, true);
    assert.equal(book.runtimeSlots.quote(account, 2, 0, january).total, 800);
    save.run(account, month + 1, 2, 2000, Date.parse('2027-02-01T00:00:00+08:00'));
    assert.equal(forecast().runtimeRenewalNeeded, false);
    assert.equal(forecast().runtimeDue, 0);
    assert.equal(book.milkBilling.wallet(account).balance, 0);
  } finally { book.close(); }
});

test('runtime downgrade keeps an occupied slot even if the vacant slot was lower numbered', async () => {
  const book = new Accounts(':memory:'), account = await book.create('fixture', 'sample passphrase 123');
  try {
    book.adjustMilk(account, 15_000, '测试发放');
    const runtime = book.runtimeSlots;
    const opening = runtime.quote(account, 3, 2);
    runtime.purchase(account, { operation: randomUUID(), slots: 3, months: 2, expected: opening.total });
    for (const uid of [1006, 1007, 1008, 1009]) book.addEnvironment(account, uid, true);
    const original = runtime.view(account).environments;
    const vacant = original.find(row => row.slot === 2)!;
    const retained = original.find(row => row.slot === 3)!;
    runtime.assign(account, String(vacant.id), null);
    const quote = runtime.quote(account, 2, 0);
    runtime.purchase(account, { operation: randomUUID(), slots: 2, months: 0, expected: quote.total });
    assert.equal(runtime.view(account).environments.find(row => row.id === retained.id)?.slot, 2);
    assert.equal(runtime.view(account).environments.find(row => row.id === vacant.id)?.slot, null);
  } finally { book.close(); }
});
