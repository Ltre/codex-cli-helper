import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import sharp from 'sharp';
import { Accounts } from '../apps/server/accounts.js';
import { MilkBilling, storagePriceVersion, trafficBlockBytes } from '../apps/server/milk-billing.js';
import { TaskSlots } from '../apps/server/task-slots.js';
import { RechargeTickets, milkPerYuan } from '../apps/server/recharge-tickets.js';
import { SupportLinks } from '../apps/server/support-links.js';
import { totpCode } from '../apps/server/totp.js';
import { TransferBilling } from '../apps/server/transfer-billing.js';
import { readModelPolicy, checkModelPolicy } from '../apps/server/model-policy.js';
import { mergeTranscript, sessionTitlePreview, type ConversationMessage } from '../apps/web/src/conversation-content.js';
import { gibibyte, mebibyte } from '../packages/storage-units.js';

async function fixture() {
  const book = new Accounts(':memory:');
  const id = await book.create('customer-fixture', 'fixture password 123');
  book.adjustMilk(id, 15_000, 'test funding');
  return { book, id };
}

test('binary migration applies current tier prices to legacy purchases', async () => {
  const { book, id } = await fixture();
  try {
    assert.equal(book.get(id)?.storage_quota, 1_073_741_824);
    assert.equal(gibibyte / mebibyte, 1024);
    const paidId = await book.create('legacy-tier', 'fixture password 456');
    book.db.prepare('UPDATE accounts SET storage_quota=1500000000,milk=5000 WHERE id=?').run(paidId);
    book.db.prepare('INSERT INTO milk_storage_entitlements VALUES(?,?,?)').run(paidId, 1_500_000_000, randomUUID());
    book.db.exec("DELETE FROM milk_billing_settings WHERE key='storage_binary_migration'");
    const billing = new MilkBilling(book.db);
    assert.equal(billing.storageOptions(paidId).quota, 1.5 * gibibyte);
    assert.deepEqual(billing.storageOptions(paidId).options.map(option => option.amount), [1400, 2700, 3900, 5000, 6000, 6900, 7700, 8400, 9000]);
    assert.equal(billing.purchaseStorage(paidId, randomUUID(), 1.5 * gibibyte, 2 * gibibyte, storagePriceVersion).balance, 3600);
    assert.equal(new MilkBilling(book.db).storageOptions(paidId).quota, 2 * gibibyte);
  } finally { book.close(); }
});

test('a migrated 2 GB account ignores the old 4500g credit and settles the quoted difference once', async () => {
  const { book, id } = await fixture();
  try {
    const current = 2 * gibibyte, target = 2.5 * gibibyte;
    book.db.prepare('UPDATE accounts SET storage_quota=? WHERE id=?').run(current, id);
    book.db.prepare('INSERT INTO milk_storage_entitlements VALUES(?,?,?)').run(id, current, randomUUID());
    book.db.exec('CREATE TABLE IF NOT EXISTS milk_storage_credit(account_id INTEGER PRIMARY KEY, amount INTEGER NOT NULL)');
    book.db.prepare('INSERT INTO milk_storage_credit VALUES(?,4500)').run(id);
    const billing = new MilkBilling(book.db);
    const quote = billing.storageOptions(id);
    assert.deepEqual(quote.options.slice(0, 2), [{ bytes: target, amount: 1300 }, { bytes: 3 * gibibyte, amount: 2500 }]);
    assert.deepEqual(quote.options.at(-1), { bytes: 6 * gibibyte, amount: 7600 });
    const operation = randomUUID();
    assert.throws(() => billing.purchaseStorage(id, operation, current, target, 2), /价格已变化/);
    assert.equal(billing.wallet(id).balance, 15000);
    assert.equal(billing.storageOptions(id).quota, current);
    const result = billing.purchaseStorage(id, operation, current, target, quote.version);
    assert.equal(result.balance, 13700);
    assert.equal(result.quota, target);
    assert.deepEqual(result.options[0], { bytes: 3 * gibibyte, amount: 1200 });
    assert.equal(billing.purchaseStorage(id, operation, current, target, quote.version).balance, 13700);
    assert.deepEqual(book.db.prepare('SELECT amount FROM milk_billing_ledger WHERE account_id=?').all(id).map(row => row.amount), [1300]);
  } finally { book.close(); }
});

test('download at an exact traffic block charges its base without a tail, while a partial block charges a separate tail', async () => {
  const { book, id } = await fixture();
  try {
    const meter = new TransferBilling(book.db, book.milkBilling), environment = 'a'.repeat(32);
    const whole = meter.start(randomUUID(), id, environment, 'down', 1);
    meter.progress(whole, 'file', trafficBlockBytes);
    meter.finishPart(whole, 'file');
    const tail = meter.start(randomUUID(), id, environment, 'down', 1);
    meter.progress(tail, 'file', 28);
    meter.finishPart(tail, 'file');
    meter.finishPart(tail, 'file');
    assert.deepEqual(book.db.prepare('SELECT purpose,amount FROM milk_billing_ledger ORDER BY sequence').all().map(row => [row.purpose, row.amount]),
      [['transfer_down', 1], ['transfer_down_base', 2], ['transfer_down_base', 2], ['transfer_down_tail', 1]]);
  } finally { book.close(); }
});

test('account-wide task rentals are shared and an expired active rental is held until its turn finishes', async () => {
  const { book, id } = await fixture();
  try {
    const slots = new TaskSlots(book.db);
    assert.equal(slots.base(id), 2);
    const expires = Date.now() + 60_000;
    slots.configure(id, 3, [expires]);
    assert.equal(slots.claim(id, 'first', 'one'), true);
    assert.equal(slots.claim(id, 'second', 'two'), false);
    slots.configure(id, 3, []);
    assert.equal(slots.view(id).rentals[0].environment, 'first');
    slots.release(id, 'first', 'one');
    assert.equal(slots.claim(id, 'second', 'two'), false);
    assert.equal(slots.view(id).rentals.length, 0);
  } finally { book.close(); }
});

test('runtime leases enforce capacity, transparent quotes, repeat protection and revocation of expired access without deletion', async () => {
  const { book, id } = await fixture();
  try {
    book.addEnvironment(id, 1090, true);
    assert.throws(() => book.addEnvironment(id, 1091, true), /已满/);
    const lease = book.runtimeSlots, operation = randomUUID();
    const buy = { operation, slots: 2, months: 2, expected: 4000 };
    assert.equal(lease.purchase(id, buy).balance, 11_000);
    assert.equal(lease.purchase(id, buy).balance, 11_000);
    book.addEnvironment(id, 1091, true); book.addEnvironment(id, 1092, true);
    assert.throws(() => lease.quote(id, 1, 0), /腾出/);
    const environment = book.environments(id)[2];
    lease.assign(id, environment.id, null);
    const quote = lease.quote(id, 1, 0);
    assert.equal(quote.currentSlots, 2);
    assert.deepEqual(quote.details.map(row => row.amount), [0, -800]);
    lease.purchase(id, { operation: randomUUID(), slots: 1, months: 0, expected: -800 });
    book.db.exec('UPDATE runtime_slot_months SET valid_until=1');
    assert.equal(lease.active(id).size, 1);
    assert.equal(book.environments(id).length, 3);
  } finally { book.close(); }
});

test('slot quotes itemize prepaid upgrades and refund only future months on downgrade', async () => {
  const { book, id } = await fixture();
  try {
    const lease = book.runtimeSlots;
    lease.purchase(id, { operation: randomUUID(), slots: 2, months: 3, expected: 6000 });
    const upgrade = lease.quote(id, 3, 2);
    assert.equal(upgrade.currentSlots, 2);
    assert.deepEqual(upgrade.details.map(row => [row.before, row.slots, row.amount]),
      [[2, 3, 800], [2, 3, 800], [2, 3, 800], [0, 3, 2800], [0, 3, 2800]]);
    assert.equal(upgrade.total / milkPerYuan, 80);
    const downgrade = lease.quote(id, 1, 2);
    assert.deepEqual(downgrade.details.map(row => row.amount), [0, -800, -800, 1200, 1200]);
    assert.equal(downgrade.total / milkPerYuan, 8);
    assert.equal(lease.quote(id, 1, 1).total / milkPerYuan, -4);
  } finally { book.close(); }
});

test('cash recharge requests do not fund or create a rental, and explicit admin settlement leaves wallet funds unchanged', async () => {
  const { book, id } = await fixture();
  try {
    const recharge = new RechargeTickets(book.db, book.runtimeSlots, book.milkBilling, new TaskSlots(book.db));
    const png = (await sharp({ create: { width: 10, height: 10, channels: 3, background: '#123456' } }).png().toBuffer()).toString('base64');
    await recharge.configure({ qr: png });
    const ticket = { id: randomUUID(), monthly: 30, months: 2, slots: 1, slotMonths: 1, exchange: 20, expectedSlotYuan: 12, note: 'test', proof: [png] };
    const request = await recharge.submit(id, 'customer-fixture', ticket);
    assert.equal(request.yuan, 92);
    assert.equal(recharge.detail(ticket.id).items.exchangeMilk, 2050);
    assert.equal(book.runtimeSlots.view(id).current, 0);
    assert.equal(book.milkBilling.wallet(id).balance, 15_000);
    const confirmed = book.runtimeSlots.purchase(id, { operation: ticket.id, slots: 1, months: 1, expected: 1200 },
      { reference: 'WX-test-slot', yuan: 12, milkPerYuan });
    assert.equal(confirmed.balance, 15_000);
    assert.equal(recharge.detail(ticket.id).runtimeFulfilled, true);
    assert.equal(book.runtimeSlots.view(id).current, 1);
    assert.throws(() => recharge.resolve(ticket.id, 'processed', 'test verified'), /基础月费、奶粉兑换/);
    assert.equal(recharge.detail(ticket.id).status, 'pending');
    const monthly = recharge.project(ticket.id, 'monthly');
    assert.equal(monthly.kind, 'monthly');
    recharge.fulfill(ticket.id, 'monthly', { starts: monthly.starts, yuan: monthly.yuan, note: '' });
    recharge.fulfill(ticket.id, 'exchange', { yuan: 20, note: '' });
    assert.equal(recharge.resolve(ticket.id, 'processed', 'test verified').status, 'processed');
  } finally { book.close(); }
});

test('first paid plan starts at payment even with an account expiry and an earlier returned ticket', async () => {
  const { book, id } = await fixture();
  try {
    const now = Date.now();
    const accountExpiry = now + 13 * 86_400_000;
    book.configure(id, { expiresAt: accountExpiry });
    const billing = book.milkBilling;
    const tickets = new RechargeTickets(book.db, book.runtimeSlots, billing, new TaskSlots(book.db));
    const png = (await sharp({ create: { width: 10, height: 10, channels: 3, background: '#123456' } }).png().toBuffer()).toString('base64');
    await tickets.configure({ qr: png });
    const order = { monthly: 30, months: 1, slots: 0, slotMonths: 1, exchange: 0, note: '', proof: [png] };
    const returned = randomUUID(), paid = randomUUID();
    await tickets.submit(id, 'customer-fixture', { ...order, id: returned });
    tickets.resolve(returned, 'returned', 'fixture');
    await tickets.submit(id, 'customer-fixture', { ...order, id: paid });
    const quote = tickets.project(paid, 'monthly');
    assert.equal(quote.kind, 'monthly');
    assert.ok(quote.starts >= now && quote.starts <= Date.now());
    const balance = billing.wallet(id).balance;
    tickets.fulfill(paid, 'monthly', { starts: quote.starts, yuan: quote.yuan, note: '' });
    assert.equal(tickets.resolve(paid, 'processed', '').status, 'processed');
    assert.equal(billing.wallet(id).balance, balance + 3000);
    const [active] = billing.monthlyPeriods(id);
    const renewal = billing.monthlyQuote(id, 50, 1);
    assert.equal(renewal.starts, active.ends);
    billing.receivePayment(id, { kind: 'monthly', yuan: 50, months: 1, reference: 'fixture-pending-renewal' });
    assert.equal(billing.wallet(id).balance, balance + 3000);
  } finally { book.close(); }
});

test('support links are single-use, time-limited and bound to the original administrator session', async () => {
  const { book, id } = await fixture();
  try {
    const links = new SupportLinks(book), now = Date.now(), step = Math.floor(now / 30_000);
    const setup = book.startAdminEnrollment();
    assert.throws(() => links.create(id, setup.token, now), /完成 TOTP/);
    const administrator = book.confirmTotp(setup.account.id, setup.token, totpCode(setup.secret, step));
    const token = links.create(id, administrator.token, now).path.split('#')[1];
    const audit = (actor: number, customer: number) => assert.deepEqual([actor, customer], [administrator.account.id, id]);
    assert.throws(() => links.redeem(token, audit, now + 120_000), /过期/);
    const valid = links.redeem(token, audit, now + 30_000);
    assert.equal(book.session(valid.token)?.id, id);
    assert.throws(() => links.redeem(token, audit, now + 30_001), /已使用/);
    const oldCredentials = links.create(id, administrator.token, now).path.split('#')[1];
    await book.update(id, undefined, 'updated fixture password 123');
    assert.throws(() => links.redeem(oldCredentials, audit, now + 35_000), /无效/);
    const revoked = links.create(id, administrator.token, now).path.split('#')[1];
    book.logout(administrator.token);
    assert.throws(() => links.redeem(revoked, audit, now + 35_001), /无效/);
  } finally { book.close(); }
});

test('model restrictions distinguish exact combinations and whole-model bans', () => {
  const policy = readModelPolicy({ fastDisabled: true, disabled: [{ model: 'first', effort: 'high' }, { model: 'second', effort: '*' }] });
  assert.doesNotThrow(() => checkModelPolicy(policy, 'first', 'medium', false));
  assert.throws(() => checkModelPolicy(policy, 'first', 'high', false), /禁用/);
  assert.throws(() => checkModelPolicy(policy, 'second', undefined, false), /禁用/);
  assert.throws(() => checkModelPolicy(policy, 'third', undefined, true), /闪电/);
});

test('identified final replies follow late steps of the same turn and grapheme truncation preserves emoji', () => {
  const history: ConversationMessage[] = [
    { id: 'user', role: 'user', text: '问题', turnId: 'a' },
    { id: 'final', role: 'assistant', text: '总结', turnId: 'a', phase: 'final_answer' },
    { id: 'tool', role: 'operation', text: '', turnId: 'a' },
    { id: 'next', role: 'user', text: '追问', turnId: 'b' },
  ];
  assert.deepEqual(mergeTranscript(history, []).map(row => row.id), ['user', 'tool', 'final', 'next']);
  assert.equal(sessionTitlePreview('中'.repeat(16) + '👩‍💻末尾'), '中'.repeat(16) + '👩‍💻...');
});
