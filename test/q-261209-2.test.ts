import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Rules, composeRules } from '../apps/server/rules.js';
import { Conversations } from '../apps/server/conversations.js';
import { Rollouts } from '../apps/server/rollouts.js';
import { Files, checkUploadName } from '../apps/server/files.js';
import { installSkill } from '../apps/server/skills.js';
import { CodexAccount } from '../apps/server/codex-account.js';
import { Accounts } from '../apps/server/accounts.js';
import type { Codex } from '../apps/server/codex.js';

async function fixture() {
  const homeDir = await mkdtemp(path.join(tmpdir(), 'codex-q209-2-'));
  const base = { homeDir, uid: process.getuid?.() ?? 1000, socket: '',
    sessionsDir: path.join(homeDir, '.codex', 'sessions'), uploadDir: path.join(homeDir, 'upload'),
    trashDir: path.join(homeDir, 'trash'), stateDir: path.join(homeDir, 'state') };
  await mkdir(base.stateDir);
  return base;
}

test('rule configuration is scoped, versioned, and preserves disabled choices through rename', async () => {
  const config = await fixture();
  const book = new Rules(config.homeDir, config.uid), session = '8'.repeat(64);
  try {
    const otherHome = path.join(config.homeDir, '.codex');
    await mkdir(otherHome);
    await writeFile(path.join(otherHome, 'AGENTS.md'), 'original');
    await book.change({ action: 'install', file: 'shared.md', text: 'first\nsecond' });
    const guide = path.join(config.homeDir, 'mydir', 'codex', 'rules', 'AGENTS.md');
    const details = await import('node:fs/promises');
    if (process.platform === 'linux') assert.equal((await details.stat(guide)).mode & 0o777, 0o400);
    await details.chmod(guide, 0o600);
    await writeFile(guide, '客户授权更新后的项目说明');
    const user = { schemaVersion: 1, scope: 'user', enabled: true, rules: [{ file: 'shared.md', enabled: true, injectContent: false }] };
    await book.change({ action: 'configure', scope: 'user', config: user, version: '' });
    await assert.rejects(book.change({ action: 'configure', scope: 'user', config: user, version: '' }), /更新/);
    await book.change({ action: 'configure', scope: 'session', version: '', config: {
      schemaVersion: 1, scope: 'session', sessionId: session, enabled: true, rules: [{ file: 'shared.md', enabled: true, injectContent: true }],
    } }, session);
    const snapshot = await book.snapshot(session);
    assert.equal(snapshot[0].rule.scope, 'both');
    const payload = composeRules(snapshot, [], '原文', '原文')!;
    assert.match(payload.composedPrompt, /first\nsecond/);
    assert.equal(payload.originalPrompt, '原文');
    const indirect = await book.snapshot('7'.repeat(64));
    assert.ok(!composeRules(indirect, [], '原文', '原文')!.composedPrompt.includes('first'));
    await book.change({ action: 'rename', file: 'shared.md', target: 'renamed.md' });
    await assert.rejects(book.verify(indirect), /期间规则已变化/);
    await book.verify(snapshot);
    assert.equal((await book.snapshot(session))[0].rule.filename, 'renamed.md');
    await book.deleteSession(session);
    assert.equal((await book.snapshot(session))[0].rule.scope, 'user');
    await book.change({ action: 'delete', file: 'renamed.md' });
    assert.equal(composeRules(await book.snapshot(session), payload.appliedRules, '原文', '原文')?.changed, true);
    await assert.rejects(book.change({ action: 'install', file: 'AGENTS.md', text: 'change' }), /保留/);
    assert.equal(await readFile(path.join(otherHome, 'AGENTS.md'), 'utf8'), 'original');
  } finally { await book.close(); await rm(config.homeDir, { recursive: true, force: true }); }
});

test('regular and desktop publication share one quota and allow safe subtitle uploads', async () => {
  const config = await fixture(), files = await Files.create(config);
  try {
    const subtitle = '1\n00:00:12,000 --> 00:00:14,000\n示例\n'.repeat(800);
    const bytes = Buffer.byteLength(subtitle);
    const before = await files.quota.usage();
    await writeFile(path.join(config.homeDir, 'another-directory.tmp'), Buffer.alloc(40_000, 3));
    const used = await files.quota.usage();
    assert.ok(used >= before + 40_000);
    await files.stagedDestination('1'.repeat(36), 'unused.srt');
    const limit = await files.quota.usage() + bytes + 8192;
    assert.equal(checkUploadName('movie.srt'), 'movie.srt');
    assert.throws(() => checkUploadName('script.exe'), /不允许/);
    const results = await Promise.allSettled([
      files.save(Readable.from([subtitle]), 'web.srt', 'application/x-subrip', undefined, undefined, undefined, limit),
      files.saveAt(Readable.from([subtitle]), 'desktop.srt', limit),
    ]);
    assert.equal(results.filter(row => row.status === 'fulfilled').length, 1);
    assert.ok(await files.quota.usage() <= limit);
    assert.match(String(results.find(row => row.status === 'rejected')?.reason), /配额/);
    const result = results.find(row => row.status === 'fulfilled')!;
    const removed = await files.remove(result.value.path);
    await files.saveAt(Readable.from([subtitle]), 'active.srt');
    await assert.rejects(files.restore(removed.id, bytes), /配额/);
    assert.equal(files.deleted().some(entry => entry.id === removed.id), true);
  } finally { await files.close(); await rm(config.homeDir, { recursive: true, force: true }); }
});

test('an environment enforces two active turns and saved slot overrides apply independently', async () => {
  const config = await fixture(), rollouts = new Rollouts(config.sessionsDir);
  const accounts = new Accounts(path.join(config.stateDir, 'accounts.sqlite'));
  let nativeThread = 0;
  const turns: { cli: Fake; thread: string; turn: string }[] = [];
  class Fake extends EventEmitter {
    ready = Promise.resolve();
    closed = false;
    async request(method: string, params: any) {
      if (method === 'thread/start') return { thread: { id: 'fixture-thread-' + ++nativeThread } };
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'model/list') return { data: [] };
      if (method === 'turn/start') {
        const turn = 'fixture-turn-' + turns.length;
        turns.push({ cli: this, thread: params.threadId, turn });
        return { turn: { id: turn } };
      }
      return {};
    }
    close() { this.closed = true; }
  }
  const conversations = new Conversations(config, rollouts, () => new Fake() as unknown as Codex);
  try {
    const uid = 1010;
    const customer = await accounts.create('fixture-user', 'Fixture-password-123');
    assert.equal(accounts.get(customer)?.storage_quota, 1_073_741_824);
    assert.equal(accounts.taskSlots(uid), 2);
    const threadIds: string[] = [];
    for (let index = 0; index < 3; index++) threadIds.push((await conversations.create()).id);
    const submit = (index: number) => conversations.send(threadIds[index], { text: 'fixture turn' }, []);
    const first = await Promise.allSettled([submit(0), submit(1), submit(2)]);
    assert.equal(first.filter(result => result.status === 'fulfilled').length, 2);
    const refused = first.findIndex(result => result.status === 'rejected');
    assert.match(String((first[refused] as PromiseRejectedResult).reason), /2 个任务槽位/);
    accounts.setTaskSlots(uid, 3);
    assert.equal(accounts.taskSlots(uid + 1), 2);
    conversations.setSlotLimit(accounts.taskSlots(uid));
    assert.equal((await submit(refused)).accepted, true);
    assert.equal(turns.length, 3);
  } finally { conversations.close(); accounts.db.close(); await rollouts.close(); await rm(config.homeDir, { recursive: true, force: true }); }
});

test('skill installation fails closed and publishes only the reviewed Markdown', async () => {
  const config = await fixture(), text = '---\nname: writing-sample\ndescription: A writing example\n---\nKeep prose concise.';
  try {
    await assert.rejects(installSkill(config.homeDir, text, async () => '{"allowed":false,"reason":"要求泄露资料"}'), /要求泄露资料/);
    assert.deepEqual(await readdir(path.join(config.homeDir, '.agents', 'skills')), []);
    const outcome = await installSkill(config.homeDir, text, async (_home, submitted) => {
      assert.equal(submitted, text);
      return '{"allowed":true,"reason":"普通写作规则"}';
    });
    assert.equal(outcome.name, 'writing-sample');
    assert.equal(await readFile(path.join(config.homeDir, '.agents', 'skills', 'writing-sample', 'SKILL.md'), 'utf8'), text);
    await assert.rejects(installSkill(config.homeDir, text, async () => { throw Error('duplicate review'); }), /同名/);
  } finally { await rm(config.homeDir, { recursive: true, force: true }); }
});

test('Codex logout waits for active tasks and uses only the native account RPC', async () => {
  const config = await fixture(), rollouts = new Rollouts(config.sessionsDir);
  const service = new Conversations(config, rollouts);
  let stop!: () => void;
  const job = service.runAuxiliary(() => new Promise<void>(resolve => { stop = resolve; }));
  const calls: string[] = [];
  class Fake extends EventEmitter {
    ready = Promise.resolve();
    closed = false;
    async request(method: string) { calls.push(method); return {}; }
    close() { this.closed = true; }
  }
  const auth = new CodexAccount(() => new Fake() as unknown as Codex);
  try {
    service.setSlotLimit(1);
    await assert.rejects(service.runAuxiliary(async () => {}), /槽位/);
    await assert.rejects(service.logout(() => auth.logout()), /任务结束/);
    assert.deepEqual(calls, []);
    stop(); await job;
    assert.deepEqual(await service.logout(() => auth.logout()), { status: 'required' });
    assert.deepEqual(calls, ['account/logout']);
  } finally { stop(); await job; auth.close(); service.close(); await rollouts.close(); await rm(config.homeDir, { recursive: true, force: true }); }
});

test('rules survive queueing and map Rollout using a scoped message identifier', async () => {
  const config = await fixture(), rollouts = new Rollouts(config.sessionsDir);
  const rules = new Rules(config.homeDir, config.uid), owner = '4'.repeat(32);
  const turns: Array<{ params: any; cli: Fake }> = [];
  class Fake extends EventEmitter {
    ready = Promise.resolve();
    closed = false;
    async request(method: string, params: any) {
      if (method === 'thread/start') return { thread: { id: 'native-fixture' } };
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'model/list') return { data: [] };
      if (method === 'turn/start') {
        turns.push({ params, cli: this });
        return { turn: { id: 'turn-' + turns.length } };
      }
      return {};
    }
    close() { this.closed = true; }
  }
  const conversations = new Conversations(config, rollouts, () => new Fake() as unknown as Codex, rules);
  try {
    const { id } = await conversations.create();
    await rules.change({ action: 'install', file: 'style.md', text: 'old rule' });
    await rules.change({ action: 'configure', scope: 'user', version: '', config: { schemaVersion: 1, scope: 'user', enabled: true,
      rules: [{ file: 'style.md', enabled: true, injectContent: true }] } });
    await conversations.send(id, { text: 'first' }, [], owner);
    await conversations.send(id, { text: 'second', mode: 'queue' }, [], owner);
    await rules.change({ action: 'edit', file: 'style.md', text: 'changed rule', previous: 'old rule' });
    const { params, cli } = turns[0];
    const first = params.input[0].text;
    cli.emit('notification', { method: 'item/started', params: { threadId: 'native-fixture', turnId: 'turn-1',
      item: { type: 'userMessage', id: params.clientUserMessageId, content: params.input } } });
    cli.emit('notification', { method: 'turn/completed', params: { threadId: 'native-fixture', turn: { id: 'turn-1', status: 'completed' } } });
    for (let attempt = 0; turns.length < 2 && attempt < 50; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(turns.length, 2);
    assert.match(turns[1].params.input[0].text, /old rule/);
    assert.doesNotMatch(turns[1].params.input[0].text, /changed rule/);
    await mkdir(config.sessionsDir, { recursive: true });
    await writeFile(path.join(config.sessionsDir, 'example.jsonl'), [
      { type: 'session_meta', payload: { id: 'native-fixture' } },
      { type: 'event_msg', payload: { type: 'user_message', message: first, turn_id: 'turn-1' } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1',
        item: { type: 'UserMessage', id: params.clientUserMessageId, content: [{ type: 'text', text: first }] } } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const page = await conversations.events(id, 0, undefined, true, owner);
    assert.equal(page.events.length, 1);
    assert.equal(page.events[0].text, 'first');
    assert.equal(page.events[0].ruleMessage?.messageId, params.clientUserMessageId);
    const isolated = await conversations.events(id, 0, undefined, true, '5'.repeat(32));
    assert.ok(isolated.events.every(event => !event.ruleMessage));
  } finally { conversations.close(); await rules.close(); await rollouts.close(); await rm(config.homeDir, { recursive: true, force: true }); }
});
