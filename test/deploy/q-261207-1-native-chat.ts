import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Rollouts } from '../../apps/server/rollouts.js';
import { randomUUID } from 'node:crypto';
import { composeRules, defaultOutputRule, Rules } from '../../apps/server/rules.js';
import { Codex } from '../../apps/server/codex.js';

// Real Codex with a loopback-only model response fixture. No customer authentication or workspace.
const fixture = await mkdtemp(path.join(process.env.CODEX_FIXTURE_ROOT || os.tmpdir(), 'codex-history-probe-'));
const switchFixtureAuth = process.argv.includes('--switch-fixture-auth');
const clientMessageId = process.argv.includes('--client-message-id');
const checkWorkspace = process.argv.includes('--workspace');
const checkConfigReload = process.argv.includes('--reload-config');
const firstLauncher = path.resolve(process.env.CODEX_FIXTURE_LAUNCHER || 'node_modules/@openai/codex/bin/codex.js');
const resumeLauncher = path.resolve(process.env.CODEX_FIXTURE_RESUME_LAUNCHER || firstLauncher);
const workspaces = checkWorkspace && !checkConfigReload ? [path.join(fixture, 'mydir/codex/workspace'),
  path.join(fixture, 'mydir/codex/workspace-list/项目 $&')] : [fixture, fixture];
const sentPrompts: string[] = [];
const requestedIds: string[] = [];
const requests: string[] = [];
let calls = 0;
let workspaceFailure: Error | undefined;
const http = createServer(async (request, reply) => {
  if (request.url !== '/v1/responses' || request.method !== 'POST') { reply.writeHead(404).end(); return; }
  let input = '';
  for await (const chunk of request) input += chunk;
  requests.push(input);
  const requestNumber = ++calls;
  const n = checkWorkspace ? Math.ceil(requestNumber / 2) : requestNumber;
  const answer = '本机协议答复 ' + n, message = { type: 'message', id: 'msg_' + n, role: 'assistant', phase: 'final_answer', status: 'completed',
    content: [{ type: 'output_text', text: answer, annotations: [] }] };
  let item: object = message;
  if (checkWorkspace) {
    const body = JSON.parse(input);
    const cwd = workspaces[n - 1]!;
    if (requestNumber % 2) {
      const tool = body.tools.find((tool: any) => tool.name === 'exec_command' || tool.name === 'shell_command');
      if (!tool || !body.input.some((entry: any) => Array.isArray(entry.content) && entry.content.some((content: any) =>
        content.text?.includes('`${WORKSPACE}` 使用当前会话实际工作目录 ' + JSON.stringify(cwd))))) {
        workspaceFailure = Error('The request did not expose a shell tool and the expected workspace rule');
        reply.writeHead(400).end();
        return;
      }
      const args = tool.name === 'exec_command' ? { cmd: 'pwd' } : { command: 'pwd' };
      item = { type: 'function_call', id: 'cmd_' + n, status: 'completed', name: tool.name, call_id: 'pwd_' + n, arguments: JSON.stringify(args) };
    } else {
      const pwd = body.input.findLast((entry: any) => entry.type === 'function_call_output' && entry.call_id === 'pwd_' + n);
      const output = String(pwd?.output ?? '');
      if (!output.includes('Process exited with code 0') || !output.split('\n').includes(cwd)) {
        workspaceFailure = Error('Native pwd expected ' + cwd + ', received ' + output);
        reply.writeHead(400).end();
        return;
      }
    }
  }
  const response = { id: 'resp_' + requestNumber, model: 'gpt-5.2', output: [item], status: 'completed',
    usage: { input_tokens: 1, output_tokens: 3, total_tokens: 4, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
  const send = (type: string, body: object) => reply.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...body }) + '\n\n');
  reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
  send('response.created', { response: { ...response, output: [], status: 'in_progress' } });
  send('response.output_item.added', { item: { ...item, status: 'in_progress', ...(item === message ? { content: [] } : { arguments: '' }) }, output_index: 0 });
  if (item === message) send('response.output_text.delta', { delta: answer, item_id: message.id, output_index: 0, content_index: 0 });
  send('response.output_item.done', { item, output_index: 0 });
  send('response.completed', { response });
  reply.end();
});
http.listen(0, '127.0.0.1'); await once(http, 'listening');
const address = http.address() as { port: number };
const configPath = path.join(fixture, 'config.toml');
await writeFile(configPath, `
model_provider = "fixture"
model = "gpt-5.2"
sandbox_mode = "read-only"
approval_policy = "never"
cli_auth_credentials_store = "file"
[model_providers.fixture]
name = "Loopback test"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
requires_openai_auth = ${switchFixtureAuth}
${checkConfigReload ? '[permissions.fixture.filesystem]\n\"/tmp\" = \"read\"' : ''}
`);
const completedItems: any[] = [];
const fixtureEnv = { HOME: fixture, CODEX_HOME: fixture, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
function connect(launcher = firstLauncher) {
  const received: any[] = [];
  const codex = new Codex(fixture, fixture, (args, env) => spawn(process.execPath, [launcher, ...args.slice(1)], {
    cwd: fixture, env, stdio: ['pipe', 'pipe', 'pipe'],
  }), async () => { /* fixture has no customer HOME or credentials */ }, fixture);
  codex.on('notification', row => {
    received.push(row);
    if (row.method === 'item/completed') completedItems.push(row);
  });
  const wait = async (test: (event: any) => boolean) => {
    for (let i = 0; i < 200; i++) {
      if (workspaceFailure) throw workspaceFailure;
      const match = received.find(test);
      if (match) return match;
      if (codex.closed) throw Error('App Server disconnected after ' + calls + ' loopback requests');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error('Timed out with ' + calls + ' requests to the loopback provider');
  };
  return {
    rpc: codex.request.bind(codex), wait,
    initialize: () => codex.ready,
    close: () => codex.waitForClose(),
  };
}
const rollouts = new Rollouts(path.join(fixture, 'sessions'));
let cli = connect();
try {
  let snapshot;
  if (checkWorkspace) {
    const rules = new Rules(fixture, process.getuid?.() ?? 0);
    try {
      await Promise.all(workspaces.map(cwd => mkdir(cwd, { recursive: true })));
      await rules.installDefaultOutputRule(await readFile(path.join('dist/server', defaultOutputRule), 'utf8'));
      snapshot = await rules.snapshot('1'.repeat(64));
    } finally { await rules.close(); }
  }
  await cli.initialize();
  assert.ok(Array.isArray((await cli.rpc('model/list', { limit: 1, includeHidden: false })).data));
  if (switchFixtureAuth) {
    await cli.rpc('account/login/start', { type: 'apiKey', apiKey: 'fixture-account-key-one' });
    assert.equal((await cli.rpc('account/read', { refreshToken: false })).account?.type, 'apiKey');
    await writeFile(path.join(fixture, 'keep-fixture.txt'), 'preserved sample');
  }
  const { thread } = await cli.rpc('thread/start', { cwd: workspaces[0], modelProvider: 'fixture', model: 'gpt-5.2', sandbox: 'read-only', approvalPolicy: 'never' });
  for (const n of [1, 2]) {
    if (n === 2 && checkConfigReload) {
      await appendFile(configPath, `\n[projects.${JSON.stringify(fixture)}]\ntrust_level = "trusted"\n`);
    } else if (n === 2) {
      if (switchFixtureAuth) {
        await cli.rpc('account/logout', {});
        assert.equal((await cli.rpc('account/read', { refreshToken: false })).account, null);
        assert.equal(await readFile(path.join(fixture, 'keep-fixture.txt'), 'utf8'), 'preserved sample');
        assert.ok((await rollouts.list()).some(item => item.nativeId === thread.id));
      }
      await cli.close();
      cli = connect(resumeLauncher);
      await cli.initialize();
      if (switchFixtureAuth) {
        await cli.rpc('account/login/start', { type: 'apiKey', apiKey: 'fixture-account-key-two' });
        assert.equal((await cli.rpc('account/read', { refreshToken: false })).account?.type, 'apiKey');
      }
      const saved = await cli.rpc('thread/read', { threadId: thread.id, includeTurns: false });
      assert.equal(saved.thread.id, thread.id);
      const list = await cli.rpc('thread/list', { includedThreadIds: [thread.id], limit: 100, currentAccountOnly: false, modelProviders: [] });
      assert.deepEqual(list.data.map((item: { id: string }) => item.id), [thread.id]);
      const resumed = await cli.rpc('thread/resume', { threadId: thread.id, cwd: workspaces[n - 1], excludeTurns: true,
        sandbox: 'read-only', approvalPolicy: 'never' });
      assert.equal(resumed.thread.id, thread.id);
    }
    const requestedId = randomUUID();
    requestedIds.push(requestedId);
    const userText = '协议样本问题 ' + n;
    const text = snapshot ? composeRules(snapshot, [], userText, userText, undefined, workspaces[n - 1])!.composedPrompt : userText;
    sentPrompts.push(text);
    const { turn } = await cli.rpc('turn/start', { threadId: thread.id, cwd: workspaces[n - 1], input: [{ type: 'text', text }],
      // Match ordinary Worker turns for this synthetic provider's fixed pwd call.
      ...(checkWorkspace ? { sandboxPolicy: { type: 'externalSandbox', networkAccess: 'enabled' } } : {}),
      ...(clientMessageId ? { clientUserMessageId: requestedId } : {}) });
    await cli.wait(row => row.method === 'item/agentMessage/delta' && row.params.turnId === turn.id && row.params.delta.includes('本机协议答复 ' + n));
    const event = await cli.wait(row => row.method === 'turn/completed' && row.params.turn.id === turn.id);
    assert.equal(event.params.turn.status, 'completed', JSON.stringify(event.params.turn.error));
  }
  const [{ id }] = await rollouts.list();
  const { events } = await rollouts.events(id);
  assert.deepEqual(events.map(message => [message.role, message.text]), [
    ['user', sentPrompts[0]], ['assistant', '本机协议答复 1'],
    ['user', sentPrompts[1]], ['assistant', '本机协议答复 2'],
  ]);
  assert.ok(events.every(item => completedItems.some(row => row.params.item.id === item.itemId && row.params.turnId === item.turnId)));
  if (clientMessageId) {
    const users = events.filter(row => row.role === 'user');
    console.log(JSON.stringify({ modelRequests: calls, storedUserMessages: users.length,
      clientIdMatchesNative: users.map((row, index) => row.itemId === requestedIds[index]),
      nativeIdShapes: users.map(row => row.itemId?.replace(/[0-9a-f]/g, 'x')) }));
  }
  if (switchFixtureAuth) {
    assert.ok(requests[1]?.includes('协议样本问题 1') && requests[1]?.includes('本机协议答复 1'));
    console.log('PASS: native logout retained the session and its context, and resumed with a second isolated fixture API key');
  }
  if (checkWorkspace) console.log('PASS: native pwd matches the injected workspace rule');
  if (checkConfigReload) console.log('PASS: second turn on the same App Server after test config change');
  const versions = [...new Set([firstLauncher, resumeLauncher])].map(launcher =>
    execFileSync(process.execPath, [launcher, '--version'], { env: fixtureEnv, encoding: 'utf8' }).trim());
  console.log('PASS: ' + versions.join(' → ') + ', two local stub-backed turns, rollout/API item IDs and text agree');
} finally {
  await cli.close();
  http.close();
  await rollouts.close();
  await rm(fixture, { recursive: true, force: true, maxRetries: 5 });
}
