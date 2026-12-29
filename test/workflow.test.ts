import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { CoreHttp } from '../apps/workflow/core-http.js';
import { defaultSettings, defaultTemplate, template } from '../apps/workflow/config.js';
import { WorkflowEngine } from '../apps/workflow/engine.js';
import { type Artifact, WorkflowStore } from '../apps/workflow/store.js';
import { eligible } from '../apps/workflow/steps.js';
import { Accounts } from '../apps/server/accounts.js';
import { gateway } from '../apps/server/gateway.js';
import workflow from '../apps/workflow/index.js';

const env = 'a'.repeat(32);
const plan = { ...defaultTemplate,
  messages: [{ text: '试生成', gate: { mode: 'manual' as const, timeoutMinutes: 0, rejected: 'stop' as const, expired: 'stop' as const } }, { text: '正式生成' }] };

test('试生成须批准，通用产物步骤支持增量、余量、汇流及条件分流', () => {
  const rejected = structuredClone(plan);
  assert.throws(() => template({ ...rejected, messages: [{ ...rejected.messages[0],
    gate: { ...rejected.messages[0].gate!, rejected: 'continue' } }, rejected.messages[1]] }), /未获批准/);
  const item = (id: string, task: string): Artifact => ({ id, task, batch: 'batch', source: id + '.png', version: '1', size: 10,
    digest: id, observed: 0, state: 'processed' });
  const artifacts = [item('a', 'one'), item('b', 'two'), item('c', 'one')];
  const sources = new Map([['images', new Set(['a', 'b', 'c'])], ['validated', new Set(['a'])]]);
  const seen = new Set<string>();
  const step = { id: 'send', inputs: ['images'], trigger: 'count' as const, every: 2, action: 'deliver' as const };
  assert.deepEqual(eligible(step, sources, artifacts, seen, false).map(item => item.id), ['a', 'b']);
  assert.deepEqual(eligible(step, sources, artifacts, new Set(['a:a', 'b:b']), true).map(item => item.id), ['c']);
  assert.deepEqual(eligible({ ...step, inputs: ['images', 'unavailable'] }, sources, artifacts, seen, false), []);
  assert.deepEqual(eligible({ ...step, inputs: ['images', 'validated'], trigger: 'match', approval: 'reject' }, sources,
    artifacts, seen, false, new Map([['two', new Set(['reject'])]])).map(item => item.id), ['b']);
});

test('工作流在重启中保持审批和回合身份，转换后才发布，客户余额与数据隔离', async t => {
  const state = await mkdtemp(join(tmpdir(), 'codexch-workflow-'));
  const files = new Map<string, { content?: Buffer; version: string }>();
  const sessions = new Map<string, string>();
  const operations = new Map<string, { state: string; session: string; text: string }>();
  const sent: { path: string; text: string; baseOutputDir: string; operationId: string }[] = [];
  const faults: unknown[] = [];
  const wallet = { balance: 170, available: 170, frozen: 0 };
  let versions = 0;
  const put = (path: string, content?: Buffer) => files.set(path, { content, version: String(++versions) });
  const network = createServer(async (request, response) => {
    try {
      assert.equal(request.headers['x-codex-service-credential'], 'fixture-credential');
      const url = new URL(request.url!, 'http://localhost');
      const path = url.pathname.slice(4), method = request.method;
      const query = url.searchParams, directory = query.get('path') ?? '';
      const json = (value: unknown, status = 200) => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(value));
      };
      if (path === '/account/resource-quote') return json({ wallet, billing: { messages: 50, transfer: 30, zip: 4, slots: 0, messageHold: 15 },
        storage: { remaining: 20_000_000 } });
      if (path === '/account/balance') return json(wallet);
      if (path === '/account/temporary-credit') return json({ ok: true });
      if (path === '/files' && method === 'GET') {
        if (directory && !files.has(directory)) return json({ error: 'missing' }, 404);
        const parent = directory || '.';
        const list = [...files].filter(([key]) => posix.dirname(key) === parent)
          .map(([path, file]) => ({ path, name: posix.basename(path), directory: !file.content, size: file.content?.length ?? 0, version: file.version }));
        return json({ files: list });
      }
      if (path === '/files/changes') return json({ error: 'no watcher in fixture' }, 503);
      if (path === '/files/local-content' && method === 'GET') {
        const file = files.get(directory);
        if (!file?.content) return json({ error: 'missing' }, 404);
        assert.equal(query.get('expected'), file.version);
        return response.writeHead(200).end(file.content);
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      if (path === '/files/local-content' && method === 'PUT') {
        assert.ok(!files.has(directory));
        put(directory, body);
        return json({ ok: true });
      }
      const args = body.length ? JSON.parse(body.toString()) : {};
      if (path === '/files/folder') {
        if (files.has(args.path)) return json({ code: 'EEXIST' }, 409);
        put(args.path);
        return json({ ok: true });
      }
      if (path === '/files/item') {
        assert.equal(args.expected, files.get(args.path)?.version);
        files.delete(args.path);
        return json({ ok: true });
      }
      if (path === '/sessions' && method === 'POST') {
        const id = sessions.get(args.requestId) ?? randomUUID();
        sessions.set(args.requestId, id);
        return json({ id });
      }
      const session = path.split('/')[2];
      if (path.endsWith('/title')) return json({ ok: true });
      if (path.endsWith('/workspace')) return json({ cwd: '/tmp/' + session });
      if (path.endsWith('/live')) return json({ busy: false });
      if (path.includes('/operations/')) return json({ state: operations.get(path.split('/').at(-1)!)?.state ?? 'missing' });
      if (path.endsWith('/messages')) {
        assert.ok(files.has(args.baseOutputDir));
        assert.ok(!operations.has(args.operationId), '重复发送消息');
        operations.set(args.operationId, { text: args.text, session, state: 'running' });
        sent.push({ path, ...args });
        return json({ accepted: true });
      }
      throw Error('未知夹具接口 ' + path);
    } catch (error) {
      faults.push(error);
      response.writeHead(500).end();
    }
  });
  await new Promise<void>(resolve => network.listen(0, '127.0.0.1', resolve));
  const address = network.address() as { port: number };
  const database = join(state, 'workflow.sqlite');
  const restart = () => {
    const store = new WorkflowStore(database), controller = new AbortController();
    return { store, engine: new WorkflowEngine(new CoreHttp('http://127.0.0.1:' + address.port + '/api', 'fixture-credential', controller.signal), store, controller) };
  };
  let { store, engine } = restart();
  t.after(async () => {
    await engine.close();
    store.db.close();
    network.closeAllConnections();
    await new Promise<void>(resolve => network.close(() => resolve()));
    await rm(state, { recursive: true, force: true });
    assert.deepEqual(faults, []);
  });
  store.configure({ ...defaultSettings, concurrency: 1, credit: 500, finishReserve: 60 });
  const [first, second] = await Promise.all([engine.create(1, randomUUID(), env, plan), engine.create(1, randomUUID(), env, plan)]);
  assert.notEqual(first.directory, second.directory);
  assert.match(first.directory, /^生图-\d{8}-\d{6}$/);
  assert.notEqual(store.tasks(first.id)[0].number, store.tasks(second.id)[0].number);
  assert.equal(store.batch(2, first.id), undefined);
  await assert.rejects(() => engine.create(1, randomUUID(), env, plan), /奶粉余额/);
  await engine.tick();
  assert.equal(sent.length, 1);
  let [task] = store.tasks(first.id);
  assert.equal(task.phase, 'running');
  assert.ok(task.workspace?.startsWith('/tmp/'));
  put(task.directory + '/深层');
  const png = await sharp({ create: { width: 17, height: 11, channels: 4, background: '#0000' } }).png().toBuffer();
  const good = task.directory + '/深层/图片.png', bad = task.directory + '/无效.png', collision = task.directory + '/深层/图片.jpg';
  put(good, png);
  put(bad, Buffer.from('incomplete'));
  const originalJpg = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#00f' } }).jpeg().toBuffer();
  put(collision, originalJpg);
  operations.get(sent[0].operationId)!.state = 'completed';
  await engine.tick();
  assert.equal(store.tasks(first.id)[0].phase, 'approve');
  for (const piece of store.artifacts(first.id)) store.saveArtifact({ ...piece, observed: Date.now() - 2500 });
  await engine.tick();
  assert.deepEqual(files.get(collision)?.content, originalJpg);
  assert.ok(!files.has(good) && files.has(bad));
  const converted = files.get(task.directory + '/深层/图片.png.jpg')?.content;
  assert.ok(converted);
  assert.equal((await sharp(converted).metadata()).width, 17);
  assert.equal(store.deliveries(1, 0).some(item => item.path.endsWith('/图片.png.jpg')), true);
  assert.deepEqual(store.deliveries(2, 0), []);
  await engine.close();
  store.db.close();
  ({ store, engine } = restart());
  await engine.tick();
  assert.equal(store.tasks(first.id)[0].phase, 'approve');
  assert.equal(sessions.size, 2);
  for (const row of operations.values()) row.state = 'completed';
  await engine.tick();
  task = store.tasks(first.id)[0];
  await engine.taskAction(1, first.id, task.id, 'approve');
  await engine.tick();
  assert.equal(sent.filter(row => row.text === '正式生成').length, 1);
  wallet.available = wallet.balance = -450;
  await engine.tick();
  assert.equal(store.batch(1, first.id)?.phase, 'closing');
  assert.equal(store.batch(1, second.id)?.phase, 'closing');
  assert.equal(sent.filter(row => row.text.startsWith('当前工作流')).length, 0);
  for (const row of operations.values()) row.state = 'completed';
  await engine.tick();
  assert.equal(sent.filter(row => row.text.startsWith('当前工作流')).length, 1);
  const sizeBefore = sent.length;
  await engine.tick();
  assert.equal(sent.length, sizeBefore);
});

test('通用临时信用额度按账号隔离，授权和入账采用同一信用边界', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codexch-credit-'));
  const accounts = new Accounts(join(root, 'accounts.sqlite'));
  t.after(async () => { accounts.close(); await rm(root, { recursive: true, force: true }); });
  const a = await accounts.create('credit1', 'Fixture-password-111');
  const b = await accounts.create('credit2', 'Fixture-password-222');
  const billing = accounts.milkBilling;
  const key = randomUUID(), id = randomUUID();
  assert.throws(() => billing.hold(a, id, 'zip_pack', 30), /不足/);
  billing.setTemporaryCredit(a, key, 50);
  assert.throws(() => billing.setTemporaryCredit(a, randomUUID(), 4000), /其他临时信用/);
  assert.throws(() => billing.hold(b, randomUUID(), 'zip_pack', 1), /不足/);
  billing.hold(a, id, 'zip_pack', 30);
  billing.settle(a, id, 30);
  assert.equal(billing.wallet(a).balance, -30);
  billing.setTemporaryCredit(a, key, null);
  assert.equal(billing.spendable(a), -30);
});

test('可选模块加载故障保留核心服务，伪造委托标头无法进入受限接口', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codexch-module-'));
  const config = { stateDir: root, host: '127.0.0.1', port: 0, workerRegistry: root, managerSocket: 'unused' };
  const unavailable = await gateway(config, undefined, 'client', undefined, undefined, async () => { throw Error('fixture'); });
  const app = await gateway(config, undefined, 'client', undefined, undefined, async () => workflow);
  t.after(async () => {
    await app.close();
    await unavailable.close();
    await rm(root, { recursive: true, force: true });
  });
  assert.equal((await unavailable.inject('/api/bootstrap')).statusCode, 200);
  assert.equal((await app.inject('/workflow/api/configuration')).statusCode, 401);
  assert.equal((await app.inject({
    url: '/api/account/environments', headers: { host: 'localhost', 'x-codex-customer-id': '1', 'x-codex-service-credential': 'forged' },
  })).statusCode, 403);
});
