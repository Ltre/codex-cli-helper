import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { io, type Socket } from 'socket.io-client';
import { Accounts, clientDeviceCookie } from '../apps/server/accounts.js';
import { CustomerFinance } from '../apps/server/customer-finance.js';
import { gateway } from '../apps/server/gateway.js';
import { TaskSlots } from '../apps/server/task-slots.js';
import { totpCode } from '../apps/server/totp.js';

test('an unfunded native download reports only to the initiating workspace session', {
  skip: process.getuid !== undefined && process.getuid() !== 0 ? 'Worker fixture requires a root-owned registry entry' : false,
  timeout: 10_000,
}, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-download-shortage-'));
  const registry = path.join(root, 'registry');
  await mkdir(registry);
  const uid = 65533;
  const worker = path.join(registry, `${uid}.json`);
  await writeFile(worker, JSON.stringify({ uid, socket: `/run/codex-web-monitor/worker-${uid}.sock` }), { mode: 0o600 });
  await chmod(worker, 0o400);
  const book = new Accounts(path.join(root, 'accounts.sqlite'));
  const config = { host: '127.0.0.1', port: 0, stateDir: root, workerRegistry: registry, managerSocket: 'unused' };
  let client: Awaited<ReturnType<typeof gateway>> | undefined, socket: Socket | undefined;
  try {
    const username = 'download-fixture', password = 'fixture passphrase 123';
    const customer = await book.create(username, password);
    book.bind(customer, uid);
    const [{ id: environment }] = book.environments(customer);
    const first = await book.login(username, password), second = await book.login(username, password);
    assert.equal(book.milkBilling.wallet(customer).available, 0);
    client = await gateway(config, path.join(root, 'web'), 'client');
    const listener = await client.listen({ port: 0, host: '127.0.0.1' });
    const firstHeaders = { cookie: 'session=' + first.token };
    const workspace = socket = io(listener, { transports: ['websocket'], extraHeaders: firstHeaders, auth: { environment },
      timeout: 4000, reconnection: false });
    await new Promise<void>((resolve, reject) => {
      workspace.once('connect', resolve);
      workspace.once('connect_error', reject);
    });
    const notices: string[] = [];
    socket.on('download.insufficient', message => notices.push(message));
    const url = '/api/files/download?' + new URLSearchParams({ environment, path: 'fixture.txt' });
    const tagged = url + '&downloadSocket=' + encodeURIComponent(socket.id!);
    assert.equal((await client.inject({ url: tagged })).statusCode, 401);
    const untagged = await client.inject({ url, headers: firstHeaders });
    const otherBrowser = await client.inject({ url: tagged, headers: { cookie: 'session=' + second.token } });
    for (const response of [untagged, otherBrowser]) {
      assert.equal(response.statusCode, 409, response.body);
      assert.equal(response.json().code, 'MILK_INSUFFICIENT');
    }
    const notice = new Promise<string>(resolve => workspace.once('download.insufficient', resolve));
    const response = await client.inject({ url: tagged, headers: firstHeaders });
    assert.equal(response.statusCode, 204, response.body);
    assert.equal(await notice, '可用奶粉余额不足');
    assert.deepEqual(notices, ['可用奶粉余额不足']);
  } finally {
    socket?.disconnect(); await client?.close(); book.close();
    await chmod(worker, 0o600);
    await rm(root, { recursive: true, force: true });
  }
});

test('one-time support on the client origin issues the ordinary session and account-specific TOTP credential', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-supported-login-'));
  const registry = path.join(root, 'registry'), web = path.join(root, 'web');
  await mkdir(registry); await mkdir(web);
  await writeFile(path.join(web, 'index.html'), '<!doctype html><title>Client workbench fixture</title>');
  const book = new Accounts(path.join(root, 'accounts.sqlite'));
  const config = { host: '127.0.0.1', port: 0, stateDir: root, workerRegistry: registry, managerSocket: 'unused' };
  let admin: Awaited<ReturnType<typeof gateway>> | undefined, client: typeof admin;
  try {
    const password = 'fixture passphrase 123';
    const customer = await book.create('client-fixture', password), other = await book.create('client-other', password);
    const step = Math.floor(Date.now() / 30_000);
    const original = await book.login('client-fixture', password);
    const enrollment = book.beginTotp(customer, original.token, true);
    book.confirmTotp(customer, original.token, totpCode(enrollment.secret, step), true);
    const otherLogin = await book.login('client-other', password);
    const otherTotp = book.beginTotp(other, otherLogin.token, true);
    const otherSession = book.confirmTotp(other, otherLogin.token, totpCode(otherTotp.secret, step), true);
    const setup = book.startAdminEnrollment();
    const administrator = book.confirmTotp(setup.account.id, setup.token, totpCode(setup.secret, step));
    const adminHeaders = { cookie: 'admin_session=' + administrator.token, 'x-csrf-token': administrator.csrf };
    admin = await gateway(config, web, 'admin'); client = await gateway(config, web, 'client');
    const issue = '/api/admin/accounts/' + customer + '/support-link';
    assert.equal((await client.inject({ method: 'POST', url: issue, headers: adminHeaders })).statusCode, 404);
    assert.equal((await admin.inject({ method: 'POST', url: issue, headers: { cookie: adminHeaders.cookie } })).statusCode, 403);
    const issued = await admin.inject({ method: 'POST', url: issue, headers: adminHeaders });
    assert.equal(issued.statusCode, 200, issued.body);
    const generated = new URL(issued.json().path, 'http://localhost');
    assert.equal(generated.pathname, '/support/');
    assert.equal((await client.inject({ url: generated.pathname })).statusCode, 200);
    assert.equal((await admin.inject({ url: generated.pathname })).statusCode, 404);
    const redeem = '/api/support/redeem', payload = { token: generated.hash.slice(1) };
    assert.equal((await admin.inject({ method: 'POST', url: redeem, payload })).statusCode, 404);
    assert.equal((await client.inject({ method: 'POST', url: redeem, headers: { origin: 'https://other.invalid' }, payload })).statusCode, 403);
    const open = () => client!.inject({ method: 'POST', url: redeem, headers: { host: 'localhost', origin: 'http://localhost', 'sec-fetch-site': 'same-origin' }, payload });
    const [first, second] = await Promise.all([open(), open()]);
    const [granted, rejected] = first.statusCode === 200 ? [first, second] : [second, first];
    assert.equal(granted.statusCode, 200, granted.body);
    assert.equal(rejected.statusCode, 404);
    assert.equal(granted.headers['cache-control'], 'private, no-store');
    const session = granted.cookies.find(item => item.name === 'session')!;
    const device = granted.cookies.find(item => item.name === clientDeviceCookie('client-fixture'))!;
    assert.equal(session.httpOnly, true);
    assert.equal(device.httpOnly, true);
    assert.equal(device.path, '/api/login');
    assert.equal(device.maxAge, 30 * 86400);
    const headers = { cookie: 'session=' + session.value, 'x-csrf-token': granted.json().csrf };
    assert.equal((await client.inject({ url: '/api/me', headers })).json().account.id, customer);
    assert.equal((await client.inject({ url: '/api/prompts', headers: { ...headers, 'x-csrf-token': otherSession.csrf } })).statusCode, 409);
    assert.equal((await client.inject({ method: 'POST', url: '/api/prompts', headers, payload: { text: '测试工作台写入' } })).statusCode, 200);
    assert.equal(book.session(otherSession.token)?.id, other);
    assert.equal(book.session(administrator.token)?.id, administrator.account.id);
    assert.equal((await client.inject({ method: 'POST', url: '/api/logout', headers })).statusCode, 200);
    const login = (username: string) => client!.inject({ method: 'POST', url: '/api/login',
      headers: { cookie: device.name + '=' + device.value }, payload: { username, password } });
    assert.equal((await login('client-fixture')).json().account.id, customer);
    assert.equal((await login('client-other')).json().totpRequired, true);
    assert.equal(book.db.prepare('SELECT count(*) AS total FROM admin_business_audit WHERE steps LIKE ?').get('%通过一次性链接登录客户工作台%')?.total, 1);
    await book.update(customer, undefined, 'fixture password updated 123');
    const newPassword = await client.inject({ method: 'POST', url: '/api/login', headers: { cookie: device.name + '=' + device.value },
      payload: { username: 'client-fixture', password: 'fixture password updated 123' } });
    assert.equal(newPassword.json().totpRequired, true);
  } finally {
    await client?.close(); await admin?.close(); book.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('TOTP reminders retry one hour after Later, respect three-day snoozes, and stop once bound', async () => {
  const book = new Accounts(':memory:');
  try {
    const id = await book.create('totp-reminder', 'fixture passphrase 123');
    const now = Date.now(), day = 86400_000, hour = 3600_000;
    const first = book.totpReminder(id, undefined, now);
    assert.deepEqual(first, { due: true, nextAt: now + 2 * day });
    assert.equal(book.totpReminder(id, undefined, now + 1).due, false);
    const clicked = now + 2000;
    assert.equal(book.totpReminder(id, { later: first.nextAt! }, clicked).nextAt, clicked + hour);
    assert.equal(book.totpReminder(id, undefined, clicked + hour - 1).due, false);
    const second = book.totpReminder(id, undefined, clicked + hour);
    assert.equal(second.due, true);
    const snoozed = clicked + hour + 3000;
    assert.equal(book.totpReminder(id, { snooze: true }, snoozed).nextAt, snoozed + 3 * day);
    assert.equal(book.totpReminder(id, { later: second.nextAt! }, snoozed + 1).nextAt, snoozed + 3 * day);
    assert.equal(book.totpReminder(id, undefined, snoozed + 3 * day - 1).due, false);
    assert.equal(book.totpReminder(id, undefined, snoozed + 3 * day).due, true);
    const login = await book.login('totp-reminder', 'fixture passphrase 123');
    const setup = book.beginTotp(id, login.token, true);
    book.confirmTotp(id, login.token, totpCode(setup.secret, Math.floor(Date.now() / 30_000)), true);
    assert.deepEqual(book.totpReminder(id, undefined, now + 10 * day), { due: false, nextAt: null });
  } finally { book.close(); }
});

test('activity settings preserve existing awards and take effect at the next Singapore midnight', async () => {
  const book = new Accounts(':memory:');
  try {
    const id = await book.create('active-fixture', 'fixture passphrase 123'), bill = book.milkBilling;
    const now = Date.parse('2026-12-16T17:00:00+08:00'), midnight = Date.parse('2026-12-17T00:00:00+08:00');
    assert.throws(() => bill.setActivityPolicy(3, 20, now), /4、6、8 或 12/);
    assert.throws(() => bill.setActivityPolicy(6, 1.5, now), /整数/);
    assert.equal(bill.activity(id, now).filter(row => row.earned).length, 0);
    bill.rewardActivity(id, now);
    assert.deepEqual(bill.setActivityPolicy(6, 22, now).next, { starts: midnight, hours: 6, amount: 22 });
    bill.rewardActivity(id, midnight - 1);
    assert.equal(bill.wallet(id).balance, 15);
    bill.rewardActivity(id, midnight);
    bill.rewardActivity(id, midnight + 1);
    bill.rewardActivity(id, midnight + 6 * 3600_000);
    assert.deepEqual(bill.activity(id, midnight + 7 * 3600_000).map(row => [row.startHour, row.endHour, row.amount, row.earned]),
      [[0, 6, 22, true], [6, 12, 22, true], [12, 18, 22, false], [18, 24, 22, false]]);
    assert.equal(bill.activity(id, now).at(-1)?.amount, 15);
    assert.equal(bill.wallet(id).balance, 59);
    assert.equal(bill.statement(id).filter(row => row.purpose === '每日活跃奖励').length, 3);
    bill.setActivityPolicy(4, 30, midnight + 7 * 3600_000);
    assert.equal(bill.setActivityPolicy(6, 22, midnight + 7 * 3600_000).next, null);
  } finally { book.close(); }
});

test('milk history pages expose older records and exclude other customers', async () => {
  const book = new Accounts(':memory:');
  try {
    const id = await book.create('ledger-fixture', 'fixture passphrase 123');
    const other = await book.create('ledger-other', 'fixture passphrase 123');
    for (let i = 0; i < 112; i++) book.adjustMilk(id, 1, 'test credit');
    const operation = randomUUID();
    book.milkBilling.hold(id, operation, 'codex_final', 1);
    book.milkBilling.settle(id, operation, 1);
    book.adjustMilk(other, 50, 'test other');
    const pages = [1, 2, 99].map(page => book.milkBilling.statementPage(id, page));
    assert.deepEqual(pages.map(page => [page.page, page.total, page.entries.length]), [[1, 113, 50], [2, 113, 50], [3, 113, 13]]);
    assert.equal(new Set(pages.flatMap(page => page.entries.map(row => row.id))).size, 113);
    assert.equal(pages[0].entries[0]?.purpose, 'codex_final');
    assert.equal(pages[2].entries.at(-1)?.balance, 1);
    assert.equal(book.milkBilling.statementPage(other, 1).total, 1);
  } finally { book.close(); }
});

test('finance attributes independent slot payments and displays current and future paid months without changing ledger totals', async () => {
  const book = new Accounts(':memory:');
  try {
    new TaskSlots(book.db);
    const id = await book.create('rental-fixture', 'fixture passphrase 123'), runtime = book.runtimeSlots;
    book.adjustMilk(id, 20_000, 'test funding');
    book.milkBilling.recordAdjustment(id, 'rental-fixture', -2800, '客户额外运行环境月费', 17_200);
    const quote = runtime.quote(id, 3, 4);
    runtime.purchase(id, { operation: randomUUID(), slots: 3, months: 4, expected: quote.total });
    const finance = new CustomerFinance(book.db, runtime).view(id, {});
    assert.equal(finance.composition.find(row => row.purpose === '客户额外运行环境月费')?.net, 2800);
    assert.equal(finance.composition.find(row => row.purpose === '运行环境槽位租用')?.net, 11200);
    assert.equal(finance.rental.active, 2800);
    assert.equal(finance.rental.prepaid, 8400);
    assert.deepEqual(finance.rental.periods.map(row => row.status), ['当月生效', '未来预付', '未来预付', '未来预付']);
  } finally { book.close(); }
});

test('rental settlement detail links new debits and refunds and reconciles only complete legacy sequences', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T09:00:00+08:00') });
  const book = new Accounts(':memory:');
  try {
    const id = await book.create('settlement-fixture', 'fixture passphrase 123');
    const other = await book.create('another-customer', 'fixture passphrase 123');
    book.adjustMilk(id, 20_000, 'test funding');
    const runtime = book.runtimeSlots;
    const settle = (slots: number, months: number) => {
      const operation = randomUUID(), quote = runtime.quote(id, slots, months), payload = { operation, slots, months, expected: quote.total };
      const result = runtime.purchase(id, payload);
      const entry = Number(book.db.prepare('SELECT entry FROM runtime_slot_ledger_entries WHERE operation=?').get(operation)?.entry);
      return { result, entry, payload };
    };
    const legacy = [settle(3, 2), settle(3, 1), settle(3, 1)];
    // The old schema saved the quotes and the signed deltas but had no join table.
    book.db.exec('DELETE FROM runtime_slot_ledger_entries');
    book.db.prepare("UPDATE milk_entries SET note='运行环境槽位结算' WHERE id=?").run(legacy[0].entry);
    settle(3, 0);
    const cashQuote = runtime.quote(id, 3, 1);
    runtime.purchase(id, { operation: randomUUID(), slots: 3, months: 1, expected: cashQuote.total },
      { reference: 'cash-fixture', yuan: 28, milkPerYuan: 100 });
    const refund = settle(2, 0);
    assert.deepEqual(legacy.map(({ entry }) => runtime.ledgerSettlement(id, entry)?.periods.map(row => [row.starts, row.amount])),
      [[['2026-12-01', 2800], ['2027-01-01', 2800]], [['2027-02-01', 2800]], [['2027-03-01', 2800]]]
        .map(periods => periods.map(([month, amount]) => [Date.parse(month + 'T00:00:00+08:00'), amount])));
    assert.equal(runtime.ledgerSettlement(id, legacy[1].entry)?.source, 'reconciled');
    const linked = runtime.ledgerSettlement(id, refund.entry)!;
    assert.equal(linked.source, 'recorded');
    assert.equal(linked.periods.length, 4);
    assert.ok(linked.periods.every(({ amount, before, slots }) => amount === -800 && before === 3 && slots === 2));
    assert.throws(() => runtime.ledgerSettlement(other, refund.entry), /流水不存在/);
    assert.equal(runtime.purchase(id, refund.payload).balance, refund.result.balance);
    assert.equal(book.db.prepare('SELECT count(*) AS total FROM runtime_slot_ledger_entries').get()?.total, 1);
    book.milkBilling.recordAdjustment(id, 'settlement-fixture', -2800, '运行环境槽位租用', 1);
    assert.equal(runtime.ledgerSettlement(id, legacy[1].entry), null);
    assert.deepEqual(runtime.ledgerSettlement(id, refund.entry), linked);
    const rollback = { operation: randomUUID(), slots: 3, months: 1, expected: runtime.quote(id, 3, 1).total };
    assert.throws(() => runtime.purchase(id, rollback, undefined, () => { throw Error('fixture rollback'); }), /fixture rollback/);
    assert.equal(book.db.prepare('SELECT count(*) AS total FROM runtime_slot_ledger_entries').get()?.total, 1);
    assert.equal(book.milkBilling.wallet(id).balance, refund.result.balance);
  } finally { book.close(); }
});

test('rental settlement endpoint requires admin access and keeps another customer’s entry private', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-finance-entry-'));
  const registry = path.join(root, 'registry');
  await mkdir(registry);
  const book = new Accounts(path.join(root, 'accounts.sqlite'));
  const config = { host: '127.0.0.1', port: 0, stateDir: root, workerRegistry: registry, managerSocket: 'unused' };
  let admin: Awaited<ReturnType<typeof gateway>> | undefined, client: typeof admin;
  try {
    const owner = await book.create('finance-owner', 'fixture passphrase 123');
    const other = await book.create('finance-other', 'fixture passphrase 123');
    const enrollment = book.startAdminEnrollment();
    const login = book.confirmTotp(enrollment.account.id, enrollment.token, totpCode(enrollment.secret, Math.floor(Date.now() / 30_000)));
    book.adjustMilk(owner, 3000, 'test funding');
    const operation = randomUUID();
    book.runtimeSlots.purchase(owner, { operation, slots: 2, months: 1, expected: 2000 });
    const entry = book.db.prepare('SELECT entry FROM runtime_slot_ledger_entries WHERE operation=?').get(operation)?.entry;
    const endpoint = (id: number) => `/api/admin/accounts/${id}/finance/runtime-settlement/${entry}`;
    const headers = { cookie: 'admin_session=' + login.token };
    admin = await gateway(config, path.join(root, 'web'), 'admin');
    client = await gateway(config, path.join(root, 'web'), 'client');
    assert.equal((await client.inject({ url: endpoint(owner), headers })).statusCode, 404);
    assert.equal((await admin.inject({ url: endpoint(owner) })).statusCode, 401);
    assert.equal((await admin.inject({ url: endpoint(other), headers })).statusCode, 404);
    const result = await admin.inject({ url: endpoint(owner), headers });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.headers['cache-control'], 'private, no-store');
    assert.equal(result.json().settlement.periods[0].amount, 2000);
  } finally { await client?.close(); await admin?.close(); book.close(); await rm(root, { recursive: true, force: true }); }
});
