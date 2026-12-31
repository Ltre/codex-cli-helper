import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Codex, checkWorkerMounts, quotaView } from '../apps/server/codex.js';
import { Conversations } from '../apps/server/conversations.js';
import { FileGuard } from '../apps/server/guard.js';
import { DirectoryChanges } from '../apps/server/directory-changes.js';
import { Rollouts } from '../apps/server/rollouts.js';
import { AppError } from '../apps/server/common.js';

test('native async questions keep their options when reading an old rollout', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'async-question-'));
  const rollouts = new Rollouts(root);
  try {
    const item = { type: 'AgentMessage', id: 'question', phase: 'final_answer', delivery: 'async',
      content: [{ type: 'Text', text: '选择颜色？' }], questions: [{ title: '选择颜色？', options: ['蓝色', '橙色'] }] };
    const event = (value: unknown) => JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn', item: value } });
    await writeFile(path.join(root, 'rollout-fixture.jsonl'), [event(item), event({ ...item, id: 'normal', delivery: null })].join('\n') + '\n');
    const [session] = await rollouts.list();
    const { events } = await rollouts.recent(session.id, 10);
    assert.equal(events[0].prompt?.questions[0].options[1].label, '橙色');
    assert.equal(events[0].turnId, 'turn');
    assert.equal(events[1].prompt, undefined);
  } finally {
    await rollouts.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('systemd HOME mask may be mounted rw, but other customer mounts and unsafe worker state fail', () => {
  const home = '/home/codex-user-example';
  const status = 'NoNewPrivs:\t1\nCapEff:\t0000000000000000\n';
  const mounts = `36 31 8:2 / / ro,nosuid - xfs /dev/test rw\n37 36 0:2 / /home rw,nosuid - tmpfs tmpfs rw\n38 37 8:2 ${home} ${home} rw,nosuid - xfs /dev/test rw`;
  assert.equal(checkWorkerMounts(status, mounts, home), undefined);
  assert.match(checkWorkerMounts(status, mounts + '\n39 37 8:2 /home/other /home/other rw - xfs /dev/test rw', home)!, /额外/);
  assert.match(checkWorkerMounts(status.replace('NoNewPrivs:\t1', 'NoNewPrivs:\t0'), mounts, home)!, /提权/);
  assert.match(checkWorkerMounts(status, mounts.replace('/ ro,nosuid', '/ rw,nosuid'), home)!, /根目录/);
  assert.match(checkWorkerMounts(status, mounts.split('\n').slice(0, 2).join('\n'), home)!, /独立挂载/);
});

test('Isolation failure never starts the external-sandbox CLI', async () => {
  let launched = false;
  const cli = new Codex('/home/customer', '/home/customer', (() => { launched = true; throw Error('must not launch'); }) as any, async () => { throw new AppError(503, 'Worker isolation missing'); });
  try { await assert.rejects(cli.ready, /isolation missing/); assert.equal(launched, false); } finally { cli.close(); }
});

test('Quota preserves 5h/week windows and never invents missing balances', () => {
  assert.equal(quotaView({}).available, false);
  assert.deepEqual(quotaView({ rateLimits: { primary: { usedPercent: 22, windowDurationMins: 300, resetsAt: 1796500000 }, secondary: { usedPercent: 41, windowDurationMins: 10080 } } }).windows.map(w => w.remaining), [78, 59]);
  const pool = (five: number, week: number) => ({
    primary: { usedPercent: five, windowDurationMins: 300 },
    secondary: { usedPercent: week, windowDurationMins: 10080 },
  });
  const response = { rateLimits: pool(10, 91), rateLimitsByLimitId: { codex: pool(70, 99), other: pool(10, 91) } };
  assert.deepEqual(quotaView(response).windows.map(w => w.remaining), [30, 1]);
  assert.deepEqual(quotaView({ rateLimitsByLimitId: { codex: pool(70, 100) } }).windows.map(w => w.remaining), [30, 0]);
  assert.deepEqual(quotaView({ rateLimits: { ...pool(10, 91), limitId: 'other' } }).windows, []);
  assert.deepEqual(quotaView({ rateLimits: {
    primary: { usedPercent: 25, windowDurationMins: 43200 }, secondary: { usedPercent: 0, windowDurationMins: 0 },
  } }).windows, [{ key: 'primary', minutes: 43200, remaining: 75, resetsAt: null }]);
  assert.deepEqual(quotaView({ rateLimitsByLimitId: { codex: {
    primary: { usedPercent: 5, windowDurationMins: 1440, resetsAt: 1796500000 },
    secondary: { usedPercent: 44, windowDurationMins: 20160, resetsAt: 1797710000 },
  } } }).windows, [
    { key: 'primary', minutes: 1440, remaining: 95, resetsAt: 1796500000 },
    { key: 'secondary', minutes: 20160, remaining: 56, resetsAt: 1797710000 },
  ]);
});
test('Quota rejects other workspaces and late responses from an earlier credential generation', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'quota-account-'));
  const config = { uid: 1000, socket: '', homeDir: home, sessionsDir: path.join(home, '.codex/sessions'), uploadDir: home, trashDir: home, stateDir: home };
  const rollouts = new Rollouts(config.sessionsDir);
  let accountId = 'another', current = 'first';
  const calls: string[] = [];
  const c = new Conversations(config, rollouts, () => ({
    ready: Promise.resolve(), close() {},
    async request(method: string) {
      calls.push(method);
      if (method === 'account/read') return { account: { type: 'chatgpt' }, workspaceRouting: { chatgptAccountId: 'expected' } };
      return { accountId, rateLimits: { primary: { usedPercent: 70, windowDurationMins: 300 } } };
    },
  }) as Codex);
  c.verifyAuthGeneration = generation => {
    if (current !== generation) throw new AppError(409, '账号已变化');
  };
  try {
    await assert.rejects(c.quota('env', 'first'), /额度与当前账号不一致/);
    accountId = 'expected';
    current = 'second';
    await assert.rejects(c.quota('env', 'first'), /账号已变化/);
    assert.equal((await c.quota('env', 'second')).windows[0].remaining, 30);
    assert.deepEqual(calls, ['account/read', 'account/rateLimits/read', 'account/read', 'account/rateLimits/read', 'account/read', 'account/rateLimits/read']);
  } finally { c.close(); await rollouts.close(); await rm(home, { recursive: true, force: true }); }
});
test('RPC handshake, matching replies, fail-closed approval and isolated environment', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-rpc-fixture-'));
  const child: any = new EventEmitter(); Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: 0, signalCode: null, kill() {} });
  let written = '', received: any[] = []; child.stdin.on('data', (chunk: Buffer) => { written += chunk.toString(); let index; while ((index = written.indexOf('\n')) >= 0) { const msg = JSON.parse(written.slice(0, index)); written = written.slice(index + 1); received.push(msg); if (msg.method === 'initialize') child.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n'); } });
  const cli = new Codex(home, home, ((args: string[], env: any) => { assert.equal(env.CODEX_HOME, path.join(home, '.codex')); assert.equal(env.OPENAI_API_KEY, undefined); assert.ok(!args.some(a => a.includes('password'))); return child; }) as any, async () => {});
  try {
    await cli.ready;
    assert.ok(received.some(m => m.method === 'initialized'));
    let complete = false;
    cli.on('notification', ({ method }) => { if (method === 'turn/completed') complete = true; });
    child.stdout.write(JSON.stringify({ method: 'item/completed', params: { data: 'x'.repeat(3 * 1024 ** 2) } }) + '\n');
    child.stdout.write('{"method":"turn/completed","params":{}}\n{"id":99,"method":"item/commandExecution/requestApproval","params":{}}\n');
    await new Promise(r => setTimeout(r, 10));
    assert.equal(complete, true);
    assert.equal(cli.closed, false);
    assert.equal(received.find(m => m.id === 99).error.code, -32601);
  }
  finally { cli.close(); await rm(home, { recursive: true, force: true }); }
});
test('New/pin/delete/stream use allowlisted native methods and validated model effort', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'conversations-')); await mkdir(path.join(home, 'state'));
  const calls: any[] = [], connections: any[] = [];
  let starts = 0;
  let received!: () => void, confirm!: () => void;
  const startReceived = new Promise<void>(resolve => { received = resolve; });
  const startConfirmed = new Promise<void>(resolve => { confirm = resolve; });
  class Fixture extends EventEmitter {
    ready = Promise.resolve(); closed = false;
    async request(method: string, params: any) {
      calls.push({ method, params, connection: this });
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'thread/start') return { thread: { id: ++starts === 1 ? 'test-empty-thread' : 'test-native-thread' } };
      if (method === 'thread/resume' && params.threadId === 'test-empty-thread') throw new Error('no rollout found for thread id test-empty-thread');
      if (method === 'model/list') return { data: [{ model: 'test-model', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] };
      if (method === 'turn/start') {
        received();
        await startConfirmed;
        return { turn: { id: 'turn-test' } };
      }
      if (method === 'turn/steer') return { turnId: params.expectedTurnId };
      return {};
    }
    resolveServerRequest(id: number, result: unknown) { calls.push({ method: 'server-response', id, result }); }
    rejectServerRequest(id: number) { calls.push({ method: 'server-rejected', id }); }
    close() { this.closed = true; }
  }
  const config = { uid: 1000, socket: '', homeDir: home, sessionsDir: path.join(home, '.codex/sessions'), uploadDir: home, trashDir: home, stateDir: path.join(home, 'state') };
  const rollouts = new Rollouts(config.sessionsDir), c = new Conversations(config, rollouts,
    (() => { const f = new Fixture(); connections.push(f); return f; }) as any, undefined, undefined, async value => {
      assert.ok(typeof value === 'string' && !value.includes('..'));
      return '/upload/' + value;
    });
  try {
    const { id } = await c.create(); await c.pin(id, true); assert.equal((await c.list())[0].pinned, true);
    const workspace = path.join(home, 'mydir/codex/workspace-list/项目');
    await mkdir(workspace, { recursive: true });
    await mkdir(path.join(workspace, '子目录'));
    await writeFile(path.join(workspace, '子目录', '说明.txt'), 'fixture');
    await symlink(home, path.join(workspace, '外部链接'), 'junction');
    await assert.rejects(c.setWorkspace(id, ''), /相对路径/);
    await assert.rejects(c.setWorkspace(id, '../'), /路径越界/);
    assert.equal((await c.getWorkspace(id)).path, null);
    await assert.rejects(c.workspaceFiles(id, ''), /未指定/);
    assert.deepEqual(await c.setWorkspace(id, '项目'), { path: '项目' });
    assert.equal((await c.list())[0].workspace, '项目');
    const rootFiles = (await c.workspaceFiles(id, '')).files;
    assert.deepEqual(rootFiles.map(({ name, directory }) => ({ name, directory })), [{ name: '子目录', directory: true }]);
    const childFiles = (await c.workspaceFiles(id, '子目录')).files;
    assert.deepEqual(childFiles.map(({ name, directory, size }) => ({ name, directory, size })), [{ name: '说明.txt', directory: false, size: 7 }]);
    assert.ok(Date.parse(childFiles[0]!.modified));
    await writeFile(path.join(workspace, '子目录', '说明.txt'), 'updated fixture');
    assert.equal((await c.workspaceFiles(id, '子目录')).files[0]!.size, 15);
    const guard = await new FileGuard(home).init();
    const changes = new DirectoryChanges(guard, 500);
    const controller = new AbortController();
    const watch = (after: string) => c.workspaceFiles(id, '子目录', { changes, after, signal: controller.signal });
    try {
      const first = await watch('');
      assert.ok('revision' in first && typeof first.revision === 'string');
      const waiting = watch(first.revision);
      await writeFile(path.join(workspace, '子目录', 'new.txt'), 'new file');
      const next = await waiting;
      assert.ok('revision' in next && next.revision !== first.revision);
      assert.equal(next.files.length, 2);
      const idle = await watch(next.revision!);
      assert.ok('unchanged' in idle && idle.unchanged);
      await assert.rejects(c.workspaceFiles(id, '../', { changes, after: first.revision, signal: controller.signal }), /路径越界/);
    } finally {
      controller.abort();
      changes.close();
      await guard.close();
    }
    await assert.rejects(c.workspaceFiles(id, '../'), /路径越界/);
    await assert.rejects(c.workspaceFiles(id, '外部链接'), /目录身份已变化/);
    const beforeRename = calls.length;
    assert.deepEqual(await c.rename(id, '发送前标题'), { title: '发送前标题' });
    assert.equal((await c.list())[0].title, '发送前标题');
    assert.equal(calls.length, beforeRename);
    await assert.rejects(c.send(id, { text: 'hi', model: 'test-model', effort: 'bogus' }, []), /推理强度/);
    await c.savePreferences(id, { model: 'test-model', effort: 'high' });
    assert.equal((await c.getPreferences(id) as any).model, 'test-model');
    const sending = c.send(id, { text: 'hi', model: 'changed-in-terminal' }, [], 'environment-a');
    await startReceived;
    await assert.rejects(c.setWorkspace(id, '项目/子目录'), /任务结束后/);
    assert.equal(c.live(id, 'environment-a').userText, '');
    confirm();
    const receipt = await sending;
    assert.equal(receipt.state.userText, 'hi');
    assert.equal('userItemId' in receipt.state, false);
    const cli = connections[connections.length - 1]; cli.emit('notification', { method: 'item/agentMessage/delta', params: { threadId: 'different-thread', delta: 'CROSS ACCOUNT' } }); assert.equal(c.live(id).text, '');
    assert.deepEqual(calls.filter(c => c.connection === cli).map(c => c.method), ['account/read', 'thread/resume', 'thread/start', 'turn/start', 'thread/name/set']);
    assert.equal(calls.find(c => c.method === 'thread/name/set').params.name, '发送前标题');
    assert.equal(calls.find(c => c.method === 'turn/start').params.threadId, 'test-native-thread');
    const canonicalWorkspace = await realpath(workspace);
    assert.equal(calls.find(c => c.method === 'turn/start').params.cwd, canonicalWorkspace);
    assert.equal(calls.find(c => c.method === 'thread/resume').params.cwd, canonicalWorkspace);
    cli.emit('notification', { method: 'item/agentMessage/delta', params: { threadId: 'test-native-thread', delta: 'increment' } }); assert.equal(c.live(id, 'environment-a').text, 'increment');
    const revision = c.live(id, 'environment-a').revision;
    const updates = c.waitLive(id, 'environment-a', revision, new AbortController().signal);
    cli.emit('notification', { method: 'item/reasoning/textDelta', params: { threadId: 'test-native-thread', itemId: 'reason', delta: 'raw text' } });
    assert.equal(c.live(id, 'environment-a').revision, revision);
    cli.emit('notification', { method: 'item/reasoning/summaryTextDelta', params: { threadId: 'test-native-thread', turnId: 'turn-test', itemId: 'reason', summaryIndex: 0, delta: '可见摘要' } });
    assert.deepEqual((await updates).progress.map(step => step.text), ['可见摘要']);
    const notify = (method: string, params: object) => cli.emit('notification', {
      method, params: { threadId: 'test-native-thread', turnId: 'turn-test', ...params },
    });
    notify('item/started', { item: { id: 'native-start', type: 'userMessage', content: [{ type: 'text', text: 'hi' }] } });
    notify('item/completed', { item: { id: 'native-start', type: 'userMessage', content: [{ type: 'text', text: 'hi' }] } });
    const native = c.live(id, 'environment-a');
    assert.equal('userItemId' in native && native.userItemId, 'native-start');
    assert.equal('followups' in native, false);
    notify('item/started', { item: { id: 'cmd', type: 'commandExecution', command: 'pwd', cwd: '/fixture', status: 'inProgress' } });
    const waitingForOutput = c.waitLive(id, 'environment-a', c.live(id, 'environment-a').revision, new AbortController().signal);
    notify('item/commandExecution/outputDelta', { itemId: 'cmd', delta: '/fixture\n' });
    assert.deepEqual((await waitingForOutput).progress.at(-1), {
      id: 'cmd', label: '终端命令', text: 'pwd\n/fixture', output: '/fixture\n', done: false, status: 'inProgress', order: 4,
    });
    notify('item/completed', { item: { id: 'cmd', type: 'commandExecution', command: 'pwd', aggregatedOutput: '/fixture\n', exitCode: 0 } });
    assert.equal(c.live(id, 'environment-a').progress.at(-1)?.output, '/fixture\n');
    notify('item/fileChange/patchUpdated', { itemId: 'patch', changes: [{ path: 'notes.txt', kind: { type: 'add' }, diff: '+hello' }] });
    assert.match(c.live(id, 'environment-a').progress.at(-1)?.text ?? '', /notes\.txt\n\+hello/);
    notify('item/agentMessage/delta', { itemId: 'answer', delta: '初稿' });
    notify('item/started', { item: { id: 'img', type: 'imageGeneration', status: 'inProgress' } });
    assert.equal(c.live(id, 'environment-a').progress.at(-1)?.imageState, 'running');
    notify('item/completed', { item: { id: 'img', type: 'imageGeneration', savedPath: path.join(home, '.codex/generated_images/thread/example.png') } });
    assert.equal(c.live(id, 'environment-a').progress.at(-1)?.image, 'thread/example.png');
    notify('item/completed', { item: { id: 'answer', type: 'agentMessage', text: '最终回复' } });
    notify('item/completed', { turnId: 'other-turn', item: { id: 'unexpected', type: 'agentMessage', text: '不应显示' } });
    assert.deepEqual(c.live(id, 'environment-a').messages.map(item => item.text), ['increment', '最终回复']);
    assert.deepEqual(c.live(id, 'environment-b').progress, []);
    cli.emit('serverRequest', { id: 20, method: 'item/commandExecution/requestApproval', params: { threadId: 'test-native-thread', turnId: 'turn-test', command: 'pwd' } });
    const approval = c.live(id, 'environment-a').approvals[0];
    assert.ok(approval);
    assert.deepEqual(c.live(id, 'environment-b').approvals, []);
    assert.throws(() => c.answerApproval(id, { id: approval.id, decision: 'accept' }, 'environment-b'), /已过期/);
    c.answerApproval(id, { id: approval.id, decision: 'decline' }, 'environment-a');
    assert.deepEqual(calls.find(x => x.method === 'server-response').result, { decision: 'decline' });
    await assert.rejects(c.send(id, { mode: 'steer', text: 'stale', expectedTurnId: 'wrong' }, [], 'environment-a'), /回合已变化/);
    await assert.rejects(c.send(id, { mode: 'queue', text: 'not their turn' }, [], 'environment-b'), /其它连接/);
    cli.emit('serverRequest', { id: 21, method: 'item/tool/requestUserInput', params: { threadId: 'test-native-thread', turnId: 'turn-test',
      questions: [{ id: 'format', header: '格式', question: '用哪种格式？', options: [{ label: 'PNG' }] }] } });
    const prompting = c.live(id, 'environment-a');
    assert.ok('questions' in prompting);
    const nativePrompt = prompting.questions[0];
    assert.ok(nativePrompt.native);
    assert.equal(c.live(id, 'environment-a').messages.at(-1)?.prompt?.id, nativePrompt.id);
    const answered = c.answerQuestion(id, { id: nativePrompt.id, values: { format: 'PNG' } }, 'environment-a');
    assert.ok('questions' in answered.state);
    assert.deepEqual(answered.state.questions, []);
    assert.equal(answered.state.messages.at(-1)?.prompt?.resolved, true);
    assert.throws(() => c.answerQuestion(id, { id: nativePrompt.id, values: {} }, 'environment-a'), { code: 'QUESTION_RESOLVED' });
    const question = { id: 'async-request', type: 'agentMessage', delivery: 'async', phase: 'final_answer',
      questions: [{ title: '选择一种颜色', options: ['蓝色', '橙色'] }] };
    notify('item/completed', { item: question });
    assert.equal(c.live(id, 'environment-a').messages.at(-1)?.prompt?.questions[0].options[1].label, '橙色');
    assert.throws(() => c.answerQuestion(id, { id: 'async-request', values: {} }, 'environment-a'), /不再有效/);
    const answer = { mode: 'steer', text: 'add detail', expectedTurnId: 'turn-test', questionId: 'async-request' };
    const steered = await c.send(id, answer, [], 'environment-a');
    await assert.rejects(c.send(id, answer, [], 'environment-a'), /不再有效/);
    assert.equal(steered.steered, true);
    assert.equal(steered.state.messages.find(item => item.prompt?.id === question.id)?.prompt?.resolved, true);
    const steer = calls.find(x => x.method === 'turn/steer').params;
    assert.equal(steer.expectedTurnId, 'turn-test');
    assert.equal('followups' in steered.state && steered.state.followups?.[0]?.id, steer.clientUserMessageId);
    notify('item/started', { item: { id: 'native-steer', type: 'userMessage', content: [{ type: 'text', text: 'add detail' }] } });
    notify('item/completed', { item: { id: 'native-steer', type: 'userMessage', content: [{ type: 'text', text: 'add detail' }] } });
    const steeredLive = c.live(id, 'environment-a');
    assert.deepEqual('followups' in steeredLive && steeredLive.followups?.map(message => [message.id, message.text]), [['native-steer', 'add detail']]);
    const queuedReceipt = await c.send(id, { mode: 'queue', text: 'next question' }, [], 'environment-a');
    assert.equal(queuedReceipt.queued, true);
    assert.deepEqual('queued' in queuedReceipt.state && queuedReceipt.state.queued, ['next question']);
    const queued = c.live(id, 'environment-a');
    assert.deepEqual('queued' in queued && queued.queued, ['next question']);
    await c.controlQueue(id, 'clear', 'environment-a');
    const cleared = c.live(id, 'environment-a');
    assert.deepEqual('queued' in cleared && cleared.queued, []);
    await c.send(id, { mode: 'queue', text: 'queued file', baseOutputDir: 'first' }, [], 'environment-a');
    const queueWithFirst = c.live(id, 'environment-a');
    assert.ok('queueEntries' in queueWithFirst);
    const first = queueWithFirst.queueEntries[0];
    const recovered = await c.controlQueue(id, 'withdraw', 'environment-a', first.id);
    assert.equal(recovered.baseOutputDir, 'first');
    await c.send(id, { mode: 'queue', text: 'another file', baseOutputDir: 'second' }, [], 'environment-a');
    const queueWithSecond = c.live(id, 'environment-a');
    assert.ok('queueEntries' in queueWithSecond);
    const second = queueWithSecond.queueEntries[0];
    await c.controlQueue(id, 'steer', 'environment-a', second.id, 'turn-test');
    const wrapped = calls.filter(call => call.method === 'turn/steer').at(-1).params.input[0].text;
    assert.ok(wrapped.includes('"/upload/second"') && !wrapped.includes('/upload/first'));
    await c.send(id, { mode: 'steer', text: 'continue at the default root', expectedTurnId: 'turn-test' }, [], 'environment-a');
    const reset = calls.filter(call => call.method === 'turn/steer').at(-1).params.input[0].text;
    assert.match(reset, /【本次任务必须取消之前的产物保存基准目录补充规则】/);
    assert.match(reset, /~\/mydir\/codex\/upload/);
    assert.doesNotMatch(reset, /\/upload\/second/);
    const db = new DatabaseSync(path.join(config.stateDir, 'conversations.sqlite'));
    try {
      // Old accepted rule metadata predates the structured directory flag.
      db.prepare(`UPDATE web_rule_messages SET output_directory_used=NULL, metadata=replace(metadata, ?, ?)
        WHERE output_directory_used=1`).run('本规则仅在本次任务中补充交付路径。',
        '本规则是 `path-base-on-CODEX_UPLOAD v2.md` 的专项补充，仅在本次任务中生效，不替代或废止原有规则。');
    } finally { db.close(); }
    const renamed = await c.rename(id, 'My title');
    assert.equal(renamed.title, 'My title');
    assert.equal((await c.list())[0].title, 'My title');
    await assert.rejects(c.remove(id), /处理中/);
    cli.emit('notification', { method: 'turn/completed', params: { threadId: 'test-native-thread', turn: { status: 'completed' } } });
    const fullPreference = { model: 'test-model', effort: 'high', policy: 'full' };
    await c.savePreferences(id, fullPreference);
    const loadedPreference = await c.getPreferences(id);
    assert.ok('policy' in loadedPreference);
    assert.equal(loadedPreference.policy, 'full');
    await c.send(id, { text: 'full access in this environment' }, [], 'environment-a');
    const fullTurn = calls.filter(x => x.method === 'turn/start').at(-1).params;
    assert.match(fullTurn.input[0].text, /【本次任务必须取消之前的产物保存基准目录补充规则】/);
    assert.equal(fullTurn.approvalPolicy, 'never');
    assert.equal(fullTurn.sandboxPolicy.type, 'externalSandbox');
    const fullCli = connections.at(-1)!;
    fullCli.emit('serverRequest', { id: 21, method: 'item/commandExecution/requestApproval', params: { threadId: 'test-native-thread', turnId: 'turn-test', command: 'pwd' } });
    assert.ok(calls.some(x => x.method === 'server-rejected' && x.id === 21));
    assert.deepEqual(c.live(id, 'environment-a').approvals, []);
    fullCli.emit('notification', { method: 'turn/completed', params: { threadId: 'test-native-thread', turn: { status: 'completed' } } });
    await c.remove(id); assert.equal((await c.list()).length, 0); assert.equal(c.live(id).text, ''); assert.ok(calls.some(x => x.method === 'thread/delete'));
    const turn = calls.find(x => x.method === 'turn/start').params; assert.equal(turn.approvalPolicy, 'on-request'); assert.equal(turn.sandboxPolicy.type, 'externalSandbox'); assert.equal(turn.model, 'test-model'); assert.equal(turn.effort, 'high');
  } finally { c.close(); await rollouts.close(); await rm(home, { recursive: true, force: true }); }
});
