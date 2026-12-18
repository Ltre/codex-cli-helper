import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { AppError, privateDirectory, requireValue } from './common.js';
import { backupChunkBytes, backupJobLifetime, readBackupPart } from './backup-sources.js';
import { BackupS3, backupDestination, backupHash, type BackupDestination, type S3Exchange } from './backup-s3.js';
import { FileGuard } from './guard.js';

export type BackupKind = 'core' | 'user';
export type BackupSource = { path: string; size: number; read?: (offset: number, length: number) => Promise<Buffer> };
type SourceFactory = (job: string, sources: BackupSource[], cleanup: (() => Promise<void>)[]) => Promise<void>;
type Job = { id: string; sequence: number; kind: BackupKind; backup_date: string; config: number; bucket: string; status: string };
const magic = Buffer.from('CWMB1');
const scope = (kind: unknown): kind is BackupKind => kind === 'core' || kind === 'user';
const backupDate = (at: number) => new Date(at + 8 * 3600_000).toISOString().slice(0, 10).replaceAll('-', '');

export function encryptBackup(key: Buffer, plain: Buffer, object: string) {
  const nonce = randomBytes(12), encrypt = createCipheriv('aes-256-gcm', key, nonce);
  encrypt.setAAD(Buffer.from(object, 'utf8'));
  const cipher = Buffer.concat([encrypt.update(plain), encrypt.final()]);
  return Buffer.concat([magic, nonce, cipher, encrypt.getAuthTag()]);
}
export function decryptBackup(key: Buffer, encrypted: Buffer, object: string) {
  requireValue(encrypted.length >= 33 && encrypted.subarray(0, 5).equals(magic), '备份文件格式无效');
  const decipher = createDecipheriv('aes-256-gcm', key, encrypted.subarray(5, 17));
  decipher.setAAD(Buffer.from(object, 'utf8')); decipher.setAuthTag(encrypted.subarray(-16));
  return Buffer.concat([decipher.update(encrypted.subarray(17, -16)), decipher.final()]);
}
export class Backups {
  private running?: Promise<void>;
  private cleaning = new Set<string>();
  private stopping = false;
  private readonly shutdown = new AbortController();
  private constructor(private db: DatabaseSync, private key: Buffer, private source: Record<BackupKind, SourceFactory>,
    private exchange?: S3Exchange) {
    db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS backup_destinations(
        sequence INTEGER PRIMARY KEY, kind TEXT NOT NULL, configuration BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS backup_jobs(
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, backup_date TEXT NOT NULL,
        config INTEGER NOT NULL REFERENCES backup_destinations(sequence), bucket TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL, created INTEGER NOT NULL, finished INTEGER, detail TEXT NOT NULL DEFAULT '',
        files INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
        total_files INTEGER NOT NULL DEFAULT 0, total_bytes INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS backup_objects(
        job TEXT NOT NULL REFERENCES backup_jobs(id), object TEXT NOT NULL, PRIMARY KEY(job,object));
      UPDATE backup_jobs SET status='failed',detail='服务重启，备份未完成',finished=unixepoch()*1000 WHERE status='running';`);
  }
  static async create(stateDir: string, sources: Record<BackupKind, SourceFactory>, exchange?: S3Exchange) {
    const directory = path.join(stateDir, 'object-backups');
    await privateDirectory(directory);
    const keyFile = path.join(directory, 'recovery.key');
    const dbFile = path.join(directory, 'backup.sqlite');
    if (!await lstat(keyFile).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    })) {
      const existing = await lstat(dbFile).then(() => true, error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      requireValue(!existing, '找不到已有备份的恢复密钥，请先恢复密钥文件', 503);
      await writeFile(keyFile, randomBytes(32), { flag: 'wx', mode: 0o600 });
    }
    const guard = await new FileGuard(directory).init();
    let key: Buffer;
    try {
      const file = await guard.read('recovery.key');
      try {
        const stat = await file.stat();
        requireValue(stat.size === 32 && (!process.getuid || stat.uid === process.getuid() && (stat.mode & 0o077) === 0), '恢复密钥权限或格式不符', 503);
        key = await file.readFile();
      } finally { await file.close(); }
    } finally { await guard.close(); }
    await writeFile(dbFile, '', { flag: 'wx', mode: 0o600 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const info = await lstat(dbFile);
    requireValue(info.isFile() && (!process.getuid || info.uid === process.getuid() && (info.mode & 0o077) === 0), '备份记录数据库路径或权限异常', 503);
    return new Backups(new DatabaseSync(dbFile), key, sources, exchange);
  }
  recoveryKey() { return this.key.toString('base64url'); }
  private configuration(sequence: number) {
    const row = this.db.prepare('SELECT kind,configuration FROM backup_destinations WHERE sequence=?').get(sequence);
    requireValue(row, '找不到该次备份的 S3 配置', 409);
    const bytes = Buffer.from(row.configuration as Uint8Array);
    return JSON.parse(decryptBackup(this.key, bytes, 'configuration:' + row.kind).toString('utf8')) as BackupDestination;
  }
  private latest(kind: BackupKind) {
    return this.db.prepare('SELECT sequence FROM backup_destinations WHERE kind=? ORDER BY sequence DESC LIMIT 1').get(kind);
  }
  private cleanupConfiguration(job: Job) {
    const original = this.configuration(job.config);
    const revisions = this.db.prepare('SELECT sequence FROM backup_destinations WHERE kind=? AND sequence>? ORDER BY sequence DESC');
    for (const { sequence } of revisions.iterate(job.kind, job.config)) {
      const candidate = this.configuration(Number(sequence));
      if (candidate.endpoint === original.endpoint && candidate.bucket === job.bucket && candidate.accessKey === original.accessKey)
        return candidate;
    }
    return original;
  }
  view(page: unknown) {
    const destinations = (['core', 'user'] as const).map(kind => {
      const row = this.latest(kind);
      if (!row) return { kind };
      const { endpoint, bucket, region, accessKey } = this.configuration(Number(row.sequence));
      return { kind, endpoint, bucket, region, accessKey, configured: true };
    });
    const size = 30, total = Number(this.db.prepare("SELECT count(*) AS total FROM backup_jobs WHERE status <> 'running'").get()!.total);
    const current = Math.max(1, Math.min(Math.ceil(total / size) || 1, Math.floor(Number(page)) || 1));
    const query = `SELECT j.sequence,j.id,j.kind,j.backup_date,j.status,j.created,j.finished,j.detail,j.files,j.bytes,j.total_files,j.total_bytes,
      EXISTS(SELECT 1 FROM backup_objects o WHERE o.job=j.id) AS residue FROM backup_jobs j`;
    return { destinations, page: current, size, total,
      active: this.db.prepare(query + " WHERE j.status='running'").get(),
      history: this.db.prepare(query + " WHERE j.status <> 'running' ORDER BY j.sequence DESC LIMIT ? OFFSET ?").all(size, (current - 1) * size) };
  }
  async configure(kind: unknown, input: Record<string, unknown>) {
    requireValue(scope(kind), '备份类型无效');
    const latest = this.latest(kind);
    const secretKey = input?.secretKey || (latest ? this.configuration(Number(latest.sequence)).secretKey : '');
    const destination = backupDestination({ ...input, secretKey });
    const bucket = await new BackupS3(destination, this.exchange).resolveBucket();
    const bytes = encryptBackup(this.key, Buffer.from(JSON.stringify({ ...destination, bucket })), 'configuration:' + kind);
    this.db.prepare('INSERT INTO backup_destinations(kind,configuration) VALUES(?,?)').run(kind, bytes);
    return this.view(1);
  }
  start(kind: unknown) {
    requireValue(scope(kind), '备份类型无效');
    requireValue(!this.running && !this.stopping, '已有备份正在执行', 409);
    const latest = this.latest(kind);
    requireValue(latest, '请先保存该类型的 S3 配置', 409);
    const id = randomUUID().replaceAll('-', ''), now = Date.now();
    const job = this.db.prepare(`INSERT INTO backup_jobs(id,kind,backup_date,config,status,created,detail) VALUES(?,?,?,?,'running',?,'正在扫描文件')
      RETURNING *`).get(id, kind, backupDate(now), latest.sequence, now) as unknown as Job;
    this.running = this.run(job).finally(() => { this.running = undefined; });
    return { id: job.id, sequence: job.sequence };
  }
  private async run(job: Job) {
    const sources: BackupSource[] = [], release: (() => Promise<void>)[] = [];
    const prefix = `${String(job.sequence).padStart(6, '0')}-${job.backup_date}/${job.id}`;
    const stopAt = Date.now() + backupJobLifetime;
    const uploadSignal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(backupJobLifetime)]);
    let detail = '正在扫描文件';
    try {
      const client = new BackupS3(this.configuration(job.config), this.exchange), bucket = await client.resolveBucket();
      this.db.prepare('UPDATE backup_jobs SET bucket=? WHERE id=?').run(bucket, job.id);
      await this.source[job.kind](job.id, sources, release);
      const progress = this.db.prepare('UPDATE backup_jobs SET files=?,bytes=?,detail=? WHERE id=?');
      const files = sources.filter(entry => entry.read);
      const total = files.reduce((sum, file) => sum + file.size, 0);
      requireValue(Number.isSafeInteger(total), '备份文件总大小超过支持范围');
      this.db.prepare('UPDATE backup_jobs SET total_files=?,total_bytes=? WHERE id=?').run(files.length, total, job.id);
      const track = this.db.prepare('INSERT INTO backup_objects VALUES(?,?)');
      const upload = async (key: string, data: Buffer) => {
        requireValue(!this.stopping && Date.now() < stopAt, '备份任务已停止或超时', 504);
        track.run(job.id, key);
        await client.put(bucket, key, encryptBackup(this.key, data, key), uploadSignal);
      };
      const manifest = { version: 1, prefix, type: job.kind, created: new Date().toISOString(),
        directories: sources.filter(entry => !entry.read).map(entry => entry.path),
        files: [] as { path: string; size: number; sha256: string; segments: { key: string; size: number; sha256: string }[] }[] };
      let done = 0, bytes = 0;
      for (const [index, file] of files.entries()) {
        detail = file.path; progress.run(done, bytes, detail, job.id);
        const hash = createHash('sha256'), segments: typeof manifest.files[number]['segments'] = [];
        for (let offset = 0, sequence = 0; offset < file.size || sequence === 0; sequence++) {
          const length = Math.min(backupChunkBytes, file.size - offset);
          const data = await file.read!(offset, length);
          requireValue(data.length === length, '备份源返回的分段长度不一致', 409);
          const key = `${prefix}/data/${index + 1}-${sequence + 1}`;
          hash.update(data);
          await upload(key, data);
          segments.push({ key, size: length, sha256: backupHash(data) });
          offset += length; bytes += length;
          progress.run(done, bytes, detail, job.id);
        }
        manifest.files.push({ path: file.path, size: file.size, sha256: hash.digest('hex'), segments });
        progress.run(++done, bytes, detail, job.id);
      }
      detail = '写入备份清单';
      await upload(prefix + '/manifest.cwmb', Buffer.from(JSON.stringify(manifest)));
      this.db.prepare("UPDATE backup_jobs SET status='completed',finished=?,detail=? WHERE id=?")
        .run(Date.now(), prefix + '/manifest.cwmb', job.id);
      this.db.prepare('DELETE FROM backup_objects WHERE job=?').run(job.id);
    } catch (error) {
      const note = uploadSignal.aborted ? '备份任务已停止或超时' : error instanceof AppError ? error.message : '无法读取源文件或访问对象存储';
      this.db.prepare("UPDATE backup_jobs SET status='failed',finished=?,detail=? WHERE id=?").run(Date.now(), detail + ' · ' + note, job.id);
    } finally {
      for (const close of release) await close().catch(() => {});
    }
  }
  async clean(id: unknown) {
    requireValue(typeof id === 'string' && /^[a-f0-9]{32}$/.test(id), '备份任务标识无效');
    const job = this.db.prepare("SELECT * FROM backup_jobs WHERE status='failed' AND id=?").get(id) as unknown as Job | undefined;
    requireValue(job && job.bucket, '未找到需要清理的失败备份', 404);
    requireValue(!this.cleaning.has(id), '正在清理此备份', 409);
    this.cleaning.add(id);
    try {
      const client = new BackupS3(this.cleanupConfiguration(job), this.exchange);
      const remove = this.db.prepare('DELETE FROM backup_objects WHERE job=? AND object=?');
      for (const row of this.db.prepare('SELECT object FROM backup_objects WHERE job=?').all(id)) {
        const object = String(row.object);
        requireValue(object.startsWith(`${String(job.sequence).padStart(6, '0')}-${job.backup_date}/${id}/`), '残留记录不属于该次备份');
        await client.remove(job.bucket, object);
        remove.run(id, object);
      }
      return this.view(1);
    } finally { this.cleaning.delete(id); }
  }
  async close() {
    this.stopping = true;
    this.shutdown.abort();
    await this.running;
    this.db.close();
  }
}

export function coreBackupSources(db: DatabaseSync, config: Record<string, unknown>): SourceFactory {
  return async (_id, sources, cleanup) => {
    const stage = await mkdtemp(path.join(tmpdir(), 'codex-backup-core-'));
    cleanup.push(() => rm(stage, { recursive: true, force: true }));
    const file = path.join(stage, 'accounts.sqlite');
    await backup(db, file, { rate: 128 });
    const guard = await new FileGuard(stage).init(), stat = await lstat(file);
    cleanup.unshift(() => guard.close());
    sources.push({ path: 'accounts.sqlite', size: stat.size,
      read: (offset, length) => readBackupPart({ guard, file: 'accounts.sqlite', stat }, offset, length) });
    const settings = Buffer.from(JSON.stringify(config, null, 2));
    sources.push({ path: 'gateway-config.json', size: settings.length, read: async (offset, length) => settings.subarray(offset, offset + length) });
  };
}
