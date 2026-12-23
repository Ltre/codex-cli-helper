import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { Rollouts } from '../apps/server/rollouts.js';
import { compressionSpec, ImageCompression } from '../apps/server/image-compression.js';
import { Files } from '../apps/server/files.js';
import { FileGuard } from '../apps/server/guard.js';
import { HomeStorage } from '../apps/server/home-storage.js';
import type { Conversations } from '../apps/server/conversations.js';
import { worker } from '../apps/server/worker.js';

test('historical image payload requires the exact completed native record and saved path', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-history-png-'));
  const rollouts = new Rollouts(root);
  const savedPath = '/home/fixture/test-output/from-pil-or-native.png';
  const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kvygAAAAASUVORK5CYII=', 'base64');
  const file = 'rollout-test.jsonl';
  try {
    const data = [
      { type: 'session_meta', payload: { id: 'test-thread' } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'test-turn',
        item: { id: 'test-item', type: 'Extension', kind: 'image_gen.generation', status: 'completed', savedPath, result: original.toString('base64') } } },
      { type: 'event_msg', payload: { type: 'agent_message', message: 'Done' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n';
    await writeFile(path.join(root, file), data);
    const id = createHash('sha256').update(file).digest('hex');
    const events = await rollouts.events(id, 0, undefined, true);
    const event = events.events.find(row => row.step?.image === savedPath);
    assert.ok(event, 'image event exists');
    assert.ok(!JSON.stringify(event).includes(original.toString('base64')), 'normal history does not carry the image blob');
    assert.deepEqual(await rollouts.generatedImage(event.id, savedPath), original);
    assert.equal(await rollouts.generatedImage(event.id, savedPath + '.different'), undefined);
    assert.equal(await rollouts.generatedImage(event.id.replace(/:\d+$/, ':0'), savedPath), undefined);
    assert.equal(await rollouts.generatedImage(event.id.replace(/^[a-f0-9]{64}:/, '0'.repeat(64) + ':'), savedPath), undefined);
  } finally {
    await rollouts.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('multi-image selection is constrained to one directory and preserves selection versions', () => {
  const version = '1'.repeat(64);
  const params = { path: '', scale: 50, quality: 90, selection: [{ path: 'first.png', version }, { path: 'album', version }] };
  assert.deepEqual(compressionSpec(params).selection, params.selection);
  assert.throws(() => compressionSpec({ ...params, selection: [{ path: '../other.png', version }] }));
  assert.throws(() => compressionSpec({ ...params, selection: [{ path: 'other/a.png', version }] }));
  assert.throws(() => compressionSpec({ ...params, selection: [params.selection[0], params.selection[0]] }));
});

test('preview serves the on-disk image first and uses the exact historical payload only on ENOENT', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'codex-history-preview-'));
  const sessions = path.join(home, 'sessions'), images = path.join(home, 'alternate-output'), filename = 'example.png';
  await Promise.all([mkdir(sessions), mkdir(images)]);
  const app = await worker({ uid: process.getuid?.() ?? 1000, homeDir: home, socket: '', sessionsDir: sessions,
    uploadDir: path.join(home, 'upload'), trashDir: path.join(home, 'trash'), stateDir: path.join(home, 'state'), generatedImagesDir: images });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kvygAAAAASUVORK5CYII=', 'base64');
  try {
    const file = 'recorded.jsonl', id = createHash('sha256').update(file).digest('hex');
    await writeFile(path.join(sessions, file), [
      { type: 'session_meta', payload: { id: 'test-run' } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'test-turn',
        item: { id: 'gen', type: 'Extension', kind: 'image_gen.generation', savedPath: path.join(images, filename),
          status: 'completed', result: png.toString('base64') } } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const events = await app.inject({ url: '/sessions/' + id + '/events?timeline=1' });
    assert.equal(events.statusCode, 200, events.body);
    const [{ step }] = events.json().events;
    assert.ok(step.imageHistory);
    const url = '/files/preview?' + new URLSearchParams({ source: 'generated', path: filename, imageHistory: step.imageHistory });
    const missing = await app.inject({ url });
    assert.equal(missing.statusCode, 200, missing.body);
    assert.equal(missing.headers['x-codex-preview-source'], 'history');
    assert.deepEqual(missing.rawPayload, png);
    assert.equal((await app.inject({ url: url.replace(filename, 'wrong.png') })).statusCode, 404);
    assert.equal((await app.inject({ url: url.replace('generated', 'upload') })).statusCode, 404);
    await writeFile(path.join(images, filename), 'on-disk replacement is not an image');
    assert.equal((await app.inject({ url })).statusCode, 415);
    await mkdir(path.join(home, 'mydir/codex/workspace/writing'), { recursive: true });
    await writeFile(path.join(home, 'mydir/codex/workspace/writing/cli.png'), png);
    assert.deepEqual((await app.inject({ url: '/files/preview?source=workspace&path=writing/cli.png' })).rawPayload, png);
    assert.equal((await app.inject({ url: '/files/preview?source=workspace&path=.secret.png' })).statusCode, 403);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('multi-selection copies one complete directory tree and leaves originals untouched', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'codex-multi-compression-')), upload = path.join(home, 'upload');
  const files = await Files.create({ uid: process.getuid?.() ?? 1000, homeDir: home, socket: '', sessionsDir: path.join(home, 'sessions'),
    uploadDir: upload, trashDir: path.join(home, 'trash'), stateDir: path.join(home, 'state') });
  const db = new DatabaseSync(':memory:'), engine = new ImageCompression(files, db);
  try {
    const nested = process.platform === 'linux';
    const inside = (name: string) => nested ? 'album/nested/' + name : name;
    if (nested) await mkdir(path.join(upload, 'album', 'nested'), { recursive: true });
    const png = await sharp({ create: { width: 16, height: 10, channels: 3, background: '#88ccff' } }).png().toBuffer();
    await Promise.all([writeFile(path.join(upload, 'top.png'), png), writeFile(path.join(upload, inside('photo.png')), png),
      writeFile(path.join(upload, inside('notes.txt')), 'preserved')]);
    const selection = (await files.list('')).map(({ path, version }) => ({ path, version }));
    const spec = compressionSpec({ path: '', scale: 50, quality: 90, selection });
    assert.deepEqual(await engine.quote(spec), { total: 2, directory: true });
    const id = randomUUID(), owner = 'a'.repeat(32);
    engine.start(owner, id, spec, 2, 1024 ** 3);
    for (let i = 0; i < 100 && engine.status(owner, id).state === 'running'; i++) await delay(20);
    const result = engine.status(owner, id);
    assert.equal(result.state, 'done', result.error ?? '');
    assert.match(result.destination!, /^压图\(多选\)-\d{14}$/);
    assert.equal(result.done, 2);
    for (const relative of ['top.jpg', inside('photo.jpg')])
      assert.equal((await sharp(path.join(upload, result.destination!, relative)).metadata()).width, 8);
    assert.equal(await readFile(path.join(upload, result.destination!, inside('notes.txt')), 'utf8'), 'preserved');
    assert.deepEqual(await readFile(path.join(upload, 'top.png')), png);
    assert.deepEqual(await readFile(path.join(upload, inside('photo.png'))), png);
  } finally {
    await engine.close(); db.close(); await files.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('HOME scan counts disappearing WAL sidecars as changed and preserves a stable rescan', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'codex-home-wal-')), stateDir = path.join(home, 'state');
  const sidecars = ['.codex/thread_history_1.sqlite-wal', '.codex/thread_history_1.sqlite-shm'];
  await mkdir(path.join(home, '.codex'));
  await Promise.all(sidecars.map(file => writeFile(path.join(home, file), 'synthetic sidecar')));
  const guard = await new FileGuard(home).init(), db = new DatabaseSync(':memory:');
  const original = guard.parent.bind(guard);
  const seen = new Set<string>();
  guard.parent = async (relative, action, allowRoot) => {
    if (sidecars.includes(relative) && !seen.has(relative)) {
      seen.add(relative);
      await rm(path.join(home, relative));
    }
    return original(relative, action, allowRoot);
  };
  const homeStorage = new HomeStorage({ uid: process.getuid?.() ?? 1000, socket: '', homeDir: home, stateDir,
    sessionsDir: path.join(home, 'sessions'), uploadDir: path.join(home, 'upload'), trashDir: path.join(home, 'trash') }, guard,
  { storageSessions: async () => [] } as unknown as Conversations, { deleted: () => [] } as unknown as Files, db, async () => false);
  try {
    const first = await homeStorage.scan();
    assert.equal(first.skipped.changed, 2);
    assert.equal(first.skipped.inaccessible, 0);
    const next = await homeStorage.scan();
    assert.equal(next.skipped.changed, 0);
    assert.deepEqual(await homeStorage.quotaUsage(), { allocated: next.size.allocated, complete: true });
  } finally {
    await guard.close(); db.close();
    await rm(home, { recursive: true, force: true });
  }
});
