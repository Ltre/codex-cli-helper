import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Accounts } from '../apps/server/accounts.js';
import { PaidSlots, paidMessageOperation } from '../apps/server/paid-slots.js';
import { CustomerTasks, WorkMeter, type WorkEvent } from '../apps/server/work-meter.js';
import { TransferBilling } from '../apps/server/transfer-billing.js';
import { storagePriceVersion, trafficBlockBytes } from '../apps/server/milk-billing.js';
import { gibibyte } from '../packages/storage-units.js';

async function customer() {
  const accounts = new Accounts(':memory:');
  const id = await accounts.create('billing-customer', 'Password-for-fixture!');
  accounts.adjustMilk(id, 5000, 'test funding');
  return { accounts, id, billing: accounts.milkBilling };
}

test('self-service expansion settles only the difference and treats manually granted tiers separately', async () => {
  const { accounts, id, billing } = await customer();
  try {
    const first = randomUUID(), second = randomUUID();
    assert.equal(billing.purchaseStorage(id, first, gibibyte, 1.5 * gibibyte, storagePriceVersion).balance, 3200);
    assert.equal(billing.purchaseStorage(id, first, gibibyte, 1.5 * gibibyte, storagePriceVersion).balance, 3200);
    assert.equal(billing.purchaseStorage(id, second, 1.5 * gibibyte, 2 * gibibyte, storagePriceVersion).balance, 1800);
    assert.throws(() => billing.purchaseStorage(id, randomUUID(), gibibyte, 2 * gibibyte, storagePriceVersion), /变化/);
    accounts.configure(id, { storageQuota: 1_800_000_000 });
    assert.deepEqual(billing.storageOptions(id).options, []);
    assert.equal(billing.wallet(id).balance, 1800);
  } finally { accounts.close(); }
});

test('reserve holds are charged on assignment, immediate slots stay separate, cancellation releases both authorizations', async () => {
  const { accounts, id, billing } = await customer();
  const pending = new Map<string, 'active' | 'done'>();
  const queue = new PaidSlots(accounts.db, billing, async (slot, start) => {
    if (start) pending.set(slot.id, 'active');
    const state = pending.get(slot.id) ?? 'ready';
    return { state, accepted: state !== 'ready' };
  }, () => true);
  const environment = 'a'.repeat(32);
  const submit = (session: string, kind: 'reserve' | 'immediate') => queue.submit({
    id: randomUUID(), account_id: id, environment, uid: 1000, session_id: session.repeat(64), kind,
  });
  try {
    billing.setReserveSlotCap(1);
    const first = submit('1', 'reserve'), waiting = submit('2', 'reserve'), instant = submit('3', 'immediate');
    // Give the bookings different timestamps so they cannot tie on a fast test run.
    accounts.db.prepare('UPDATE paid_slots SET requested=? WHERE id=?').run(first.requested + 1, waiting.id);
    assert.equal(billing.wallet(id).balance, 5000);
    await queue.tick();
    assert.equal(billing.wallet(id).balance, 4918);
    assert.deepEqual(queue.publicUsage(), { capacity: 1, occupied: 1, waiting: 1 });
    assert.equal(queue.list(id, environment, instant.session_id)?.state, 'active');
    queue.cancel(id, environment, waiting.session_id, waiting.id);
    assert.equal(billing.wallet(id).frozen, 30);
    billing.release(id, paidMessageOperation(first.id));
    pending.set(first.id, 'done');
    await queue.tick();
    assert.equal(queue.publicUsage().occupied, 0);
    assert.equal(billing.wallet(id).balance, 4918);
  } finally { accounts.close(); }
});

test('traffic uses actual byte checkpoints, aggregates a batch and settles failed tail only once', async () => {
  const { accounts, id, billing } = await customer();
  const transfers = new TransferBilling(accounts.db, billing), owner = 'b'.repeat(32);
  try {
    const task = transfers.start(randomUUID(), id, owner, 'up', 2);
    transfers.progress(task, 'a:0', trafficBlockBytes - 3);
    transfers.progress(task, 'a:0', trafficBlockBytes - 3);
    transfers.finishPart(task, 'a');
    assert.equal(billing.wallet(id).balance, 5000);
    transfers.progress(task, 'b:0', 4);
    assert.equal(billing.wallet(id).balance, 4999);
    transfers.finishPart(task, 'b');
    transfers.finishPart(task, 'b');
    assert.equal(billing.wallet(id).balance, 4996);
    assert.deepEqual(accounts.db.prepare('SELECT purpose,amount,balance FROM milk_billing_ledger ORDER BY sequence').all().map(row =>
      [row.purpose, row.amount, row.balance]), [['transfer_up', 1, 4999], ['transfer_up_base', 2, 4997], ['transfer_up_tail', 1, 4996]]);
    assert.equal(billing.wallet(id).frozen, 0);
    const failed = transfers.start(randomUUID(), id, owner, 'down', 1);
    transfers.progress(failed, 'file', 1);
    transfers.finish(failed);
    transfers.finish(failed);
    assert.equal(billing.wallet(id).balance, 4995);
  } finally { accounts.close(); }
});

test('ending a partially rejected upload batch releases the reservation and bills only actual traffic', async () => {
  const { accounts, id, billing } = await customer();
  const transfers = new TransferBilling(accounts.db, billing), environment = 'b'.repeat(32);
  try {
    const task = transfers.start(randomUUID(), id, environment, 'up', 5);
    transfers.progress(task, 'first:0', 17);
    transfers.finishPart(task, 'first');
    transfers.progress(task, 'second:0', 23);
    transfers.finishPart(task, 'second');
    assert.equal(billing.wallet(id).frozen, 3);
    transfers.finish(task);
    transfers.finish(task);
    assert.deepEqual(billing.wallet(id), { balance: 4999, frozen: 0, available: 4999 });
    transfers.finish(transfers.start(randomUUID(), id, environment, 'up', 3));
    assert.deepEqual(billing.wallet(id), { balance: 4999, frozen: 0, available: 4999 });
    assert.deepEqual(accounts.db.prepare('SELECT purpose,amount FROM milk_billing_ledger').all().map(row =>
      [row.purpose, row.amount]), [['transfer_up_tail', 1]]);
  } finally { accounts.close(); }
});

test('native acceptance and completed replies are idempotent and turns within 30 seconds share one task', async () => {
  const { accounts, id, billing } = await customer();
  new PaidSlots(accounts.db, billing, async () => ({ state: 'ready' }), () => true);
  const tasks = new CustomerTasks(accounts.db, billing), db = new DatabaseSync(':memory:'), meter = new WorkMeter(db);
  try {
    const owner = 'c'.repeat(32), session = 'c'.repeat(64), operation = randomUUID();
    const first = Date.now() - 60_000;
    const source = { environment: owner, account: id, since: first };
    billing.hold(id, operation, 'codex_turn', 15);
    meter.record(owner, session, 't1', operation, 'start', 't1:start', first);
    meter.record(owner, session, 't1', operation, 'sent', 't1:sent', first);
    meter.record(owner, session, 't1', operation, 'commentary', 't1:intermediate', first + 100);
    meter.record(owner, session, 't1', operation, 'final', 't1:final', first + 1000);
    meter.record(owner, session, 't1', operation, 'finish', 't1:finish', first + 1000);
    meter.record(owner, session, 't1', operation, 'release', 't1:release', first + 1000);
    meter.record(owner, session, 't2', undefined, 'start', 't2:start', first + 10_000);
    meter.record(owner, session, 't2', undefined, 'finish', 't2:finish', first + 11_000);
    const events = meter.list(owner, 0) as unknown as WorkEvent[];
    for (const event of [...events, ...events]) tasks.apply(source, event, false);
    assert.equal(billing.wallet(id).balance, 4994);
    assert.equal(billing.wallet(id).frozen, 0);
    assert.equal(tasks.overview().accounts[0].total, 1);
    assert.equal(tasks.overview().accounts[0].duration, 11_000);
  } finally { db.close(); accounts.close(); }
});

test('confirmed monthly deposit leaves rental settlement separate without re-enabling accounts', async () => {
  const { accounts, id, billing } = await customer();
  try {
    accounts.configure(id, { enabled: false, reason: 'test disabled' });
    accounts.db.prepare('INSERT INTO milk_environment_entitlements VALUES(?,3)').run(id);
    const order = { kind: 'monthly', yuan: 80, reference: 'transfer-8001', endAt: Date.now() + 86_400_000 };
    assert.equal(billing.receivePayment(id, order).balance, 13_500);
    assert.equal(billing.receivePayment(id, order).repeated, true);
    assert.equal(accounts.get(id)?.enabled, 0);
    assert.equal(accounts.get(id)?.expires_at, order.endAt);
    assert.throws(() => billing.receivePayment(id, { ...order, reference: 'transfer-8002' }), /重复续费/);
    assert.throws(() => billing.receivePayment(id, { ...order, yuan: 50 }), /已登记/);
  } finally { accounts.close(); }
});
