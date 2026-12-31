import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import test, { type TestContext } from 'node:test';
import sharp from 'sharp';
import Fastify from 'fastify';
import { CoreHttp } from '../apps/workflow/core-http.js';
import { defaultSettings, defaultTemplate, savedSettings, template } from '../apps/workflow/config.js';
import { WorkflowEngine } from '../apps/workflow/engine.js';
import { type Artifact, type ArtifactReport, WorkflowStore } from '../apps/workflow/store.js';
import { applySteps, eligible } from '../apps/workflow/steps.js';
import { Accounts } from '../apps/server/accounts.js';
import { gateway } from '../apps/server/gateway.js';
import workflow from '../apps/workflow/index.js';
import { extensionViewer } from '../packages/gateway-extension.js';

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
  assert.deepEqual(eligible(step, sources, artifacts, new Set(['a:[null,"a"]', 'b:[null,"b"]']), true).map(item => item.id), ['c']);
  assert.deepEqual(eligible({ ...step, inputs: ['images', 'unavailable'] }, sources, artifacts, seen, false), []);
  assert.deepEqual(eligible({ ...step, inputs: ['images', 'validated'], trigger: 'match', approval: 'reject' }, sources,
    artifacts, seen, false, new Map([['two', new Set(['reject'])]])).map(item => item.id), ['b']);
});

async function workflowFixture(t: TestContext, balance = 170) {
  const state = await mkdtemp(join(tmpdir(), 'codexch-workflow-'));
  const files = new Map<string, { content?: Buffer; version: string }>();
  const sessions = new Map<string, string>();
  const operations = new Map<string, { state: string; session: string; text: string }>();
  const sent: { path: string; text: string; baseOutputDir: string; operationId: string; model: string; effort: string; fast: boolean }[] = [];
  const preferences: unknown[] = [];
  const attempts: string[] = [];
  const reservations = new Map<string, { id: string; kind: string; state: string; requested: number }>();
  const behavior = { baseError: '', cancel: 'ok', unwritable: '', storage: 20_000_000 };
  const faults: unknown[] = [];
  const wallet = { balance, available: balance, frozen: 0 };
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
      if (path === '/models') {
        assert.equal(query.get('environment'), env);
        return json({ models: [
          { model: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', efforts: ['high'] },
          { model: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: ['medium'] },
        ] });
      }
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
      if (path === '/files/download' && method === 'GET') {
        const file = files.get(directory);
        if (!file?.content) return json({ error: 'missing' }, 404);
        assert.equal(query.get('expected'), file.version);
        const offset = Number(query.get('offset'));
        const end = file.content.length - 1;
        return response.writeHead(206, { 'Content-Range': `bytes ${offset}-${end}/${end + 1}` }).end(file.content.subarray(offset));
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      if (path === '/files/local-content' && method === 'PUT') {
        if (directory === behavior.unwritable) return json({ error: '夹具模拟写入失败' }, 507);
        assert.ok(!files.has(directory));
        put(directory, body);
        return json({ ok: true });
      }
      const args = body.length ? JSON.parse(body.toString()) : {};
      if (path === '/account/resource-quote') return json({ wallet,
        billing: { messages: 50, transfer: 30, zip: 4, slots: args.reserve * 2 + args.immediate * 80, messageHold: 15 },
        slotPrices: { reserve: 2, immediate: 80 }, storage: { remaining: behavior.storage } });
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
        preferences.push(args.preferences);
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
        attempts.push('own');
        if (behavior.baseError) return json({ code: behavior.baseError, error: '暂时无法派发' }, 429);
        assert.ok(files.has(args.baseOutputDir));
        assert.ok(!operations.has(args.operationId), '重复发送消息');
        operations.set(args.operationId, { text: args.text, session, state: 'running' });
        sent.push({ path, ...args });
        return json({ accepted: true });
      }
      if (path.endsWith('/paid-slot') && method === 'GET') return json({ slot: reservations.get(session) });
      if (path.endsWith('/paid-slot') && method === 'DELETE') {
        attempts.push('cancel');
        const slot = reservations.get(session)!;
        assert.equal(args.id, slot.id);
        if (behavior.cancel === 'assigned') slot.state = 'starting';
        if (slot.state !== 'waiting') return json({ error: '任务已经分配' }, 409);
        slot.state = 'cancelled';
        if (behavior.cancel === 'lost') return response.destroy();
        return json({ ok: true });
      }
      if (path.endsWith('/paid-slot') && method === 'POST') {
        attempts.push(args.kind);
        const prior = reservations.get(session);
        assert.ok(!prior || prior.state === 'cancelled', '在原预约未取消时重复申请槽位');
        assert.equal(args.message.operationId, args.id);
        assert.deepEqual({ model: args.message.model, effort: args.message.effort, fast: args.message.fast }, preferences.at(-1));
        const slot = { id: args.id, kind: args.kind, state: 'waiting', requested: Date.now() };
        reservations.set(session, slot);
        return json({ slot });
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
  return {
    get store() { return store; }, get engine() { return engine; }, api: 'http://127.0.0.1:' + address.port + '/api', state,
    async reload() {
      await engine.close();
      store.db.close();
      ({ store, engine } = restart());
    }, files, put, sent, preferences, wallet, operations, sessions, reservations, attempts, behavior,
  };
}

test('工作流在重启中保持审批和回合身份，转换后才发布，客户余额与数据隔离', async t => {
  const fixture = await workflowFixture(t);
  const { files, put, sent, preferences, wallet, operations, sessions } = fixture;
  let { store, engine } = fixture;
  const planForImages = { ...plan, slotPriority: { reserve: false, immediate: false }, background: '#ff0000',
    generation: { model: 'gpt-6-luna', effort: 'medium', fast: true } };
  store.configure({ ...defaultSettings, concurrency: 1, credit: 500, finishReserve: 60 });
  const [first, second] = await Promise.all([engine.create(1, randomUUID(), env, planForImages), engine.create(1, randomUUID(), env, planForImages)]);
  assert.notEqual(first.directory, second.directory);
  assert.match(first.directory, /^生图-\d{8}-\d{6}$/);
  assert.notEqual(store.tasks(first.id)[0].number, store.tasks(second.id)[0].number);
  assert.equal(store.batch(2, first.id), undefined);
  await assert.rejects(() => engine.create(1, randomUUID(), env, plan), /奶粉余额/);
  await engine.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(preferences, [planForImages.generation]);
  assert.deepEqual({ model: sent[0].model, effort: sent[0].effort, fast: sent[0].fast }, planForImages.generation);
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
  const pixels = await sharp(converted).raw().toBuffer();
  assert.ok(pixels[0] > 240 && pixels[1] < 10 && pixels[2] < 10, '透明区域必须以实例指定的红色填充');
  assert.equal(store.deliveries(1, 0).some(item => item.path.endsWith('/图片.png.jpg')), true);
  assert.equal(store.deliveries(1, 0).find(item => item.path === bad)?.original, true);
  assert.equal(store.deliveries(1, 0).length, 3);
  assert.deepEqual(store.deliveries(2, 0), []);
  await fixture.reload();
  ({ store, engine } = fixture);
  store.configure({ ...defaultSettings, concurrency: 1, finishReserve: 60 });
  await engine.tick();
  assert.equal(store.tasks(first.id)[0].phase, 'approve');
  assert.equal(sessions.size, 2);
  for (const row of operations.values()) row.state = 'completed';
  await engine.tick();
  task = store.tasks(first.id)[0];
  await engine.taskAction(1, first.id, task.id, 'approve');
  await engine.tick();
  assert.equal(sent.filter(row => row.text === '正式生成').length, 1);
  assert.equal(sent.find(row => row.text === '正式生成')?.model, planForImages.generation.model);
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

test('批量扫描以实际图像编码转换，逐张下载成品和原图，重处理不重复交付', async t => {
  let close = async () => {};
  t.after(() => close());
  const { store, engine, files, behavior, put, sent, operations, state, api } = await workflowFixture(t, 1000);
  const app = Fastify();
  const extension = await workflow.open({ storage: state, api, credential: 'fixture-credential', audience: 'client' });
  app.addHook('preHandler', async request => { request[extensionViewer] = { id: Number(request.headers['x-fixture-customer'] ?? 1), admin: false }; });
  const scheduler = t.mock.method(WorkflowEngine.prototype, 'start', () => {});
  extension.routes(app);
  scheduler.mock.restore();
  close = async () => { await app.close(); await extension.close(); };
  behavior.storage = 200_000_000;
  const batch = await engine.create(1, randomUUID(), env, { ...plan, images: 122 });
  await engine.tick();
  const [task] = store.tasks(batch.id);
  const png = await sharp({ create: { width: 9, height: 6, channels: 4, background: '#00357822' } }).png().toBuffer();
  const jpeg = await sharp(png).flatten().jpeg().toBuffer();
  for (let i = 0; i < 120; i++) put(`${task.directory}/图片-${i}.jpg`, i % 2 ? jpeg : png);
  const damaged = `${task.directory}/损坏.png`, denied = `${task.directory}/无法转码.png`;
  const raw = Buffer.from('fixture with truncated image data');
  put(damaged, raw);
  put(denied, png);
  behavior.unwritable = `${task.directory}/无法转码.jpg`;
  operations.get(sent[0].operationId)!.state = 'completed';
  await engine.tick();
  for (const item of store.artifacts(batch.id)) store.saveArtifact({ ...item, observed: Date.now() - 2500 });
  for (let i = 0; i < 11; i++) await engine.tick();
  const deliveries = (await app.inject('/deliveries')).json().items as ReturnType<WorkflowStore['deliveries']>;
  assert.equal(store.artifacts(batch.id).length, 122, '转换产生的文件不能再次当成原图');
  assert.equal(deliveries.length, 122);
  assert.equal(new Set(deliveries.map(item => item.path)).size, 122);
  assert.deepEqual(new Set(deliveries.filter(item => item.original).map(item => item.path)), new Set([damaged, denied]));
  assert.equal(deliveries.filter(item => item.path.endsWith('.jpg.jpg')).length, 60);
  assert.ok(files.has(damaged) && files.has(denied));
  assert.ok(!files.has(`${task.directory}/图片-0.jpg`));
  for (const item of deliveries) {
    const download = `/deliveries/${item.id}/file?digest=${item.digest}`;
    const response = await app.inject(download);
    assert.equal(response.statusCode, 206);
    assert.equal(response.rawPayload.length, item.bytes);
    assert.equal(createHash('sha256').update(response.rawPayload).digest('hex'), item.digest);
    if (item.original) assert.deepEqual(response.rawPayload, item.path === damaged ? raw : png);
    else assert.equal((await sharp(response.rawPayload).metadata()).format, 'jpeg');
  }
  const fallback = deliveries.find(item => item.path === denied)!;
  const resumed = await app.inject(`/deliveries/${fallback.id}/file?offset=5&digest=${fallback.digest}`);
  assert.deepEqual(resumed.rawPayload, png.subarray(5));
  assert.equal((await app.inject({ url: `/deliveries/${fallback.id}/file?digest=${fallback.digest}`, headers: { 'x-fixture-customer': '2' } })).statusCode, 404);
  assert.equal((await app.inject({ url: `/deliveries/${fallback.id}/receipt`, method: 'PUT', payload: { receiver: randomUUID(), digest: fallback.digest } })).statusCode, 200);
  assert.equal(store.received(fallback.id, fallback.digest), true);
  const firstCursor = deliveries.at(-1)!.cursor;
  behavior.unwritable = '';
  const requestId = randomUUID();
  const retry = () => engine.reprocessAll(1, batch.id, requestId);
  assert.deepEqual(await retry(), { queued: 2 });
  assert.deepEqual(await retry(), { queued: 2 });
  await engine.tick();
  const newer = store.deliveries(1, firstCursor);
  assert.deepEqual(newer.map(item => item.path), [`${task.directory}/无法转码.jpg`]);
  assert.ok(!newer[0].original && !files.has(denied));
  assert.deepEqual(files.get(damaged)?.content, raw);
});

test('实例详情按账号、产物和当前交付版本反映历史或新提交的真实回执', async t => {
  let close = async () => {};
  t.after(() => close());
  const { store, engine, state, api } = await workflowFixture(t, 1000);
  const app = Fastify();
  const extension = await workflow.open({ storage: state, api, credential: 'fixture-credential', audience: 'client' });
  app.addHook('preHandler', async request => { request[extensionViewer] = { id: Number(request.headers['x-fixture-customer'] ?? 1), admin: false }; });
  const scheduler = t.mock.method(WorkflowEngine.prototype, 'start', () => {});
  extension.routes(app);
  scheduler.mock.restore();
  close = async () => { await app.close(); await extension.close(); };
  const first = await engine.create(1, randomUUID(), env, { ...plan, sessionCount: 2 });
  const other = await engine.create(1, randomUUID(), env, plan);
  const digest = 'a'.repeat(64), receiver = randomUUID();
  const stage = (task: ReturnType<WorkflowStore['tasks']>[number]) => {
    const id = randomUUID(), output = `${task.directory}/图片.jpg`;
    const item: Artifact = { id, batch: task.batch, task: task.id, source: output, output, outputVersion: 'v1',
      version: 'v1', digest, bytes: 25, size: 25, observed: Date.now(), state: 'available' };
    const delivery = { id, batch: task.batch, environment: env, session: randomUUID(), path: output, directory: task.directory,
      version: 'v1', digest, bytes: 25, state: 'available' as const };
    store.saveArtifact(item);
    store.saveDelivery(delivery, 1);
    return { item, delivery };
  };
  const [prior, pending] = store.tasks(first.id).map(stage), isolated = stage(store.tasks(other.id)[0]);
  // A receipt already persisted by the previous release, before the status was exposed in Web.
  store.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?)').run(prior.item.id, receiver, digest, Date.now());
  const detail = (id: string, account = 1) => app.inject({ url: `/instances/${id}`, headers: { 'x-fixture-customer': String(account) } });
  const receipt = (id: string, data: { receiver: string; digest: string; version: string } = { receiver, digest, version: 'v1' }, account = 1) => app.inject({ url: `/deliveries/${id}/receipt`,
    method: 'PUT', payload: data, headers: { 'x-fixture-customer': String(account) } });
  const reports = async (id: string) => (await detail(id)).json().artifacts as ArtifactReport[];
  const states = async () => (await reports(first.id)).map(row => row.received);
  assert.deepEqual(await states(), [true, false]);
  assert.equal((await reports(other.id))[0].received, false);
  assert.equal((await detail(first.id, 2)).statusCode, 404);
  assert.equal((await receipt(pending.item.id, undefined, 2)).statusCode, 409);
  assert.equal((await receipt(pending.item.id, { receiver: 'invalid', digest, version: 'v1' })).statusCode, 409);
  assert.equal((await receipt(pending.item.id, { receiver, digest: 'b'.repeat(64), version: 'v1' })).statusCode, 409);
  assert.deepEqual(await states(), [true, false]);
  assert.equal((await receipt(pending.item.id)).statusCode, 200);
  assert.equal((await receipt(pending.item.id, { receiver: randomUUID(), digest, version: 'v1' })).statusCode, 200);
  assert.deepEqual(await states(), [true, true]);
  assert.equal((await reports(other.id))[0].received, false);
  assert.equal(store.artifact(pending.item.id)?.state, 'available');
  assert.equal((await app.inject('/deliveries')).json().items.length, 3, '另一个客户端仍可下载这些文件');

  const replacement = { ...pending.delivery, path: `${pending.delivery.directory}/更新的图片.jpg`, version: 'v2' };
  store.saveArtifact({ ...pending.item, output: replacement.path, outputVersion: replacement.version });
  store.saveDelivery(replacement, 1);
  assert.deepEqual(await states(), [true, false], '同摘要的重发文件仍需重新确认接收');
  assert.equal((await receipt(pending.item.id)).statusCode, 409);
  assert.equal((await receipt(pending.item.id, { receiver, digest, version: 'v2' })).statusCode, 200);
  assert.deepEqual(await states(), [true, true]);
  store.saveDelivery({ ...replacement, state: 'missing' }, 1);
  assert.equal((await receipt(pending.item.id, { receiver, digest, version: 'v2' })).statusCode, 409);
  assert.deepEqual(await states(), [true, false]);
  assert.equal((await reports(other.id))[0].id, isolated.item.id);
});

test('槽位按基础、公共备用、一次性顺序分配，超时转购能从断点恢复', async t => {
  const both = { reserve: true, immediate: true };
  await t.test('基础有空位时直接运行，只有真正的槽位占满才触发备用策略', async t => {
    const fixture = await workflowFixture(t, 1000);
    const { engine, store, attempts, behavior } = fixture;
    const proposed = { ...plan, slotPriority: both };
    const quote = await engine.quote(1, env, proposed);
    assert.equal(quote.billing.slots, 160, '每回合按较高的一种备用槽位费用估算');
    await engine.create(1, randomUUID(), env, proposed);
    await engine.tick();
    assert.deepEqual(attempts, ['own']);
    behavior.baseError = 'UNRELATED_LIMIT';
    const limited = await engine.create(1, randomUUID(), env, proposed);
    await engine.tick();
    assert.equal(store.tasks(limited.id)[0].phase, 'failed');
    assert.deepEqual(attempts, ['own', 'own']);
  });
  await t.test('两项均选，满 30 秒才取消，重启补齐一次购买', async t => {
    const fixture = await workflowFixture(t, 1000);
    const { engine, attempts, behavior, reservations } = fixture;
    behavior.baseError = 'TASK_SLOTS_FULL';
    const batch = await engine.create(1, randomUUID(), env, { ...plan, slotPriority: both });
    await engine.tick();
    const task = fixture.store.tasks(batch.id)[0];
    assert.equal(task.phase, 'slot');
    const reservation = reservations.get(task.session!)!;
    reservation.requested = Date.now() - 29_000;
    await engine.tick();
    assert.deepEqual(attempts, ['own', 'reserve']);
    reservation.requested -= 2000;
    behavior.cancel = 'lost';
    await engine.tick();
    const changed = fixture.store.tasks(batch.id)[0].slotChange;
    assert.equal(changed?.choice, 'immediate');
    assert.equal(reservation.state, 'cancelled');
    await fixture.reload();
    await fixture.engine.tick();
    await fixture.engine.tick();
    assert.deepEqual(attempts, ['own', 'reserve', 'cancel', 'immediate']);
    assert.equal(reservations.get(task.session!)?.id, changed?.operation);
  });
  await t.test('已分配的预约继续运行，无重复购买', async t => {
    const fixture = await workflowFixture(t, 1000);
    const { engine, store, attempts, behavior, reservations } = fixture;
    behavior.baseError = 'TASK_SLOTS_FULL';
    const batch = await engine.create(1, randomUUID(), env, { ...plan, slotPriority: both });
    await engine.tick();
    const task = store.tasks(batch.id)[0];
    const reservation = reservations.get(task.session!)!;
    reservation.requested -= 31_000;
    behavior.cancel = 'assigned';
    await engine.tick();
    await engine.tick();
    assert.deepEqual(attempts, ['own', 'reserve', 'cancel']);
    assert.equal(store.tasks(batch.id)[0].operation, reservation.id);
  });
  await t.test('单选预约可持续等待，操作员手动购买时才转购', async t => {
    const { engine, store, attempts, behavior, reservations } = await workflowFixture(t, 1000);
    behavior.baseError = 'TASK_SLOTS_FULL';
    const batch = await engine.create(1, randomUUID(), env, plan);
    await engine.tick();
    const task = store.tasks(batch.id)[0];
    reservations.get(task.session!)!.requested -= 120_000;
    await engine.tick();
    assert.deepEqual(attempts, ['own', 'reserve']);
    await engine.taskAction(1, batch.id, task.id, 'slot', 'immediate');
    assert.deepEqual(attempts, ['own', 'reserve', 'cancel', 'immediate']);
  });
  await t.test('未勾选预约时，基础槽位满后直接购买，或只等待基础槽位', async t => {
    const { engine, store, attempts, behavior } = await workflowFixture(t, 1000);
    behavior.baseError = 'TASK_SLOTS_FULL';
    const paid = await engine.create(1, randomUUID(), env, { ...plan, slotPriority: { reserve: false, immediate: true } });
    const own = await engine.create(1, randomUUID(), env, { ...plan, slotPriority: { reserve: false, immediate: false } });
    await engine.tick();
    assert.deepEqual(attempts, ['own', 'immediate', 'own']);
    assert.equal(store.tasks(paid.id)[0].paid, 'immediate');
    assert.equal(store.tasks(own.id)[0].phase, 'ready');
  });
});

test('命名模板按客户隔离，使用最新授权创建独立实例，旧工作流配置可读取', async t => {
  const app = Fastify();
  let closeModule: (() => Promise<void>) | undefined;
  t.after(async () => { await app.close(); await closeModule?.(); });
  const { state, api, store } = await workflowFixture(t, 1000);
  const { generation, slotPriority, ...oldDefaults } = defaultTemplate;
  const previous = savedSettings({ ...defaultSettings, finishReserve: null,
    overrides: ['slot', 'messages'], defaults: { ...oldDefaults, slot: 'reserve' } });
  assert.deepEqual(previous.defaults.slotPriority, { reserve: true, immediate: false });
  assert.deepEqual(previous.defaults.generation, generation);
  assert.deepEqual(previous.overrides, ['slotPriority', 'messages']);
  assert.equal(previous.finishReserve, 200);

  const module = await workflow.open({ storage: state, api, credential: 'fixture-credential', audience: 'client' });
  closeModule = module.close;
  app.addHook('preHandler', async request => {
    const id = Number(request.headers['x-fixture-customer']);
    if (id) request[extensionViewer] = { id, admin: false };
  });
  module.routes(app);
  const request = (id: number, method: 'POST' | 'GET' | 'PUT', url: string, payload?: Record<string, unknown>) =>
    app.inject({ method, url, payload, headers: { 'x-fixture-customer': String(id) } });
  const proposed = { ...plan, quality: 77, generation: { model: 'gpt-6-luna', effort: 'medium', fast: true } };
  const url = '/templates/item?' + new URLSearchParams({ name: '样片 / 模板' });
  assert.equal((await request(0, 'GET', '/templates')).statusCode, 401);
  assert.equal((await request(1, 'POST', '/templates', { name: '  ', config: proposed })).statusCode, 400);
  assert.equal((await request(1, 'POST', '/templates', { name: ' 样片 / 模板 ', config: proposed })).statusCode, 200);
  assert.equal((await request(1, 'POST', '/templates', { name: '样片 / 模板', config: plan })).statusCode, 409);
  assert.equal((await request(2, 'GET', url)).statusCode, 404);
  assert.deepEqual((await request(2, 'GET', '/templates')).json().templates, []);
  assert.deepEqual((await request(1, 'GET', url)).json().config, proposed);
  store.configure({ ...defaultSettings, overrides: defaultSettings.overrides.filter(key => key !== 'quality') });
  const updated = await request(1, 'GET', url);
  assert.equal(updated.json().config.quality, 90);
  const create = (config: typeof proposed) => request(1, 'POST', '/instances', { id: randomUUID(), environment: env, config });
  const invalid = await create({ ...proposed, generation: { ...proposed.generation, effort: 'high' } });
  assert.equal(invalid.statusCode, 409);
  assert.match(invalid.json().error, /不支持此推理强度/);
  const a = await create(updated.json().config), b = await create(updated.json().config);
  assert.equal(a.statusCode, 200);
  assert.equal(b.statusCode, 200);
  assert.deepEqual(a.json().config.generation, proposed.generation);
  assert.equal(a.json().config.quality, 90);
  assert.notEqual(a.json().directory, b.json().directory);
  assert.notEqual(store.tasks(a.json().id)[0].id, store.tasks(b.json().id)[0].id);
  const edit = (id: number, name: string, config: typeof proposed) =>
    request(id, 'PUT', '/templates/item', { previous: '样片 / 模板', name, config });
  assert.equal((await edit(2, '越权', proposed)).statusCode, 404);
  assert.equal((await request(1, 'POST', '/templates', { name: '另一份', config: proposed })).statusCode, 200);
  assert.equal((await edit(1, '另一份', proposed)).statusCode, 409);
  assert.equal((await edit(1, '新模板', { ...proposed, quality: 99, sessionCount: 2 })).statusCode, 200);
  assert.equal((await request(1, 'GET', url)).statusCode, 404);
  const renamed = (await request(1, 'GET', '/templates/item?' + new URLSearchParams({ name: '新模板' }))).json().config;
  assert.equal(renamed.sessionCount, 2);
  assert.equal(renamed.quality, 90, '编辑模板不能覆盖后台锁定参数');
  const replay = await request(1, 'GET', '/instances/' + a.json().id);
  assert.deepEqual(replay.json().instance.config, a.json().config);
  const tasks = [a, b].map(response => store.tasks(response.json().id)[0]);
  for (const task of tasks) store.saveTask({ ...task, phase: 'approve', message: 1, approvalAt: Date.now() });
  assert.deepEqual(new Set((await request(1, 'GET', '/instances')).json().approvals.map((item: { task: string }) => item.task)), new Set(tasks.map(task => task.id)));
  assert.deepEqual((await request(2, 'GET', '/instances')).json().approvals, []);
  store.saveTask({ ...tasks[1], phase: 'ready' });
  assert.deepEqual((await request(1, 'GET', '/instances')).json().approvals.map((item: { task: string }) => item.task), [tasks[0].id]);
});

test('交付前必须核对当前文件版本，直接交付步骤也要通过成品检查', async t => {
  const { store, engine } = await workflowFixture(t, 1000);
  const batch = await engine.create(1, randomUUID(), env, { ...plan,
    steps: [{ id: 'send', inputs: ['images'], trigger: 'each', action: 'deliver' }] });
  const task = { ...store.tasks(batch.id)[0], session: randomUUID() };
  const item: Artifact = { id: 'image', task: task.id, batch: batch.id, source: task.directory + '/sample.png',
    version: 'png-1', size: 10, observed: 0, output: task.directory + '/sample.jpg', outputVersion: 'jpg-1',
    digest: 'digest-1', bytes: 50, state: 'processed' };
  const delivery = () => store.delivery(1, item.id);
  await applySteps(batch, [task], [item], false, store, async () => { throw new Error('文件未通过检查'); });
  assert.equal(delivery(), undefined);
  assert.equal(store.artifacts(batch.id)[0].stepError, 'send');
  await applySteps(batch, [task], [item], false, store, async () => {});
  assert.equal(delivery()?.version, 'jpg-1');
  const replaced = { ...item, outputVersion: 'jpg-2' };
  await applySteps(batch, [task], [replaced], false, store, async () => { throw new Error('新版本未通过检查'); });
  assert.equal(delivery()?.version, 'jpg-1');
  await applySteps(batch, [task], [replaced], false, store, async () => {});
  assert.equal(delivery()?.version, 'jpg-2');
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
  assert.equal((await app.inject('/workflow/api/templates')).statusCode, 401);
  assert.equal((await app.inject({
    url: '/api/account/environments', headers: { host: 'localhost', 'x-codex-customer-id': '1', 'x-codex-service-credential': 'forged' },
  })).statusCode, 403);
});
