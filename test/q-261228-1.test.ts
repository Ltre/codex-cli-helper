import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { AppError } from '../apps/server/common.js';
import type { Codex } from '../apps/server/codex.js';
import { Conversations } from '../apps/server/conversations.js';
import { Rollouts } from '../apps/server/rollouts.js';
import { composeRules, defaultOutputRule, Rules } from '../apps/server/rules.js';

const legacy = 'path-base-on-CODEX_UPLOAD v2.md';
const source = 'doc/usage/web-codex-prompt/path-base-on-CODEX_UPLOAD/';
const uid = process.getuid?.() ?? 1000;

test('v3 migration preserves both rule files, other selections, and later opt-outs', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'output-rules-migrate-'));
  const session = 'c'.repeat(64);
  let rules = new Rules(home, uid);
  t.after(async () => { await rules.close(); await rm(home, { recursive: true, force: true }); });
  const body = await readFile(source + defaultOutputRule, 'utf8');
  const old = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), await readFile(source + legacy)]);
  const custom = body + '\n用户补充内容。\n';
  const enable = (file: string, injectContent = false) => ({ file, enabled: true, injectContent });
  await rules.initializeGuide();
  await writeFile(path.join(rules.directory, legacy), old);
  await writeFile(path.join(rules.directory, defaultOutputRule), custom);
  await writeFile(path.join(rules.directory, 'other.md'), 'custom rule');
  await writeFile(path.join(rules.directory, 'user-rules.json'), JSON.stringify({
    schemaVersion: 1, scope: 'user', enabled: true, rules: [enable(legacy, true), enable('other.md')],
  }));
  await writeFile(path.join(rules.directory, `session-${session}.json`), JSON.stringify({
    schemaVersion: 1, scope: 'session', sessionId: session, enabled: true, rules: [enable('other.md', true), enable(legacy)],
  }));
  await Promise.all([rules.installDefaultOutputRule(body), rules.installDefaultOutputRule(body)]);
  assert.deepEqual(await readFile(path.join(rules.directory, legacy)), old);
  assert.equal(await readFile(path.join(rules.directory, defaultOutputRule), 'utf8'), custom);
  const view = await rules.view(session);
  assert.ok('user' in view && view.session);
  assert.deepEqual(view.user.value.rules, [{ ...enable(legacy, true), enabled: false }, enable('other.md'), enable(defaultOutputRule)]);
  assert.deepEqual(view.session.value.rules, [enable('other.md', true), { ...enable(legacy), enabled: false }]);
  assert.deepEqual((await rules.snapshot(session)).map(item => [item.rule.filename, item.rule.scope, item.content]),
    [['other.md', 'both', 'custom rule'], [defaultOutputRule, 'user', undefined]]);
  await rules.change({ action: 'configure', scope: 'session', version: view.session.version, config: {
    ...view.session.value, rules: [...view.session.value.rules, enable(defaultOutputRule, true)],
  } }, session);
  const inline = (await rules.snapshot(session)).find(item => item.rule.filename === defaultOutputRule)!;
  assert.equal(inline.rule.injectContent, true);
  assert.equal(inline.content, custom);
  const cwd = path.join(home, '实际位置$&');
  const prompt = composeRules([inline], [], '测试', '测试', undefined, cwd)!.composedPrompt;
  assert.ok(prompt.includes('### 1. 工作区目录（`' + cwd + '`）'));
  assert.doesNotMatch(prompt, /\$\{WORKSPACE\}/);
  const after = await rules.view(session);
  assert.ok('session' in after && after.session);
  await rules.change({ action: 'configure', scope: 'session', version: after.session.version, config: view.session.value }, session);
  // The UI client can submit a config without server migration metadata.
  await rules.change({ action: 'configure', scope: 'user', version: view.user.version, config: {
    schemaVersion: 1, scope: 'user', enabled: true, rules: [enable(legacy), enable('other.md'), { ...enable(defaultOutputRule), enabled: false }],
  } });
  await rules.close();
  rules = new Rules(home, uid);
  await rules.installDefaultOutputRule(body);
  assert.deepEqual((await rules.snapshot(session)).map(item => item.rule.filename), [legacy, 'other.md']);
});

test('native start, resume, steer and queue retry share the actual workspace of their own turn', { timeout: 20_000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'output-rules-cwd-'));
  const config = { uid, socket: '', homeDir: home, sessionsDir: path.join(home, 'sessions'), uploadDir: path.join(home, 'upload'),
    trashDir: path.join(home, 'trash'), stateDir: path.join(home, 'state') };
  const name = '测试 $&/源码';
  const workspace = await mkdir(path.join(home, 'mydir/codex/workspace-list', name), { recursive: true });
  assert.ok(workspace);
  const expected = await realpath(path.join(home, 'mydir/codex/workspace-list', name));
  await writeFile(path.join(expected, '已有项目.txt'), 'preserve');
  await mkdir(config.stateDir);
  const rules = new Rules(home, uid), rollouts = new Rollouts(config.sessionsDir);
  await rules.installDefaultOutputRule(await readFile(source + defaultOutputRule, 'utf8'));
  let nativeThreads = 0, turns = 0, retryCount = 0;
  const startedIn = new Map<string, string>();
  type Request = { method: string; params: any; client: Fixture };
  const requests: Request[] = [];
  class Fixture extends EventEmitter {
    constructor(readonly cwd: string) { super(); }
    ready = Promise.resolve();
    close() {}
    async request(method: string, params: any) {
      requests.push({ method, params, client: this });
      if (method === 'thread/start') {
        const id = `native-${++nativeThreads}`;
        assert.equal(params.cwd, this.cwd);
        startedIn.set(id, params.cwd);
        return { thread: { id } };
      }
      if (method === 'thread/resume') return { thread: { id: params.threadId } };
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'model/list') return { data: [] };
      if (method === 'turn/start') {
        if (params.input[0].text.includes('排队后重试') && retryCount++ === 0) throw new AppError(409, 'fixture retry');
        return { turn: { id: `turn-${++turns}` } };
      }
      if (method === 'turn/steer') return { turnId: params.expectedTurnId };
      return {};
    }
  }
  const owner = 'environment';
  const openConversations = () => new Conversations(config, rollouts, cwd => new Fixture(cwd) as unknown as Codex, rules, undefined,
    async value => path.join(config.uploadDir, String(value)));
  let conversations = openConversations();
  t.after(async () => { conversations.close(); await rollouts.close(); await rules.close(); await rm(home, { recursive: true, force: true }); });
  const check = (request: Request, cwd: string) => {
    const pwd = execFileSync(process.execPath, ['-p', 'process.cwd()'], { cwd: request.client.cwd, encoding: 'utf8' }).trim();
    assert.equal(pwd, cwd);
    if (request.method === 'turn/start') {
      assert.equal(request.params.cwd, cwd);
      assert.equal(requests.find(r => r.client === request.client && r.method === 'thread/resume')?.params.cwd, cwd);
    }
    const prompt: string = request.params.input[0].text;
    assert.ok(prompt.includes('`${WORKSPACE}` 使用当前会话实际工作目录 ' + JSON.stringify(cwd)));
    assert.doesNotMatch(prompt.split('【用户原始请求】')[0]!, /【规则正文开始】|【本次任务的库和依赖】/);
    return prompt;
  };
  const finish = (request: Request) => request.client.emit('notification', { method: 'turn/completed',
    params: { threadId: request.params.threadId, turn: { status: 'completed' } } });
  const last = (method: string) => requests.filter(req => req.method === method).at(-1)!;
  const defaultRoot = path.join(await realpath(home), 'mydir/codex/workspace');
  await mkdir(defaultRoot, { recursive: true });
  await writeFile(path.join(defaultRoot, '原共享文件.txt'), 'preserve');
  const clock = Date.now;
  const [first, peer, second] = await (async () => {
    Date.now = () => Date.parse('2026-12-28T03:22:33Z');
    try { return await Promise.all([conversations.create(), conversations.create(), conversations.create()]); }
    finally { Date.now = clock; }
  })();
  const initialDirectories = requests.filter(row => row.method === 'thread/start').map(row => row.params.cwd);
  assert.deepEqual(initialDirectories.sort(), ['20261228-112233', '20261228-112234', '20261228-112235'].map(name => path.join(defaultRoot, name)));
  assert.equal((await conversations.getWorkspace(first.id)).path, null);
  await conversations.setWorkspace(second.id, name);
  await conversations.send(first.id, { text: '原样保留 ${WORKSPACE}' }, [], owner);
  const defaultTurn = last('turn/start');
  const defaultPath = defaultTurn.params.cwd;
  assert.equal(defaultPath, startedIn.get(defaultTurn.params.threadId));
  assert.ok(typeof defaultPath === 'string');
  assert.match(check(defaultTurn, defaultPath), /原样保留 \$\{WORKSPACE\}/);
  await conversations.send(peer.id, { text: '同一秒创建的另一会话' }, [], owner);
  const peerTurn = last('turn/start');
  const peerPath = peerTurn.params.cwd;
  assert.notEqual(peerPath, defaultPath);
  assert.equal(peerPath, startedIn.get(peerTurn.params.threadId));
  assert.ok(typeof peerPath === 'string');
  check(peerTurn, peerPath);
  await writeFile(path.join(defaultPath, '同名.txt'), 'first');
  await writeFile(path.join(peerPath, '同名.txt'), 'peer');
  finish(peerTurn);
  await conversations.send(second.id, { text: '指定成果位置', baseOutputDir: 'delivery' }, [], owner);
  const customTurn = last('turn/start');
  assert.ok(check(customTurn, expected).includes(JSON.stringify(path.join(config.uploadDir, 'delivery'))));
  assert.equal((await conversations.workspaceFiles(second.id, '')).files[0]?.name, '已有项目.txt');
  const running = conversations.live(second.id, owner);
  assert.ok('turnId' in running && running.turnId);
  await conversations.send(second.id, { mode: 'steer', text: '继续工作', expectedTurnId: running.turnId }, [], owner);
  assert.match(check(last('turn/steer'), expected), /【本次任务必须取消之前的产物保存基准目录补充规则】/);
  await conversations.send(second.id, { mode: 'queue', text: '排队后重试', baseOutputDir: 'queue-delivery' }, [], owner);
  await assert.rejects(conversations.setWorkspace(second.id, name), /结束后可修改/);
  finish(defaultTurn);
  finish(customTurn);
  const signal = AbortSignal.timeout(5000);
  for (;;) {
    const state = conversations.live(second.id, owner);
    if ('error' in state && state.error === 'fixture retry') break;
    await delay(10, undefined, { signal });
  }
  await conversations.controlQueue(second.id, 'retry', owner);
  const retried = last('turn/start');
  assert.equal(retryCount, 2);
  assert.ok(check(retried, expected).includes(JSON.stringify(path.join(config.uploadDir, 'queue-delivery'))));
  finish(retried);
  const other = path.join(home, 'mydir/codex/workspace-list/other');
  await mkdir(other);
  await conversations.setWorkspace(second.id, 'other');
  await conversations.send(second.id, { text: '切换工作区' }, [], owner);
  assert.match(check(last('turn/start'), await realpath(other)), /取消之前的产物保存基准目录/);
  finish(last('turn/start'));
  assert.equal(await readFile(path.join(expected, '已有项目.txt'), 'utf8'), 'preserve');
  conversations.close();
  const database = new DatabaseSync(path.join(config.stateDir, 'conversations.sqlite'));
  const legacySession = 'd'.repeat(64);
  database.prepare('INSERT INTO web_threads(id,native_id,title,modified) VALUES(?,?,?,?)')
    .run(legacySession, 'existing-native', '已有会话', new Date().toISOString());
  database.close();
  conversations = openConversations();
  await conversations.send(first.id, { text: '重启后继续' }, [], owner);
  check(last('turn/start'), defaultPath);
  assert.equal(await readFile(path.join(defaultPath, '同名.txt'), 'utf8'), 'first');
  assert.equal(await readFile(path.join(peerPath, '同名.txt'), 'utf8'), 'peer');
  finish(last('turn/start'));
  await conversations.send(legacySession, { text: '既有会话首次进入独立目录' }, [], owner);
  const existing = last('turn/start');
  assert.ok(existing.params.cwd);
  assert.equal(path.dirname(existing.params.cwd), defaultRoot);
  assert.match(path.basename(existing.params.cwd), /^\d{8}-\d{6}$/);
  assert.ok(!initialDirectories.includes(existing.params.cwd));
  check(existing, existing.params.cwd);
  finish(existing);
  assert.equal(await readFile(path.join(defaultRoot, '原共享文件.txt'), 'utf8'), 'preserve');
});
