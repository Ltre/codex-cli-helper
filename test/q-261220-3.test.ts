import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { LightMyRequestResponse } from 'fastify';
import { Accounts } from '../apps/server/accounts.js';
import { gateway } from '../apps/server/gateway.js';
import { GeneralTickets } from '../apps/server/general-tickets.js';
import { totpCode } from '../apps/server/totp.js';

test('environment applications require customer auth, stay separate from recharge, and are resolved only by admin', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'general-tickets-'));
  const registry = path.join(dir, 'registry');
  await mkdir(registry);
  const store = new Accounts(path.join(dir, 'accounts.sqlite'));
  const config = { host: '127.0.0.1', port: 0, stateDir: dir, workerRegistry: registry, managerSocket: 'unused' };
  let client: Awaited<ReturnType<typeof gateway>> | undefined;
  let admin: typeof client;
  try {
    const password = 'fixture passphrase 123';
    const account = await store.create('ticket-owner', password);
    await store.create('ticket-other', password);
    const owner = await store.login('ticket-owner', password), other = await store.login('ticket-other', password);
    const setup = store.startAdminEnrollment();
    const manager = store.confirmTotp(setup.account.id, setup.token, totpCode(setup.secret, Math.floor(Date.now() / 30_000)));
    client = await gateway(config, path.join(dir, 'web'), 'client');
    admin = await gateway(config, path.join(dir, 'web'), 'admin');
    const headers = { cookie: 'session=' + owner.token, 'x-csrf-token': owner.csrf };
    const adminHeaders = { cookie: 'admin_session=' + manager.token, 'x-csrf-token': manager.csrf };
    const application = '/api/account/runtime-slots/application';
    const list = '/api/admin/general-tickets';
    const id = randomUUID(), reason = '隔离项目需要独立环境\n第二行用途';
    const order = { id, reason, account: 999, kind: 'recharge' };
    assert.equal((await client.inject({ method: 'POST', url: application, payload: order })).statusCode, 401);
    assert.equal((await client.inject({ method: 'POST', url: application, headers: { cookie: headers.cookie }, payload: order })).statusCode, 403);
    assert.equal((await client.inject({ method: 'POST', url: application, headers, payload: { ...order, reason: '  ' } })).statusCode, 400);
    assert.equal((await client.inject({ method: 'POST', url: application, headers, payload: { ...order, reason: '长'.repeat(1001) } })).statusCode, 400);
    for (let i = 0; i < 2; i++) {
      const submitted: LightMyRequestResponse = await client.inject({ method: 'POST', url: application, headers, payload: order });
      assert.equal(submitted.statusCode, 200, submitted.body);
      assert.deepEqual(submitted.json(), { id, status: 'pending' });
    }
    const otherHeaders = { cookie: 'session=' + other.token, 'x-csrf-token': other.csrf };
    assert.equal((await client.inject({ method: 'POST', url: application, headers: otherHeaders, payload: order })).statusCode, 409);
    assert.equal((await client.inject({ url: list, headers })).statusCode, 404);
    assert.equal((await admin.inject(list)).statusCode, 401);
    assert.equal((await admin.inject({ url: '/api/admin/recharge-tickets', headers: adminHeaders })).json().length, 0);
    const read = async () => (await admin!.inject({ url: list, headers: adminHeaders })).json();
    const rows = await read();
    assert.equal(rows.total, 1);
    assert.deepEqual([rows.rows[0].kind, rows.rows[0].account, rows.rows[0].username, rows.rows[0].reason],
      ['environment', account, 'ticket-owner', reason]);
    assert.equal(store.environments(account).length, 0);

    const handle = (id: string, status: string, note: string) => admin!.inject({
      method: 'PUT', url: list + '/' + id, headers: adminHeaders, payload: { status, note },
    });
    const processed = await handle(id, 'processed', ' 已人工配置 ');
    assert.equal(processed.statusCode, 200, processed.body);
    assert.equal(processed.json().note, '已人工配置');
    assert.equal((await handle(id, 'processed', '已人工配置')).json().handled, processed.json().handled);
    assert.equal((await handle(id, 'returned', '')).statusCode, 409);
    const second = randomUUID();
    await client.inject({ method: 'POST', url: application, headers, payload: { id: second, reason: '另一个项目' } });
    assert.equal((await handle(second, 'returned', '申请重复')).json().status, 'returned');
    assert.deepEqual(new Set((await read()).rows.map((row: { status: string }) => row.status)), new Set(['processed', 'returned']));

    // The test endpoint stays local and the Telegram client is intercepted before making a request.
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    t.mock.method(globalThis, 'fetch', async (target: RequestInfo | URL, options?: RequestInit) => {
      calls.push({ url: String(target), body: JSON.parse(String(options?.body)) });
      return calls.length === 1 ? Response.json({ ok: false }, { status: 503 }) : Response.json({ ok: true });
    });
    const tickets = new GeneralTickets(store.db);
    await tickets.notify();
    assert.equal(calls.length, 0);
    store.db.prepare('UPDATE recharge_operations SET bot=?,chat=? WHERE id=1').run('12345:fixture-token-placeholder', '-123456');
    store.db.prepare('UPDATE general_tickets SET notified=1 WHERE id=?').run(second);
    await Promise.all([tickets.notify(), tickets.notify()]);
    assert.equal(calls.length, 1);
    assert.equal(tickets.detail(id).notified, 0);
    await tickets.notify();
    assert.equal(calls.length, 1);
    store.db.prepare('UPDATE general_tickets SET notify_after=0 WHERE id=?').run(id);
    await tickets.notify();
    await tickets.notify();
    assert.equal(calls.length, 2);
    assert.equal(tickets.detail(id).notified, 1);
    assert.match(calls[1].url, /^https:\/\/api\.telegram\.org\/bot[^/]+\/sendMessage$/);
    assert.equal(calls[1].body.chat_id, '-123456');
    assert.ok(String(calls[1].body.text).includes('申请创建新的运行环境\n客户 ticket-owner\n申请理由\n' + reason));
    assert.equal(calls[1].body.parse_mode, undefined);
  } finally {
    await client?.close();
    await admin?.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
