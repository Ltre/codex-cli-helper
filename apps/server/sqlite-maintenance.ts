import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, lstat, mkdtemp, open, readdir, realpath, rm, statfs, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { privateDirectory, requireValue } from './common.js';

const run = promisify(execFile);
export const nativeDatabases = ['thread_history_1.sqlite', 'logs_2.sqlite', 'state_5.sqlite'] as const;
export const sqliteArchiveTimeout = 30_000;
const archiveLimit = 8 * 1024 ** 3;
export type NativeDatabase = (typeof nativeDatabases)[number];
export function isNativeDatabase(name: unknown): name is NativeDatabase {
  return nativeDatabases.some(database => database === name);
}

async function fileStats(file: string, uid: number, optional = false) {
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (!optional || error.code !== 'ENOENT') throw error;
  });
  if (stat) requireValue(stat.isFile() && (!process.getuid || stat.uid === uid) && stat.nlink === 1 && await realpath(file) === file,
    '数据库文件身份无法确认', 409);
  return stat;
}

async function databaseStats(file: string, uid: number) {
  const main = (await fileStats(file, uid))!;
  const wal = await fileStats(file + '-wal', uid, true), shm = await fileStats(file + '-shm', uid, true);
  const fileVersion = (stat: typeof wal) => stat ? [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':') : '';
  const bytes = [main, wal, shm].reduce((total, stat) => total + (stat ? process.platform === 'win32' ? stat.size : stat.blocks * 512 : 0), 0);
  return { version: JSON.stringify([fileVersion(main), fileVersion(wal?.size ? wal : undefined)]), size: main.size + (wal?.size ?? 0), bytes };
}

const sqliteScript = `
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, realpathSync } from 'node:fs';
const [operation, file, expected, destination] = process.argv.slice(1);
process.umask(0o077);
const uid = process.getuid?.();
function version(name, optional) {
  let stat;
  try { stat = lstatSync(name); } catch (error) { if (optional && error.code === 'ENOENT') return ''; throw error; }
  if (!stat.isFile() || (uid !== undefined && stat.uid !== uid) || stat.nlink !== 1 || realpathSync(name) !== name) process.exit(2);
  if (optional && !stat.size) return '';
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}
if (JSON.stringify([version(file, false), version(file + '-wal', true)]) !== expected) process.exit(2);
version(file + '-shm', true);
const db = new DatabaseSync(file, { readOnly: operation === 'backup', timeout: 0 });
const ok = connection => connection.prepare('PRAGMA quick_check(1)').get()?.quick_check === 'ok';
const checkpoint = () => {
  if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy) process.exit(4);
};
db.exec('PRAGMA trusted_schema=OFF');
if (!ok(db)) process.exit(3);
if (operation === 'backup') {
  await backup(db, destination);
  db.close();
  const copy = new DatabaseSync(destination, { readOnly: true, timeout: 0 });
  copy.exec('PRAGMA trusted_schema=OFF');
  if (!ok(copy)) process.exit(5);
  copy.close();
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(destination)) hash.update(chunk);
  process.stdout.write(hash.digest('hex'));
} else {
  checkpoint();
  db.exec('VACUUM');
  checkpoint();
  if (!ok(db)) process.exit(6);
  db.close();
}`;

export async function reclaimSqlite(home: string, uid: number, name: NativeDatabase, remaining: () => number,
  archive: (stream: Readable, size: number, digest: string) => Promise<void>, ensureIdle: () => Promise<void>) {
  const file = path.join(home, '.codex', name), before = await databaseStats(file, uid);
  requireValue(before.size <= archiveLimit, '数据库大小超过单次维护备份上限（8 GiB）', 413);
  const required = before.size * 2;
  const mib = (bytes: number) => (bytes / 1024 ** 2).toFixed(1) + ' MiB';
  const actualHome = await realpath(home);
  const sourceDisk = await statfs(path.dirname(file));
  const sourceAvailable = sourceDisk.bavail * sourceDisk.bsize;
  requireValue(sourceAvailable >= required,
    `数据库目录可用 ${mib(sourceAvailable)}，回收至少需要 ${mib(required)}（含 WAL）。`, 409);
  let folder: string | undefined;
  const checked: string[] = [];
  for (const candidate of new Set([tmpdir(), ...(process.platform === 'linux' ? ['/var/tmp'] : [])])) {
    try {
      const temp = await realpath(candidate), relative = path.relative(actualHome, temp);
      if (!(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) continue;
      const disk = await statfs(temp), available = disk.bavail * disk.bsize;
      checked.push(`${candidate} 可用 ${mib(available)}`);
      if (available < required) continue;
      folder = await mkdtemp(path.join(temp, 'codex-web-sqlite-'));
      break;
    } catch (error) {
      if (!['EACCES', 'EPERM', 'ENOENT', 'EROFS', 'ENOSPC'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      checked.push(candidate + ' 不可用');
    }
  }
  requireValue(folder, `找不到可用的 SQLite 临时目录。需要 ${mib(required)}（含 WAL），${checked.join('，') || '没有可访问的 HOME 外目录'}。`, 409);
  const destination = path.join(folder, name);
  try {
    await ensureIdle();
    const { stdout: digest } = await run(process.execPath, ['--input-type=module', '-e', sqliteScript, 'backup', file, before.version, destination],
      { timeout: remaining(), maxBuffer: 8192, env: { ...process.env, SQLITE_TMPDIR: folder } });
    const copy = (await fileStats(destination, uid))!;
    const extra = await fileStats(destination + '-wal', uid, true);
    requireValue(copy.size > 0 && !extra?.size && /^[a-f0-9]{64}$/.test(digest), '一致性备份未通过核验', 409);
    requireValue((await databaseStats(file, uid)).version === before.version, '原生数据库在备份期间变化，请重新检查', 409);
    const stream = createReadStream(destination);
    try { await archive(stream, copy.size, digest); }
    finally { stream.destroy(); }
    await unlink(destination);
    await ensureIdle();
    const free = await statfs(path.dirname(file));
    requireValue(free.bavail * free.bsize >= required, '备份保存后，数据库目录剩余磁盘空间不足以回收', 409);
    await run(process.execPath, ['--input-type=module', '-e', sqliteScript, 'vacuum', file, before.version],
      { timeout: remaining(), maxBuffer: 8192, env: { ...process.env, SQLITE_TMPDIR: folder } });
  } finally { await rm(folder, { recursive: true, force: true }); }
  return { before: before.bytes, after: (await databaseStats(file, uid)).bytes };
}

export class SqliteBackupArchive {
  private saving = false;
  readonly directory: string;
  constructor(state: string) { this.directory = path.join(state, 'sqlite-maintenance'); }

  async save(uid: number, id: string, name: NativeDatabase, source: Readable, size: number, digest: unknown) {
    requireValue(!this.saving, '系统正在保存另一份维护备份，请稍后重试', 409);
    requireValue(Number.isSafeInteger(uid) && uid >= 1000 && uid < 65534 && /^[0-9a-f-]{36}$/.test(id) && isNativeDatabase(name) &&
      Number.isSafeInteger(size) && size > 0 && size <= archiveLimit && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest),
      '数据库备份信息无效', 502);
    this.saving = true;
    const target = path.join(this.directory, uid + '-' + id + '-' + name), partial = target + '.partial';
    let created = false;
    try {
      await privateDirectory(this.directory);
      requireValue(process.platform !== 'linux' || ((await lstat(this.directory)).mode & 0o077) === 0, '系统备份目录权限不安全', 409);
      let stored = 0;
      for (const entry of await readdir(this.directory, { withFileTypes: true })) {
        if (entry.isFile()) stored += (await lstat(path.join(this.directory, entry.name))).size;
      }
      const disk = await statfs(this.directory);
      requireValue(stored + size <= archiveLimit && disk.bavail * disk.bsize >= size * 2,
        '系统备份空间不足，请先归档已核对的旧备份', 507);
      let received = 0;
      const hash = createHash('sha256');
      const checked = new Transform({ transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (received > size) return done(new Error('Unexpected SQLite backup size'));
        hash.update(chunk);
        done(null, chunk);
      } });
      const output = createWriteStream(partial, { flags: 'wx', mode: 0o600, flush: true });
      output.once('open', () => { created = true; });
      await pipeline(source, checked, output, { signal: AbortSignal.timeout(sqliteArchiveTimeout) });
      requireValue(received === size && hash.digest('hex') === digest, '系统收到的数据库备份不完整', 502);
      await link(partial, target);
      await unlink(partial);
      created = false;
      if (process.platform === 'linux') {
        const dir = await open(this.directory, 'r');
        try { await dir.sync(); } finally { await dir.close(); }
      }
    } finally {
      try { if (created) await unlink(partial).catch(() => {}); }
      finally { this.saving = false; }
    }
  }
}
