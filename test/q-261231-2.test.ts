import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { worker } from '../apps/server/worker.js';

test('产物目录保存在会话上，递归清单、唤醒、版本检查及目录清除经过 Worker 路由', async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'session-artifacts-')));
  const config = { uid: process.getuid?.() ?? 1000, socket: '', homeDir: home, sessionsDir: path.join(home, 'sessions'),
    uploadDir: path.join(home, 'upload'), trashDir: path.join(home, 'trash'), stateDir: path.join(home, 'state') };
  const owner = 'a'.repeat(32), id = createHash('sha256').update('fixture.jsonl').digest('hex');
  const headers = { 'x-codex-environment': owner };
  const service = await worker(config);
  const route = '/session-artifacts/' + id;
  const read = (url: string) => service.inject({ url, headers });
  const select = (path: string | null, expected: string | null) => service.inject({ method: 'PUT',
    url: '/sessions/' + id + '/output-directory', headers, payload: { path, expected } });
  try {
    const created = '2026-12-30T23:30:00.123Z';
    await mkdir(config.sessionsDir, { recursive: true });
    await writeFile(path.join(config.sessionsDir, 'fixture.jsonl'), JSON.stringify({ type: 'session_meta', timestamp: created,
      payload: { id: 'artifact-native-session', timestamp: created } }) + '\n');
    const tree = path.join(config.uploadDir, 'products');
    await mkdir(path.join(tree, 'a', 'b', 'empty'), { recursive: true });
    await mkdir(path.join(config.uploadDir, 'next'));
    const file = path.join(tree, 'a', 'b', 'picture.png');
    await writeFile(file, 'artifact fixture');
    await writeFile(path.join(tree, '.upload-temporary'), 'hidden');
    const set = await select('products', null);
    assert.equal(set.statusCode, 200, set.body);
    assert.equal((await read('/sessions/' + id + '/preferences')).json().baseOutputDir, 'products');
    assert.equal((await read('/sessions')).json().sessions.find((row: any) => row.id === id).baseOutputDir, 'products');
    const first = await read(route + '/manifest');
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().created, created);
    assert.deepEqual(first.json().entries.map((entry: any) => entry.path).sort(), ['a', 'a/b', 'a/b/empty', 'a/b/picture.png']);
    await delay(1600);
    const saved = (await read(route + '/manifest')).json().entries.find((entry: any) => entry.path.endsWith('picture.png'));
    assert.equal(saved.sha256, createHash('sha256').update('artifact fixture').digest('hex'));
    const params = new URLSearchParams({ directory: 'products', path: saved.path, expected: saved.version });
    assert.equal((await read(route + '/file?' + params)).body, 'artifact fixture');
    assert.equal((await read(route + '/file?' + params + '&verify=1')).json().ok, true);
    const disallowed = new URLSearchParams(params);
    disallowed.set('path', '../unrelated');
    assert.equal((await read(route + '/file?' + disallowed)).statusCode, 400);
    const unrelated = { 'x-codex-environment': 'b'.repeat(32) };
    assert.equal((await service.inject({ url: route + '/manifest', headers: unrelated })).statusCode, 404);
    assert.deepEqual((await service.inject({ url: '/session-artifacts', headers: unrelated })).json().sessions, []);
    const before = (await read('/session-artifacts')).json();
    const changes = read('/session-artifacts?after=' + before.revision);
    await rename(file, path.join(tree, 'a', 'b', 'renamed.png'));
    const after = (await changes).json();
    assert.notEqual(after.sessions[0].revision, before.sessions[0].revision);
    assert.equal((await read(route + '/file?' + params + '&verify=1')).statusCode, 409);
    assert.equal((await select('next', 'wrong')).statusCode, 409);
    assert.equal((await select('next', 'products')).statusCode, 200);
    assert.equal((await read(route + '/file?' + params)).statusCode, 409);
    assert.equal((await select(null, 'next')).statusCode, 200);
    assert.deepEqual((await read('/session-artifacts')).json().sessions, []);
    assert.equal((await read('/sessions/' + id + '/preferences')).json().baseOutputDir, null);
  } finally {
    await service.close();
    await rm(home, { recursive: true, force: true });
  }
});
