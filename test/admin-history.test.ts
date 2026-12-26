import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { LightMyRequestResponse } from 'fastify';
import { Accounts } from '../apps/server/accounts.js';
import { ClientActivity } from '../apps/server/client-activity.js';
import { CustomerFinance } from '../apps/server/customer-finance.js';
import { gateway } from '../apps/server/gateway.js';
import { totpCode } from '../apps/server/totp.js';
import { retryAdminRead } from '../apps/web/src/browser-state.js';

test('authenticated history pages preserve stored labels and never parse legacy rental details', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-admin-history-'));
  const registry = path.join(root, 'registry');
  await mkdir(registry);
  const book = new Accounts(path.join(root, 'accounts.sqlite'));
  let app: Awaited<ReturnType<typeof gateway>> | undefined;
  try {
    const account = await book.create('history-fixture', 'fixture passphrase 123');
    const setup = book.startAdminEnrollment();
    const login = book.confirmTotp(setup.account.id, setup.token, totpCode(setup.secret, Math.floor(Date.now() / 30_000)));
    const cookie = 'admin_session=' + login.token;
    const old = book.milkBilling.recordAdjustment(account, 'history-fixture', -1000, '运行环境槽位租用', 5000);
    book.db.prepare('INSERT INTO runtime_slot_transactions VALUES(?,?,?,?,?)').run('old-fixture', account, 1, 1, 'unavailable legacy detail');
    book.db.prepare('INSERT INTO runtime_slot_ledger_entries VALUES(?,?)').run('old-fixture', old);
    const latest = book.milkBilling.recordAdjustment(account, 'history-fixture', -300, '运行环境槽位租用(多退少补)', 4700);
    book.db.prepare('UPDATE milk_entries SET occurred=? WHERE id=?').run(2000, latest);
    book.db.prepare('UPDATE milk_entries SET occurred=? WHERE id=?').run(1000, old);
    book.db.prepare('INSERT INTO milk_billing_ledger(account_id,username,operation_id,purpose,amount,balance,occurred) VALUES(?,?,?,?,?,?,?)')
      .run(account, 'history-fixture', 'transfer-fixture', 'transfer_up', 1, 4699, 1500);
    book.db.exec("CREATE TABLE client_activity(id TEXT PRIMARY KEY,subject TEXT,kind TEXT,occurred INTEGER,environment TEXT)");
    book.db.prepare("INSERT INTO client_activity VALUES(?,?,?,?,?)").run('legacy', String(account), 'download', 1, '');
    new ClientActivity(book.db).record(String(account), 'upload', '', Date.now(), 'new', '2001:db8::5');
    app = await gateway({ host: '127.0.0.1', port: 0, stateDir: root, workerRegistry: registry, managerSocket: 'unused' }, path.join(root, 'web'), 'admin');
    assert.equal((await app.inject('/api/admin/milk')).statusCode, 401);
    for (const [index, expected] of ['运行环境槽位租用(多退少补)', 'transfer_up', '运行环境槽位租用'].entries()) {
      const result: LightMyRequestResponse = await app.inject({ url: `/api/admin/milk?page=${index + 1}&size=1`, headers: { cookie } });
      assert.equal(result.statusCode, 200, result.body);
      assert.equal(result.json().total, 3);
      assert.equal(result.json().records[0].note, expected);
    }
    const audit = await app.inject({ url: '/api/admin/client-activity?page=1&size=150', headers: { cookie } });
    assert.equal(audit.statusCode, 200, audit.body);
    assert.equal(audit.json().records[0].kind, 'upload');
    assert.deepEqual(audit.json().records.map((row: any) => row.ip), ['2001:db8::5', null]);
    assert.equal(book.milkBilling.statement(account).find(row => row.id === 'manual:' + old)?.purpose, '运行环境槽位租用');
    assert.ok(new CustomerFinance(book.db, book.runtimeSlots).view(account, {}).composition.some(row => row.purpose === '运行环境槽位租用'));
    assert.equal(book.db.prepare('SELECT details FROM runtime_slot_transactions WHERE operation=?').get('old-fixture')?.details, 'unavailable legacy detail');
  } finally { await app?.close(); book.close(); await rm(root, { recursive: true, force: true }); }
});

test('admin reads retry transient failures once, respect cancellation and keep auth errors', async () => {
  const { signal } = new AbortController();
  for (const transient of [503, 'fetch-rejected'] as const) {
    let calls = 0;
    const result = await retryAdminRead(async () => {
      if (++calls > 1) return new Response('{}');
      if (transient === 'fetch-rejected') throw new TypeError('fixture fetch failure');
      return new Response('{}', { status: transient });
    }, signal);
    assert.equal(result.status, 200);
    assert.equal(calls, 2);
  }
  let calls = 0;
  const unauthenticated = await retryAdminRead(async () => {
    calls++;
    return new Response('{}', { status: 401 });
  }, signal);
  assert.equal(unauthenticated.status, 401);
  assert.equal(calls, 1);
  const cancel = new AbortController();
  await assert.rejects(retryAdminRead(async () => {
    calls++;
    cancel.abort();
    return new Response('{}', { status: 503 });
  }, cancel.signal), { name: 'AbortError' });
  assert.equal(calls, 2);
});
