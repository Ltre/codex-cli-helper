import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { CodexRpcError, type Codex } from '../apps/server/codex.js';
import { Conversations } from '../apps/server/conversations.js';
import { Rollouts } from '../apps/server/rollouts.js';
import { Rules } from '../apps/server/rules.js';
import { withWorkspaceMove } from '../apps/server/session-workspaces.js';

const owner = 'a'.repeat(32), native = 'fixture-native';
const noticeHeading = '【本次会话工作区迁移说明】';

async function fixture(t: TestContext, distinctThreads = false) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'codex-261229-')));
  const sessionsDir = path.join(home, 'sessions'), stateDir = path.join(home, 'state');
  const workspaceList = path.join(home, 'mydir/codex/workspace-list');
  await Promise.all([mkdir(sessionsDir), mkdir(stateDir), mkdir(workspaceList, { recursive: true })]);
  const config = { uid: process.getuid?.() ?? 1000, homeDir: home, sessionsDir, stateDir, socket: '', uploadDir: home, trashDir: home };
  const rollouts = new Rollouts(sessionsDir), rules = new Rules(home, config.uid);
  const rollout = path.join(sessionsDir, 'rollout.jsonl');
  const record = (type: string, payload: object) => appendFile(rollout, JSON.stringify({ type, payload }) + '\n');
  const opened: Client[] = [], calls: { client: Client; method: string; params: any }[] = [];
  let seq = 0, threadSequence = 0;
  const controls: { rejectStart?: boolean; wrongSteer?: boolean; fastStart?: boolean; hangQuota?: boolean } = {};
  class Client extends EventEmitter {
    closed = false;
    threadId = native;
    ready = Promise.resolve();
    constructor(readonly cwd: string) { super(); opened.push(this); }
    close() { if (!this.closed) { this.closed = true; this.emit('disconnect', new Error('CLI disconnected')); } }
    notify(method: string, params: object) { this.emit('notification', { method, params: { threadId: this.threadId, ...params } }); }
    async request(method: string, params: any) {
      assert.equal(this.closed, false);
      calls.push({ client: this, method, params });
      if (['thread/start', 'thread/resume', 'thread/read'].includes(method)) {
        if (distinctThreads) this.threadId = method === 'thread/start' ? native + '-' + ++threadSequence : params.threadId;
        return { thread: { id: this.threadId, status: { type: 'active' } } };
      }
      if (method === 'model/list') return { data: [] };
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'fixture@example.test' }, workspaceRouting: { chatgptAccountId: 'fixture' } };
      if (method === 'account/rateLimits/read') {
        if (controls.hangQuota) {
          this.emit('quotaWaiting');
          const [error] = await once(this, 'disconnect');
          throw error;
        }
        return { accountId: 'fixture', rateLimits: { primary: { usedPercent: 78, windowDurationMins: 20160 } } };
      }
      if (method === 'turn/start') {
        if (controls.rejectStart) throw new CodexRpcError('rejected by fixture', -32602);
        const turn = { id: 'turn-' + ++seq };
        this.notify('turn/started', { turn });
        if (controls.fastStart) {
          this.notify('turn/completed', { turn: { ...turn, status: 'completed' } });
          await delay(10);
          assert.equal(this.closed, false);
        }
        return { turn };
      }
      if (method === 'turn/steer') return { turnId: controls.wrongSteer ? 'wrong-turn' : params.expectedTurnId };
      return {};
    }
  }
  let conversations = new Conversations(config, rollouts, cwd => new Client(cwd) as unknown as Codex, rules);
  t.after(async () => { conversations.close(); await rollouts.close(); await rules.close(); await rm(home, { recursive: true, force: true }); });
  const restart = async () => {
    conversations.close();
    conversations = new Conversations(config, rollouts, cwd => new Client(cwd) as unknown as Codex, rules);
    await conversations.recoverWorkspaceMoves();
    return conversations;
  };
  const last = (method: string) => calls.findLast(call => call.method === method)!;
  return { conversations, restart, home, stateDir, workspaceList, rules, record, controls, opened, calls, last };
}

test('quota closure steers each active turn once, then waits for fresh admission before draining its queue', async t => {
  const { conversations, calls } = await fixture(t, true);
  conversations.setSlotLimit(3);
  const first = await conversations.create(), second = await conversations.create(), unrelated = await conversations.create();
  const stranger = 'b'.repeat(32);
  await conversations.send(first.id, { text: 'first' }, [], owner);
  await conversations.send(second.id, { text: 'second' }, [], owner);
  await conversations.send(unrelated.id, { text: 'unrelated' }, [], stranger);
  const starts = () => calls.filter(call => call.method === 'turn/start');
  assert.equal(starts().length, 3);
  await conversations.send(first.id, { text: 'queued', mode: 'queue' }, [], owner);
  await Promise.all([conversations.finishQuotaTurns(owner), conversations.finishQuotaTurns(owner)]);
  const steers = calls.filter(call => call.method === 'turn/steer');
  assert.deepEqual(steers.map(call => call.params.expectedTurnId).sort(), ['turn-1', 'turn-2']);
  assert.ok(steers.every(call => call.params.input[0].text.includes('已触及用户设定的每日额度使用上限')));
  assert.ok(conversations.live(first.id, owner).busy && conversations.live(second.id, owner).busy);
  conversations.deferQuotaQueue = () => true;
  starts()[0].client.notify('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await delay(50);
  assert.deepEqual(conversations.quotaWork(owner).waiting, [first.id]);
  assert.equal(starts().length, 3);
  await conversations.controlQueue(first.id, 'retry', owner, undefined, undefined, 'fresh generation');
  assert.equal(starts().length, 4);
});

test('workspace selection previews a recorded default and rechecks the empty target before moving', async t => {
  const { conversations, workspaceList, last } = await fixture(t);
  const { id } = await conversations.create();
  const source = last('thread/start').params.cwd;
  await writeFile(path.join(source, '.hidden'), 'old');
  await mkdir(path.join(workspaceList, 'target'));
  const preview = await conversations.setWorkspace(id, 'target');
  assert.ok('migration' in preview);
  const proposed = preview.migration;
  assert.deepEqual(proposed.entries, [{ name: '.hidden', directory: false }]);
  assert.equal((await conversations.getWorkspace(id)).path, null);
  await writeFile(path.join(workspaceList, 'target', '.hidden'), 'new');
  await assert.rejects(conversations.setWorkspace(id, 'target', proposed.token), /已变化/);
  assert.equal(await readFile(path.join(source, '.hidden'), 'utf8'), 'old');
  assert.equal(await readFile(path.join(workspaceList, 'target', '.hidden'), 'utf8'), 'new');
  assert.deepEqual(await conversations.setWorkspace(id, 'target'), { path: 'target' });
  assert.equal(await readFile(path.join(source, '.hidden'), 'utf8'), 'old');
});

test('Linux workspace move preserves the whole tree and delivers its notice on the first accepted turn', { skip: process.platform !== 'linux' }, async t => {
  const f = await fixture(t);
  let c = f.conversations;
  await f.rules.installDefaultOutputRule('实际工作区 ${WORKSPACE}');
  const { id } = await c.create();
  const source = f.last('thread/start').params.cwd, target = path.join(f.workspaceList, '新项目');
  await mkdir(path.join(source, 'src/a/b'), { recursive: true });
  await mkdir(target);
  await writeFile(path.join(source, 'src/a/b', 'main.txt'), '内容');
  await writeFile(path.join(source, '.hidden'), 'hidden');
  const preview = await c.setWorkspace(id, '新项目');
  assert.ok('migration' in preview);
  const { migration } = preview;
  assert.deepEqual(migration.entries.map(entry => entry.name), ['.hidden', 'src']);
  await assert.rejects(c.setWorkspace(id, '新项目', 'invalid'), /已变化/);
  assert.deepEqual(await c.setWorkspace(id, '新项目', migration.token), { path: '新项目', migrated: true });
  await assert.rejects(readFile(path.join(source, '.hidden')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(target, '.hidden'), 'utf8'), 'hidden');
  assert.equal(await readFile(path.join(target, 'src/a/b/main.txt'), 'utf8'), '内容');
  c = await f.restart();
  f.controls.rejectStart = true;
  await assert.rejects(c.send(id, { text: '首次尝试' }, [], owner));
  assert.match(f.last('turn/start').params.input[0].text, new RegExp(noticeHeading));
  f.controls.rejectStart = false;
  for (const [index, text] of ['迁移后第一条', '迁移后第二条'].entries()) {
    await c.send(id, { text }, [], owner);
    const { client, params } = f.last('turn/start');
    assert.equal(params.cwd, target);
    assert.equal(f.last('thread/resume').params.cwd, target);
    assert.ok(params.input[0].text.includes('`${WORKSPACE}` 使用当前会话实际工作目录 ' + JSON.stringify(target)));
    assert.equal(params.input[0].text.includes(noticeHeading), index === 0);
    client.notify('turn/completed', { turn: { id: 'turn-' + (index + 1), status: 'completed' } });
  }
});

test('Linux resolves a workspace move interrupted between the filesystem rename and the binding update', { skip: process.platform !== 'linux' }, async t => {
  const f = await fixture(t);
  const { id } = await f.conversations.create();
  const source = f.last('thread/start').params.cwd, name = path.basename(source);
  await writeFile(path.join(source, 'preserve'), 'data');
  await mkdir(path.join(f.workspaceList, 'recovered'));
  await withWorkspaceMove(f.home, name, 'recovered', async candidate => {
    assert.ok(candidate);
    const db = new DatabaseSync(path.join(f.stateDir, 'conversations.sqlite'));
    try { db.prepare('INSERT INTO web_workspace_moves(id,source,destination,identity) VALUES(?,?,?,?)').run(id, name, 'recovered', candidate.identity); }
    finally { db.close(); }
    await candidate.move();
  });
  const c = await f.restart();
  assert.equal((await c.getWorkspace(id)).path, 'recovered');
  assert.equal(await readFile(path.join(f.workspaceList, 'recovered/preserve'), 'utf8'), 'data');
  await c.send(id, { text: '恢复后发送' }, [], owner);
  assert.ok(f.last('turn/start').params.input[0].text.includes(noticeHeading));
});

test('steer verifies its receipt and a terminal record advances the queue even without the terminal notification', async t => {
  const { conversations: c, last, controls, record, calls } = await fixture(t);
  const { id } = await c.create();
  await record('session_meta', { id: native });
  await c.send(id, { text: 'start' }, [], owner);
  const { client } = last('turn/start');
  client.notify('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'a1', delta: '部分回复' });
  const steer = { text: '插队', mode: 'steer', expectedTurnId: 'turn-1' };
  controls.wrongSteer = true;
  await assert.rejects(c.send(id, steer, [], owner), /回合不一致/);
  controls.wrongSteer = false;
  const accepted = await c.send(id, steer, [], owner);
  assert.equal(accepted.state.status, '插队消息已送达，等待 Codex 回复');
  assert.equal(accepted.steered, true);
  await c.send(id, { text: 'first queued', mode: 'queue' }, [], owner);
  await c.send(id, { text: 'second queued', mode: 'queue' }, [], owner);
  await record('event_msg', { type: 'task_complete', turn_id: 'another-turn' });
  client.notify('thread/status/changed', { status: { type: 'idle' } });
  await delay(350);
  assert.equal(c.live(id, owner).busy, true);
  controls.fastStart = true;
  await record('event_msg', { type: 'task_complete', turn_id: 'turn-1' });
  client.notify('thread/status/changed', { status: { type: 'active' } });
  client.emit('frameDropped');
  await delay(350);
  assert.equal(c.live(id, owner).busy, true);
  client.notify('thread/status/changed', { status: { type: 'idle' } });
  const timeout = AbortSignal.timeout(3000);
  const countQueued = () => { const state = c.live(id, owner); return 'queued' in state ? state.queued?.length : 0; };
  while (calls.filter(call => call.method === 'turn/start').length < 3 || countQueued()) await delay(10, undefined, { signal: timeout });
  const queued = calls.filter(call => call.method === 'turn/start').slice(1).map(call => call.params.input[0].text);
  assert.deepEqual(queued, ['first queued', 'second queued']);
  assert.equal(c.live(id, owner).busy, false);
});

test('a stopped steer keeps queued messages and recovers when its terminal notification is missing', async t => {
  const { conversations: c, last, record, calls } = await fixture(t);
  const { id } = await c.create();
  await record('session_meta', { id: native });
  await c.send(id, { text: 'start' }, [], owner);
  const { client } = last('turn/start');
  await c.send(id, { text: 'queued next', mode: 'queue' }, [], owner);
  await c.send(id, { text: 'accepted steer', mode: 'steer', expectedTurnId: 'turn-1' }, [], owner);
  const clock = Date.now, timeout = AbortSignal.timeout(3000);
  Date.now = () => clock() + 61_000;
  try {
    client.emit('frameDropped');
    while (!c.live(id, owner).status.includes('暂未收到新回复')) await delay(10, undefined, { signal: timeout });
    assert.equal(c.live(id, owner).busy, true);
  } finally { Date.now = clock; }
  await c.stop(id, owner);
  assert.deepEqual(last('turn/interrupt').params, { threadId: native, turnId: 'turn-1' });
  await record('event_msg', { type: 'turn_aborted', turn_id: 'turn-1' });
  client.notify('thread/status/changed', { status: { type: 'idle' } });
  while (c.live(id, owner).busy) await delay(10, undefined, { signal: timeout });
  const stopped = c.live(id, owner);
  assert.ok('error' in stopped && 'queued' in stopped);
  assert.match(stopped.error!, /回合已停止/);
  assert.deepEqual(stopped.queued, ['queued next']);
  assert.equal(calls.filter(call => call.method === 'turn/start').length, 1);
  await c.controlQueue(id, 'retry', owner);
  assert.equal(last('turn/start').params.input[0].text, 'queued next');
});

test('quota readers share one generation-specific native request and both retry after all readers cancel', async t => {
  const { conversations: c, calls, controls } = await fixture(t);
  controls.hangQuota = true;
  const first = new AbortController(), second = new AbortController();
  const a = c.quota(owner, 'first', first.signal), b = c.quota(owner, 'first', second.signal);
  const timeout = AbortSignal.timeout(3000);
  while (!calls.some(call => call.method === 'account/rateLimits/read')) await delay(10, undefined, { signal: timeout });
  const stalled = calls.filter(call => call.method === 'account/rateLimits/read');
  assert.equal(stalled.length, 1);
  first.abort();
  await assert.rejects(a, { name: 'AbortError' });
  assert.equal(stalled[0].client.closed, false);
  second.abort();
  await assert.rejects(b, { name: 'AbortError' });
  assert.equal(stalled[0].client.closed, true);
  controls.hangQuota = false;
  const succeeded = await c.quota(owner, 'first');
  assert.equal(succeeded.signedIn, true);
  assert.equal(succeeded.windows[0].remaining, 22);
  assert.equal(succeeded.windows[0].minutes, 20160);
});
