import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { FileGuard } from '../apps/server/guard.js';
import { GeneratedImages } from '../apps/server/generated-images.js';

const owner = 'a'.repeat(32);
const thread = '01a270a2-b181-79a3-ad10-871324549ff0';
const other = '01a270b1-0799-71b1-9190-d902e605e6a1';
const meta = (id: string) => ({ timestamp: '2026-12-16T00:00:00Z', type: 'session_meta', payload: { id, cli_version: '0.174.0' } });
const nativeImage = (savedPath: string) => ({ type: 'event_msg', payload: { type: 'item_completed', item: {
  id: 'native-item', type: 'Extension', kind: 'image_gen.generation', status: 'completed', failure: null, savedPath,
} } });
const mention = (text: string) => ({ type: 'response_item', payload: { type: 'custom_tool_call_output', output: text } });
const log = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-image-cleanup-'));
  const nativeDirectory = path.join(root, '.codex', 'generated_images', thread);
  const uploadDirectory = path.join(root, 'upload'), sessions = path.join(root, '.codex', 'sessions');
  const archives = path.join(root, '.codex', 'archived_sessions');
  for (const directory of [nativeDirectory, uploadDirectory, sessions, archives]) await mkdir(directory, { recursive: true });
  const home = await new FileGuard(root).init(), upload = await new FileGuard(uploadDirectory).init();
  const db = new DatabaseSync(':memory:'), deleted = new Set<string>();
  const web: string[] = [];
  const images = new GeneratedImages(db, home, upload, process.getuid?.() ?? 0, id => id === owner ? deleted : new Set(), () => web);
  const filename = 'exec-' + randomUUID() + '.png', image = path.join(nativeDirectory, filename);
  const exportPath = path.join(uploadDirectory, '成品.png'), rollout = path.join(sessions, 'rollout.jsonl');
  const real = process.env.CODEX_TEST_GENERATED_IMAGE;
  if (real) await copyFile(real, image);
  else await writeFile(image, Buffer.from('example image bytes'));
  await copyFile(image, exportPath);
  await writeFile(rollout, log(meta(thread), nativeImage(image)));
  return { images, filename, root, image, exportPath, rollout, archives, deleted, web,
    async remove() { db.close(); await upload.close(); await home.close(); await rm(root, { recursive: true, force: true }); } };
}

test('requires native ownership, completed thread deletion and a still-identical independent export', async () => {
  const f = await fixture();
  try {
    const before = (await f.images.scan(owner)).entries[0];
    assert.equal(before.origin, thread);
    assert.equal(before.duplicate, '成品.png');
    assert.equal(before.selectable, false);
    assert.throws(() => f.images.prepare(owner, [before.id]), /尚未通过/);
    await f.images.rememberBeforeDelete(new Set([thread]));
    await unlink(f.rollout);
    f.deleted.add(thread);
    const eligible = (await f.images.scan(owner)).entries[0];
    assert.equal(eligible.selectable, true);
    const planned = f.images.prepare(owner, [eligible.id]);
    await assert.rejects(f.images.clean(other, planned.id, async () => false, () => {}), /失效/);
    await writeFile(f.exportPath, Buffer.from('changed image bytes'));
    const stale: string[] = [];
    await f.images.clean(owner, planned.id, async () => false, row => stale.push(row.status));
    assert.deepEqual(stale, ['跳过']);
    await access(f.image);
    await copyFile(f.image, f.exportPath);
    const next = (await f.images.scan(owner)).entries[0];
    const accepted = f.images.prepare(owner, [next.id]);
    const result: string[] = [], bytes = await readFile(f.exportPath);
    await f.images.clean(owner, accepted.id, async () => false, row => result.push(row.status));
    assert.deepEqual(result, ['完成']);
    await assert.rejects(access(f.image), { code: 'ENOENT' });
    assert.deepEqual(await readFile(f.exportPath), bytes);
  } finally { await f.remove(); }
});

test('retains shared references in compressed archives, native SQLite and Web snapshots', async () => {
  const f = await fixture();
  try {
    await f.images.rememberBeforeDelete(new Set([thread]));
    await unlink(f.rollout);
    f.deleted.add(thread);
    const archive = path.join(f.archives, 'retained.jsonl.zst');
    await writeFile(archive, zstdCompressSync(Buffer.from(log(meta(other), mention('look at ' + f.filename.replace('exec-', '%65xec-'))))));
    assert.equal((await f.images.scan(owner)).entries[0].selectable, false);
    await unlink(archive);
    const history = new DatabaseSync(path.join(f.root, '.codex', 'thread_history_1.sqlite'));
    history.exec('PRAGMA journal_mode=WAL; CREATE TABLE thread_items(thread_id TEXT,item_json TEXT); CREATE TABLE thread_realtime_items(thread_id TEXT,item_json TEXT);' +
      'CREATE TABLE thread_turns(thread_id TEXT,error_json TEXT); CREATE TABLE thread_history_projection_state(thread_id TEXT);');
    history.prepare('INSERT INTO thread_items VALUES(?,?)').run(other, JSON.stringify({ path: f.filename }));
    assert.equal((await f.images.scan(owner)).entries[0].selectable, false);
    history.exec('DELETE FROM thread_items');
    history.close();
    f.web.push(JSON.stringify({ image: thread + '/' + f.filename, imageSource: 'generated' }));
    assert.equal((await f.images.scan(owner)).entries[0].selectable, false);
    f.web.length = 0;
    const candidate = (await f.images.scan(owner)).entries[0];
    assert.equal(candidate.selectable, true);
    const plan = f.images.prepare(owner, [candidate.id]);
    const invalid = new DatabaseSync(path.join(f.root, '.codex', 'thread_history_1.sqlite'));
    invalid.exec('DROP TABLE thread_items');
    invalid.close();
    await assert.rejects(f.images.clean(owner, plan.id, async () => false, () => {}), /索引未能完整扫描/);
    await access(f.image);
    const restored = new DatabaseSync(path.join(f.root, '.codex', 'thread_history_1.sqlite'));
    restored.exec('CREATE TABLE thread_items(thread_id TEXT,item_json TEXT);');
    restored.close();
    const rescanned = (await f.images.scan(owner)).entries[0];
    const approved = f.images.prepare(owner, [rescanned.id]);
    await assert.rejects(f.images.clean(owner, approved.id, async () => true, () => {}), /活动终端或 Codex/);
    await access(f.image);
  } finally { await f.remove(); }
});

test('incomplete reference coverage and unknown provenance preserve images', async () => {
  const f = await fixture();
  try {
    await unlink(f.rollout);
    f.deleted.add(thread);
    assert.equal((await f.images.scan(owner)).entries[0].selectable, false);
    await writeFile(f.rollout, log(meta(thread), nativeImage(f.image)) + '{"type":');
    await assert.rejects(f.images.scan(owner), /写入未完成/);
    await writeFile(f.rollout, log(meta(thread), nativeImage(f.image), { type: 'message' }).replace('{"type":"message"}', '{"type":bad}'));
    await assert.rejects(f.images.scan(owner), /无法解析/);
    await access(f.image);
  } finally { await f.remove(); }
});

test('Linux link protection never walks a symlink for an export or archived session', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    await f.images.rememberBeforeDelete(new Set([thread]));
    await unlink(f.rollout);
    f.deleted.add(thread);
    await unlink(f.exportPath);
    await symlink(f.image, f.exportPath);
    assert.equal((await f.images.scan(owner)).entries[0].selectable, false);
    await symlink(f.image, path.join(f.archives, 'outside.jsonl'));
    await assert.rejects(f.images.scan(owner), /包含链接/);
    assert.deepEqual(await readdir(path.dirname(f.image)), [f.filename]);
  } finally { await f.remove(); }
});
