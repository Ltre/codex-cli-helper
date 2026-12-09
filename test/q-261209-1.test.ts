import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { localReferenceLink, mergeTranscript, type LiveTurn } from '../apps/web/src/conversation-content.js';
import { manager } from '../apps/server/manager.js';
import { worker } from '../apps/server/worker.js';

test('conversation file links keep a line number and omit the Linux absolute path', () => {
  const origin = 'https://client.example';
  const root = '/home/codex-user-alpha/mydir/codex/upload';
  const file = origin + '/home/codex-user-alpha/mydir/codex/workspace/src/index.html:123';
  const result = localReferenceLink(file, root, 'environment', origin);
  const url = new URL(result!, origin);
  assert.equal(url.pathname, '/api/files/reference');
  assert.equal(url.searchParams.get('source'), 'workspace');
  assert.equal(url.searchParams.get('path'), 'src/index.html');
  assert.equal(url.searchParams.get('line'), '123');
  assert.doesNotMatch(result!, /codex-user-alpha/);
  assert.equal(localReferenceLink(file.replace('client.example', 'outside.example'), root, 'environment', origin), undefined);
  assert.equal(localReferenceLink('~/mydir/codex/workspace/%2e%2e/.codex/auth.json', root, 'environment', origin), undefined);
});

test('image-only and mixed Web messages retain attachment previews when merged with history', () => {
  const turns: LiveTurn[] = [
    { busy: false, turnId: 'first', userItemId: 'img', userText: '', status: '', revision: 1, messages: [], progress: [], approvals: [],
      attachments: [{ path: 'image1.png', image: true }] },
    { busy: false, turnId: 'second', userItemId: 'mixed', userText: '第二张', status: '', revision: 2, messages: [], progress: [], approvals: [],
      attachments: [{ path: 'image2.png', image: true }, { path: 'reference.txt', image: false }] },
  ];
  const rows = mergeTranscript([
    { id: 'history1', itemId: 'img', turnId: 'first', role: 'user', text: '［图片］' },
    { id: 'history2', itemId: 'mixed', turnId: 'second', role: 'user', text: '第二张' },
  ], turns);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].attachments?.[0].path, 'image1.png');
  assert.equal(rows[1].text, '第二张');
  assert.deepEqual(rows[1].attachments, turns[1].attachments);
});

test('customer manager reports only allowed stages while the operation is running', async () => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const app = manager(async (_entry, _input, stage) => {
    stage?.('mounts'); stage?.('arbitrary helper text'); stage?.('owned 1/2'); started();
    await hold;
    return { code: 0, output: '{"uid":1001}' };
  });
  const key = '9745ab2d-a580-4d8a-bfe0-0fb024cfb28b';
  const running = app.inject({ method: 'POST', url: '/customers/scan', payload: { uid: 1001, progressId: key } }).then(result => result);
  try {
    await ready;
    const result = await app.inject({ url: '/customers/progress/' + key });
    assert.deepEqual(result.json(), { stages: ['started', 'mounts', 'owned 1/2'] });
    release();
    assert.equal((await running).statusCode, 200);
  } finally { release(); await app.close(); }
});

test('workspace previews read only the bound file tree and select the requested line', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'codex-preview-'));
  const workspace = path.join(home, 'mydir/codex/workspace');
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, 'report.html'), 'first\n<script>fixture</script>\nlast');
  await writeFile(path.join(workspace, '.env'), 'fixture-hidden');
  const app = await worker({ uid: process.getuid?.() ?? 1000, homeDir: home, socket: '', sessionsDir: path.join(home, 'sessions'),
    uploadDir: path.join(home, 'mydir/codex/upload'), trashDir: path.join(home, 'trash'), stateDir: path.join(home, 'state') });
  const headers = { 'x-codex-environment': 'a'.repeat(32) };
  try {
    const report = await app.inject({ url: '/files/reference?path=report.html&source=workspace&line=2', headers });
    assert.equal(report.statusCode, 200);
    assert.match(report.headers['content-type']!, /^application\/json/);
    assert.deepEqual(report.json(), { name: 'report.html', first: 1, line: 2, total: 3, lines: ['first', '<script>fixture</script>', 'last'] });
    assert.equal((await app.inject({ url: '/files/reference?path=.env&source=workspace', headers })).statusCode, 403);
    assert.equal((await app.inject({ url: '/files/reference?path=..%2Fsecret&source=workspace', headers })).statusCode, 400);
  } finally { await app.close(); await rm(home, { recursive: true, force: true }); }
});
