import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Files } from '../apps/server/files.js';
import { FileGuard } from '../apps/server/guard.js';
import { WorkerBackupSources } from '../apps/server/backup-sources.js';

async function fixture() {
  const homeDir = await mkdtemp(path.join(tmpdir(), 'codex-q261220-1-'));
  const config = {
    homeDir,
    uid: process.getuid?.() ?? 1000,
    socket: '',
    sessionsDir: path.join(homeDir, '.codex', 'sessions'),
    uploadDir: path.join(homeDir, 'upload'),
    trashDir: path.join(homeDir, 'trash'),
    stateDir: path.join(homeDir, 'state'),
  };
  await mkdir(config.sessionsDir, { recursive: true });
  await mkdir(config.stateDir, { recursive: true });
  const files = await Files.create(config);
  return { config, files };
}

test('trash supports restoring empty and nested directories with full contents', async t => {
  const { config, files } = await fixture();
  t.after(async () => { await files.close(); await rm(config.homeDir, { recursive: true, force: true }); });

  await mkdir(path.join(config.uploadDir, 'empty-dir'), { recursive: true });
  const emptyRemoved = await files.remove('empty-dir');
  assert.equal(files.deleted().some(entry => entry.id === emptyRemoved.id), true);
  assert.deepEqual(await files.restore(emptyRemoved.id, 1), { ok: true });
  assert.equal(files.deleted().some(entry => entry.id === emptyRemoved.id), false);
  assert.equal((await files.list('')).some(entry => entry.name === 'empty-dir' && entry.directory), true);

  const nested = path.join(config.uploadDir, 'project', 'sub');
  await mkdir(nested, { recursive: true });
  await writeFile(path.join(config.uploadDir, 'project', 'top.txt'), 'hello top');
  await writeFile(path.join(nested, 'deep.txt'), 'hello deep');
  const removed = await files.remove('project');
  assert.equal((await files.list('')).some(entry => entry.name === 'project'), false);
  assert.deepEqual(await files.restore(removed.id), { ok: true });
  assert.equal(files.deleted().length, 0);
  assert.equal(await readFile(path.join(config.uploadDir, 'project', 'top.txt'), 'utf8'), 'hello top');
  assert.equal(await readFile(path.join(config.uploadDir, 'project', 'sub', 'deep.txt'), 'utf8'), 'hello deep');
});

test('trash directory restore preserves trash entry on conflict, missing parent, and quota overflow', async t => {
  const { config, files } = await fixture();
  t.after(async () => { await files.close(); await rm(config.homeDir, { recursive: true, force: true }); });

  await mkdir(path.join(config.uploadDir, 'dup'), { recursive: true });
  await writeFile(path.join(config.uploadDir, 'dup', 'a.txt'), '1234567890');
  const dupRemoved = await files.remove('dup');

  // Target exists as directory
  await mkdir(path.join(config.uploadDir, 'dup'), { recursive: true });
  await assert.rejects(files.restore(dupRemoved.id), /已存在同名/);
  assert.equal(files.deleted().some(entry => entry.id === dupRemoved.id), true);

  // Target exists as file
  await rm(path.join(config.uploadDir, 'dup'), { recursive: true, force: true });
  await writeFile(path.join(config.uploadDir, 'dup'), 'conflict');
  await assert.rejects(files.restore(dupRemoved.id), /已存在同名/);
  assert.equal(files.deleted().some(entry => entry.id === dupRemoved.id), true);
  await rm(path.join(config.uploadDir, 'dup'));

  // Quota exceeded
  await assert.rejects(files.restore(dupRemoved.id, 5), /配额/);
  assert.equal(files.deleted().some(entry => entry.id === dupRemoved.id), true);

  // Missing parent directory
  await mkdir(path.join(config.uploadDir, 'parent', 'child'), { recursive: true });
  await writeFile(path.join(config.uploadDir, 'parent', 'child', 'item.txt'), 'nested');
  const childRemoved = await files.remove('parent/child');
  await files.remove('parent');
  await assert.rejects(files.restore(childRemoved.id), /上级目录/);
  assert.equal(files.deleted().some(entry => entry.id === childRemoved.id), true);
});

test('trash directory restore invalidates concurrent backup inventory', async t => {
  const { config, files } = await fixture();
  const guard = await new FileGuard(config.homeDir).init();
  for (const name of ['conversations.sqlite', 'client-activity.sqlite']) {
    new DatabaseSync(path.join(config.stateDir, name)).close();
  }
  const sources = new WorkerBackupSources(config, guard, () => files.trashBackupRevision());
  t.after(async () => {
    await sources.close();
    await guard.close();
    await files.close();
    await rm(config.homeDir, { recursive: true, force: true });
  });

  await mkdir(path.join(config.uploadDir, 'backup-dir'), { recursive: true });
  await writeFile(path.join(config.uploadDir, 'backup-dir', 'note.txt'), 'track me');
  const removed = await files.remove('backup-dir');

  await assert.rejects(async () => {
    for await (const item of sources.inventory('d'.repeat(32))) {
      if (item.path === 'state/files.sqlite') await files.restore(removed.id);
    }
  }, /回收站已变化/);
  assert.equal(await readFile(path.join(config.uploadDir, 'backup-dir', 'note.txt'), 'utf8'), 'track me');
  assert.equal(files.deleted().length, 0);
});

test('trash directory restore rejects directories containing symlinks', async t => {
  const { config, files } = await fixture();
  t.after(async () => { await files.close(); await rm(config.homeDir, { recursive: true, force: true }); });

  const outside = path.join(config.homeDir, 'outside.txt');
  await writeFile(outside, 'secret');
  const dir = path.join(config.uploadDir, 'with-link');
  await mkdir(dir, { recursive: true });
  try {
    await symlink(outside, path.join(dir, 'escape.txt'));
  } catch (error: any) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      t.skip('symlink creation not permitted in this environment');
      return;
    }
    throw error;
  }
  const removed = await files.remove('with-link');
  await assert.rejects(files.restore(removed.id), /链接/);
  assert.equal(files.deleted().some(entry => entry.id === removed.id), true);
});
