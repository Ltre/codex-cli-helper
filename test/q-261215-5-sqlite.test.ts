import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { SqliteBackupArchive } from '../apps/server/sqlite-maintenance.js';
import { worker } from '../apps/server/worker.js';

test('only a durable off-HOME SQLite backup permits reclaiming space, and committed WAL rows survive', async () => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'codex-db-maintenance-test-'));
  const homeDir = path.join(root, 'home'), sessionsDir = path.join(homeDir, '.codex', 'sessions');
  const uploadDir = path.join(homeDir, 'upload'), trashDir = path.join(homeDir, 'trash'), stateDir = path.join(homeDir, 'state');
  const name = 'logs_2.sqlite', original = path.join(homeDir, '.codex', name);
  const archive = new SqliteBackupArchive(path.join(root, 'gateway'));
  const uid = process.getuid?.() ?? 1000;
  const owner = 'a'.repeat(32), headers = { 'x-codex-environment': owner };
  for (const directory of [sessionsDir, uploadDir, trashDir, stateDir]) await mkdir(directory, { recursive: true, mode: 0o700 });
  // Simulate a previous Codex process that exited with committed state in its WAL.
  const producer = spawnSync(process.execPath, ['--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE logs(id INTEGER PRIMARY KEY, body TEXT);');
    db.exec("INSERT INTO logs VALUES(1,'retained'); INSERT INTO logs VALUES(2,hex(zeroblob(524288))); DELETE FROM logs WHERE id=2;");
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec("INSERT INTO logs VALUES(3,'committed to WAL')");
    process.kill(process.pid, 'SIGKILL');`, original], { windowsHide: true });
  assert.ifError(producer.error);
  if (process.platform === 'win32') assert.notEqual(producer.status, 0);
  else assert.equal(producer.signal, 'SIGKILL', producer.stderr?.toString());
  const originalSize = (await lstat(original)).size;
  assert.ok((await lstat(original + '-wal')).size > 0);
  const app = await worker({ uid, socket: 'unused', homeDir, sessionsDir, uploadDir, trashDir, stateDir });
  const route = '/internal/home-storage/database';
  const prepare = (id: string) => app.inject({ method: 'POST', url: route, headers, payload: { id, name, confirmation: '确认回收' } });
  const finish = (id: string, key: unknown, archived: boolean) => app.inject({ method: 'POST', url: route + '/' + id + '/finish',
    headers, payload: { key, archived } });
  const retain = (id: string, backup: Awaited<ReturnType<typeof prepare>>, digest = backup.headers['x-codex-backup-sha256']) =>
    archive.save(uid, id, name, Readable.from([backup.rawPayload]), Number(backup.headers['content-length']), digest);
  try {
    const failed = randomUUID(), incomplete = await prepare(failed);
    assert.equal(incomplete.statusCode, 200, incomplete.body);
    assert.equal(incomplete.headers['content-type'], 'application/octet-stream');
    assert.equal((await finish(failed, randomUUID(), true)).statusCode, 409);
    await assert.rejects(retain(failed, incomplete, '0'.repeat(64)), /备份不完整/);
    assert.equal((await finish(failed, incomplete.headers['x-codex-backup-key'], false)).statusCode, 409);
    assert.equal((await lstat(original)).size, originalSize);
    assert.deepEqual(await readdir(archive.directory), []);

    const accepted = randomUUID(), backup = await prepare(accepted);
    assert.equal(backup.statusCode, 200, backup.body);
    assert.equal((await app.inject({ url: '/health' })).statusCode, 200);
    await retain(accepted, backup);
    assert.equal((await lstat(original)).size, originalSize);
    const result = await finish(accepted, backup.headers['x-codex-backup-key'], true);
    assert.equal(result.statusCode, 200, result.body);
    assert.ok(result.json().after < result.json().before);
    await assert.rejects(access(path.join(stateDir, 'sqlite-maintenance')), { code: 'ENOENT' });
    const files = await readdir(archive.directory);
    assert.deepEqual(files, [uid + '-' + accepted + '-' + name]);
    if (process.platform === 'linux') {
      assert.equal((await lstat(archive.directory)).mode & 0o077, 0);
      assert.equal((await lstat(path.join(archive.directory, files[0]))).mode & 0o077, 0);
    }
    for (const file of [original, path.join(archive.directory, files[0])]) {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        assert.equal(db.prepare('PRAGMA quick_check(1)').get()?.quick_check, 'ok');
        assert.deepEqual(db.prepare('SELECT body FROM logs ORDER BY id').all().map(row => row.body), ['retained', 'committed to WAL']);
      } finally { db.close(); }
    }
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
