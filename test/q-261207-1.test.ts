import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { worker } from '../apps/server/worker.js';
import { mergeTranscript, replyImages, uploadDownloadLink, type LiveTurn } from '../apps/web/src/conversation-content.js';

test('Worker reopens legacy and Codex 0.174 paginated history and reads the log separately', { skip: (process.getuid?.() ?? 1000) < 1000 }, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'chat-history-'));
  const sessionsDir = path.join(home, 'sessions'), uploadDir = path.join(home, 'mydir/codex/upload');
  const config = { uid: process.getuid?.() ?? 1000, socket: '', homeDir: home, sessionsDir, uploadDir,
    trashDir: path.join(home, 'trash'), stateDir: path.join(home, 'data') };
  const record = (payload: object) => JSON.stringify({ type: 'event_msg', timestamp: '2026-12-06T00:00:00Z', payload }) + '\n';
  const item = (turn_id: string, id: string, type: string, text: string) =>
    record({ type: 'item_completed', turn_id, item: { id, type, content: [{ type: type === 'UserMessage' ? 'text' : 'Text', text }] } });
  const filename = path.join(sessionsDir, 'rollout.jsonl');
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kvygAAAAASUVORK5CYII=', 'base64');
  await mkdir(sessionsDir);
  await mkdir(path.join(uploadDir, '111'), { recursive: true });
  await writeFile(path.join(uploadDir, '111', '测试 #.png'), image);
  const generated = path.join(home, '.codex', 'generated_images', 'thread');
  await mkdir(generated, { recursive: true });
  await writeFile(path.join(generated, 'example.png'), image);
  await writeFile(path.join(generated, 'fake.png'), '<svg>alert</svg>');
  await writeFile(filename, record({ type: 'user_message', message: '旧问题' }) + record({ type: 'agent_message', message: '旧回答' }) +
    item('t1', 'u1', 'UserMessage', '重复问题') + item('t1', 'a1', 'AgentMessage', '回答一') +
    record({ type: 'item_completed', item: { id: 'private', type: 'Reasoning', raw_content: ['PRIVATE'] } }) +
    record({ type: 'item_completed', item: { id: 'command', type: 'CommandExecution', command: ['pwd'], aggregated_output: '/fixture', exit_code: 0 } }) +
    record({ type: 'item_completed', turn_id: 't2', item: { id: 'generated', type: 'ImageGeneration', saved_path: path.join(generated, 'example.png') } }) +
    item('t2', 'u2', 'UserMessage', '重复问题') + item('t2', 'a2', 'AgentMessage', '回答二'));
  const app = await worker(config);
  try {
    const list = (await app.inject('/sessions')).json();
    const base = '/sessions/' + list.sessions[0].id;
    const history = (await app.inject(base + '/events')).json();
    assert.deepEqual(history.events.map((message: any) => message.text), ['旧问题', '旧回答', '重复问题', '回答一', '重复问题', '回答二']);
    assert.deepEqual(history.events.slice(-2).map((message: any) => [message.turnId, message.itemId]), [['t2', 'u2'], ['t2', 'a2']]);
    const timeline = (await app.inject(base + '/events?timeline=1')).json();
    assert.equal(timeline.events.find((row: any) => row.itemId === 'generated').step.image, 'thread/example.png');
    assert.doesNotMatch(JSON.stringify(timeline), /fake\.png/);
    const preview = await app.inject('/files/preview?source=generated&path=thread%2Fexample.png');
    assert.equal(preview.statusCode, 200);
    assert.match(String(preview.headers['content-disposition']), /^inline/);
    assert.deepEqual(preview.rawPayload, image);
    assert.equal((await app.inject('/files/preview?source=generated&path=thread%2Ffake.png')).statusCode, 415);
    assert.equal((await app.inject('/files/preview?source=generated&path=..%2Foutside.png')).statusCode, 400);
    const put = { method: 'PUT' as const, url: '/files/content?path=111%2Ftransfer.txt', headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('desktop test') };
    assert.equal((await app.inject(put)).json().path, '111/transfer.txt');
    assert.equal((await app.inject(put)).statusCode, 409);
    assert.equal((await app.inject({ ...put, url: '/files/content?path=111%2Fempty.txt', payload: Buffer.alloc(0) })).statusCode, 200);
    const log = await app.inject(base + '/log');
    assert.match(log.json().text, /"pwd"\n退出码 0\n\/fixture/);
    assert.doesNotMatch(log.body + JSON.stringify(history), /PRIVATE/);
    await rename(filename, filename + '.old');
    await writeFile(filename, item('t1', 'u1', 'UserMessage', '历史替换后从头开始'.repeat(256)));
    const replacement = (await app.inject(base + '/events?' + new URLSearchParams({
      cursor: String(history.cursor), generation: history.generation,
    }))).json();
    assert.equal(replacement.reset, true);
    assert.equal(replacement.events[0].turnId, 't1');
    const linuxUploadRoot = '/home/fixture/mydir/codex/upload';
    const link = uploadDownloadLink('sandbox:' + linuxUploadRoot + '/111/' + encodeURIComponent('测试 #.png'), linuxUploadRoot, 'fixture')!;
    const download = await app.inject(link.replace('/api', ''));
    assert.equal(download.statusCode, 200);
    assert.match(download.headers['content-disposition'] as string, /^attachment/);
    assert.deepEqual(download.rawPayload, image);
    assert.equal((await app.inject('/files/download?path=111%2Fmissing.png')).statusCode, 404);
  } finally { await app.close(); await rm(home, { recursive: true, force: true }); }
});

test('the same turn orders operations between messages and attaches media to its last reply', () => {
  const item = { id: 'image', label: '生成图片', image: 'thread/example.png', imageSource: 'generated' as const, imageState: 'completed' as const, done: true, order: 2 };
  const turn: LiveTurn = { turnId: 'one', userItemId: 'u', userText: '问题', status: '已完成', revision: 3, busy: false, approvals: [], progress: [item],
    messages: [{ id: 'start', text: '开始', order: 1, done: true }, { id: 'end', text: '完成', order: 3, done: true }] };
  const result = mergeTranscript([], [turn]);
  assert.deepEqual(result.map(row => row.itemId), ['u', 'start', 'image', 'end']);
  assert.deepEqual(mergeTranscript([result[0], result[1], result[3], result[2]], [turn]).map(row => row.itemId), ['u', 'start', 'image', 'end']);
  assert.deepEqual(replyImages(result).get(result[3].id), [item]);
  assert.equal(replyImages(result, 'one').size, 0);
});

test('transcript retains earlier live messages and reconciles repeated text by item ID', () => {
  const turn1: LiveTurn = { userText: '问题', userItemId: 'u1', turnId: 't1', status: '已完成', busy: false, revision: 1, progress: [], approvals: [],
    messages: [{ id: 'a1', text: '回答一', done: true }] };
  const turn2 = { ...turn1, userItemId: 'u2', turnId: 't2', busy: true, revision: 2, messages: [{ id: 'a2', text: '回答二', done: false }] };
  const firstQuestion = { id: 'stored-u1', role: 'user' as const, turnId: 't1', itemId: 'u1', text: '问题' };
  const secondQuestion = { ...firstQuestion, id: 'stored-u2', turnId: 't2', itemId: 'u2' };
  const messages = mergeTranscript([firstQuestion, secondQuestion], [turn1, turn2]);
  assert.deepEqual(messages.map(message => message.text), ['问题', '回答一', '问题', '回答二']);
  assert.deepEqual(messages.filter(message => message.role === 'user').map(message => message.id), ['stored-u1', 'stored-u2']);
});

test('history replaces a stale receipt and preserves a real identical follow-up in the same turn', () => {
  const user = { role: 'user' as const, turnId: 't1', text: '重复问题' };
  const first = { ...user, id: 'history-first', itemId: 'native-first', time: '2026-12-09T18:55:36.000Z' };
  const followup = { ...user, id: 'history-second', itemId: 'native-second', time: '2026-12-09T18:55:37.000Z' };
  const turn: LiveTurn = { userText: user.text, userItemId: 'receipt-id', turnId: user.turnId,
    busy: false, status: '已完成', revision: 3, progress: [], approvals: [], messages: [],
    followups: [{ id: first.itemId, text: user.text, order: 1 }, { id: followup.itemId, text: user.text, order: 2 }] };
  const identity = ({ id, time }: { id: string; time?: string }) => [id, time];
  assert.deepEqual(mergeTranscript([first, followup], [turn]).map(identity), [first, followup].map(identity));
  assert.deepEqual(mergeTranscript([first, followup], [{ ...turn, nativeUserItems: true, userItemId: first.itemId, followups: turn.followups?.slice(1) }]).map(identity), [first, followup].map(identity));
  const pending = { ...turn, nativeUserItems: true as const, userItemId: undefined, followups: undefined };
  assert.equal(mergeTranscript([], [pending]).length, 1);
  assert.deepEqual(mergeTranscript([first], [pending]).map(identity), [identity(first)]);
});

test('chat file links resolve within the bound upload root and keep external URLs untouched', () => {
  const root = '/home/alice/mydir/codex/upload';
  const result = '/api/files/download?path=111%2Fexample.png&environment=active';
  for (const href of [root + '/111/example.png', 'file://' + root + '/111/example.png', '~/mydir/codex/upload/111/example.png',
    '/api/files/download?path=111%2Fexample.png&environment=other',
    '/api/files/download?path=' + encodeURIComponent(root + '/111/example.png')]) {
    assert.equal(uploadDownloadLink(href, root, 'active'), result);
  }
  for (const href of [root + '/../outside.png', root + '/%2e%2e/outside.png', root + '-other/a.png', '/home/other/mydir/codex/upload/a.png',
    'https://example.com/api/files/download?path=111/example.png', '/api/files/download?path=/etc/passwd', 'javascript:alert(1)']) {
    assert.equal(uploadDownloadLink(href, root, 'active'), undefined);
  }
});
