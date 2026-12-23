import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, opendir } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { AppError, equal, requireValue, type WorkerConfig } from './common.js';
import type { Conversations } from './conversations.js';
import type { Files } from './files.js';
import type { FileGuard } from './guard.js';
import { isNativeDatabase, nativeDatabases, reclaimSqlite, sqliteArchiveTimeout } from './sqlite-maintenance.js';

const run = promisify(execFile);
type Size = { allocated: number; logical: number };
type Plan = { owner: string; expires: number; entries: { id: string; version: string; title: string; bytes: number }[] };
type DatabaseResult = { id: string; title: string; status: string; message: string; before: number; after: number };
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}
export class HomeStorage {
  private scanning = false;
  private executing = false;
  private plans = new Map<string, Plan>();
  private database?: { id: string; owner: string; key: string; acknowledge: (archived: boolean) => void; result: Promise<DatabaseResult> };
  constructor(private config: WorkerConfig, private guard: FileGuard, private conversations: Conversations,
    private files: Files, private db: DatabaseSync, private externalCodex: () => Promise<boolean>) {
    db.exec('CREATE TABLE IF NOT EXISTS home_maintenance_runs(id TEXT PRIMARY KEY,owner TEXT NOT NULL,started INTEGER NOT NULL,finished INTEGER,result TEXT NOT NULL)');
  }
  async scan() {
    requireValue(!this.scanning && !this.executing, '已有存储扫描或维护正在运行', 409);
    this.scanning = true;
    try {
      const { device, ...inventory } = await this.measure(true);
      const readSize = async (file: string) => this.guard.parent(file, async entry => {
        const stat = await lstat(entry);
        return stat.isFile() && stat.dev === device ? stat.size : null;
      }).catch(() => null);
      const dbs = (await Promise.all(nativeDatabases.map(async name => {
        const relative = '.codex/' + name, size = await readSize(relative);
        if (size === null) return;
        const wal = await readSize(relative + '-wal');
        const metadata = await this.sqliteMetadata(relative).catch(() => null);
        return { name, size, wal, metadata };
      }))).filter(Boolean);
      return { home: this.config.homeDir, scanned: Date.now(), ...inventory, databases: dbs,
        trash: this.files.deleted().length, sessions: await this.conversations.storageSessions() };
    } finally { this.scanning = false; }
  }

  async quotaUsage() {
    requireValue(!this.scanning && !this.executing, '已有存储扫描或维护正在运行', 409);
    const { size, skipped, limited } = await this.measure(false);
    return { allocated: size.allocated, complete: !limited && !skipped.mounts && !skipped.inaccessible && !skipped.changed };
  }
  private async measure(details: boolean) {
    const root = await lstat(this.config.homeDir), seen = new Set<string>();
    const size: Size = { allocated: 0, logical: 0 }, groups: Record<string, Size> = {
      网盘: { ...size }, Codex: { ...size }, 回收站: { ...size }, 其他: { ...size },
    };
    const largest: (Size & { path: string })[] = [], skipped = { links: 0, mounts: 0, inaccessible: 0, changed: 0 };
    const roots = [this.config.uploadDir, path.join(this.config.homeDir, '.codex'), this.config.trashDir].map(directory =>
      path.relative(this.config.homeDir, directory).split(path.sep).join('/'));
    const classify = (relative: string) => Object.keys(groups)[roots.findIndex(dir => relative === dir || relative.startsWith(dir + '/'))] ?? '其他';
    const deadline = Date.now() + 20_000;
    let count = 0, limited = false;
    const walk = async (relative: string, depth: number): Promise<void> => {
      if (limited) return;
      if (++count > 100_000 || depth > 80 || Date.now() > deadline || (!details && (this.scanning || this.executing))) { limited = true; return; }
      await this.guard.parent(relative, async entry => {
        const stat = await lstat(entry);
        if (stat.dev !== root.dev) { skipped.mounts++; return; }
        if (stat.isSymbolicLink()) { skipped.links++; return; }
        const inode = stat.dev + ':' + stat.ino;
        if (!seen.has(inode)) {
          seen.add(inode);
          const allocated = Number.isFinite(stat.blocks) ? stat.blocks * 512 : stat.size;
          size.allocated += allocated;
          if (details) {
            const group = groups[classify(relative)];
            group.allocated += allocated;
            if (stat.isFile()) {
              size.logical += stat.size; group.logical += stat.size;
              if (relative && !/^(?:\.ssh|\.gnupg|\.config|\.local\/share\/keyrings)(?:\/|$)/.test(relative) &&
                  !/^(?:\.codex\/(?:auth\.json|config\.toml)|\.env)(?:\/|$)/.test(relative) &&
                  (largest.length < 30 || allocated > largest.at(-1)!.allocated)) {
                largest.push({ path: relative, logical: stat.size, allocated });
                largest.sort((left, right) => right.allocated - left.allocated);
                if (largest.length > 30) largest.pop();
              }
            }
          }
        }
        if (stat.isDirectory()) {
          await this.guard.directory(relative, async directory => {
            const opened = await lstat(directory);
            if (opened.dev !== root.dev || opened.ino !== stat.ino) { skipped.mounts++; return; }
            for await (const child of await opendir(directory)) {
              if (limited) break;
              await walk([relative, child.name].filter(Boolean).join('/'), depth + 1);
            }
          });
        }
      }, true).catch((error: NodeJS.ErrnoException) => {
        if (relative && (error.code === 'ENOENT' || error.code === 'ESTALE')) skipped.changed++;
        else skipped.inaccessible++;
      });
    };
    await walk('', 0);
    return { device: root.dev, size, groups, largest, skipped, limited };
  }
  private async sqliteMetadata(relative: string) {
    // Use a separate read-only subprocess so SQLite cannot block the Worker event loop.
    const file = path.join(this.config.homeDir, relative);
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e',
      `import { DatabaseSync } from 'node:sqlite'; import { lstatSync } from 'node:fs';
       const file=process.argv[1], owner=process.getuid?.();
       if (!lstatSync(file).isFile() || (owner!==undefined && lstatSync(file).uid!==owner)) process.exit(2);
       const db=new DatabaseSync(file,{readOnly:true});
       const result=Object.fromEntries(['page_size','page_count','freelist_count','auto_vacuum'].map(name=>[name,db.prepare('PRAGMA '+name).get()[name]]));
       db.close(); console.log(JSON.stringify(result));`, file], { timeout: 3500, maxBuffer: 8192 });
    return JSON.parse(stdout);
  }
  async prepareDatabase(owner: string, id: unknown, name: unknown, confirmation: unknown, terminalRunning: () => boolean) {
    requireValue(typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) && isNativeDatabase(name) && confirmation === '确认回收',
      '请选择已识别的数据库并确认回收');
    requireValue(!this.executing && !this.scanning && !terminalRunning() && !await this.externalCodex() && !this.executing && !this.scanning,
      '请等待扫描和 Codex 进程结束后再维护数据库', 409);
    this.executing = true;
    const key = randomUUID(), row = { id, title: name, status: '待核查', message: '' };
    const prepared = deferred<{ stream: Readable; size: number; digest: string; key: string }>();
    const acknowledgment = deferred<boolean>();
    const expires = Date.now() + 80_000;
    const remaining = () => {
      const time = expires - Date.now();
      requireValue(time > 0, '数据库维护已超时', 409);
      return time;
    };
    let stored = false;
    try {
      this.db.prepare('INSERT INTO home_maintenance_runs VALUES(?,?,?,NULL,?)').run(id, owner, Date.now(), JSON.stringify([row]));
    } catch (error) { this.executing = false; throw error; }
    const result = this.conversations.runMaintenance(async () => {
      const size = await reclaimSqlite(this.config.homeDir, this.config.uid, name, remaining, async (stream, bytes, digest) => {
        const timer = setTimeout(() => acknowledgment.resolve(false), Math.min(remaining(), sqliteArchiveTimeout));
        try {
          prepared.resolve({ stream, size: bytes, digest, key });
          stored = await acknowledgment.promise && stream.readableEnded;
          requireValue(stored, '服务端未确认备份写入', 409);
        } finally { clearTimeout(timer); }
      }, async () => requireValue(!terminalRunning() && !await this.externalCodex(), '检测到活动的 Codex 进程或终端，请稍后重试', 409));
      row.status = '完成';
      row.message = `回收前数据库及日志占用 ${size.before} B，回收后占用 ${size.after} B。系统备份编号 ${id}。`;
      return { ...row, ...size };
    }).catch((error: unknown) => {
      row.message = stored ? `回收未确认。已保留系统备份 ${id}，请核对原库。` : '数据库回收未开始。';
      if (error instanceof AppError) row.message += error.message;
      throw new AppError(409, row.message);
    }).finally(() => {
      try { this.db.prepare('UPDATE home_maintenance_runs SET finished=?,result=? WHERE id=?').run(Date.now(), JSON.stringify([row]), id); }
      finally { this.database = undefined; this.executing = false; }
    });
    this.database = { id, owner, key, acknowledge: acknowledgment.resolve, result };
    void result.catch(prepared.reject);
    return prepared.promise;
  }
  async finishDatabase(owner: string, id: string, key: unknown, archived: unknown) {
    const operation = this.database;
    requireValue(operation?.id === id && operation.owner === owner && typeof key === 'string' && equal(operation.key, key) &&
      typeof archived === 'boolean', '维护操作已经失效，请核对维护记录', 409);
    operation.acknowledge(archived);
    return operation.result;
  }
  async prepare(owner: string, selected: unknown) {
    requireValue(Array.isArray(selected) && selected.length >= 1 && selected.length <= 20 &&
      selected.every(id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id)), '请选择 1～20 条可清理的主会话');
    const sessions = await this.conversations.storageSessions(), now = Date.now();
    const entries = [...new Set(selected)].map(id => {
      const session = sessions.find(row => row.id === id);
      requireValue(session?.eligible, '有会话正在使用、排队或归属未确认，请重新选择', 409);
      return { id: session.id, version: session.version, title: session.title, bytes: session.bytes };
    });
    for (const [id, plan] of this.plans) if (plan.expires <= now) this.plans.delete(id);
    requireValue(this.plans.size < 20, '已有过多待确认的清理计划，请稍后重试', 409);
    const id = randomUUID(), plan = { owner, entries, expires: now + 120_000 };
    this.plans.set(id, plan);
    return { id, entries, expires: plan.expires };
  }
  async runImageCleanup(owner: string, id: string,
    action: (save: (result: { id: string; title: string; status: string; message: string }) => void) => Promise<void>) {
    requireValue(!this.executing && !this.scanning, '已有 HOME 扫描或维护正在运行', 409);
    const previous = this.db.prepare('SELECT owner,finished,result FROM home_maintenance_runs WHERE id=?').get(id);
    if (previous) {
      requireValue(previous.owner === owner && previous.finished, '已有执行记录，须先核对维护结果', 409);
      return { id, results: JSON.parse(String(previous.result)) };
    }
    this.executing = true;
    const results: { id: string; title: string; status: string; message: string }[] = [];
    try {
      await this.conversations.runMaintenance(async () => {
        this.db.prepare('INSERT INTO home_maintenance_runs VALUES(?,?,?,NULL,?)').run(id, owner, Date.now(), '[]');
        try {
          await action(result => {
            results.push(result);
            this.db.prepare('UPDATE home_maintenance_runs SET result=? WHERE id=?').run(JSON.stringify(results), id);
          });
        } catch (error) {
          results.push({ id, title: '生图副本清理', status: '未完成', message: error instanceof Error ? error.message : '清理未完成，请复查' });
          throw error;
        } finally {
          this.db.prepare('UPDATE home_maintenance_runs SET result=?,finished=? WHERE id=?').run(JSON.stringify(results), Date.now(), id);
        }
      });
      return { id, results };
    } finally { this.executing = false; }
  }
  async execute(owner: string, id: string, confirmation: unknown) {
    const plan = this.plans.get(id);
    requireValue(confirmation === '永久删除' && plan?.owner === owner && plan.expires > Date.now(), '清理计划已过期或未经确认', 409);
    requireValue(!this.executing && !await this.externalCodex() && !this.executing, '运行环境仍有 Codex 进程，请等任务和原生客户端结束', 409);
    this.executing = true;
    this.plans.delete(id);
    const results: { id: string; title: string; status: string; message: string }[] = [];
    const save = (finished: number | null) => this.db.prepare('UPDATE home_maintenance_runs SET finished=?,result=? WHERE id=?')
      .run(finished, JSON.stringify(results), id);
    try {
      this.db.prepare('INSERT INTO home_maintenance_runs VALUES(?,?,?,NULL,?)').run(id, owner, Date.now(), '[]');
      await this.conversations.runMaintenance(async () => {
        for (const item of plan.entries) {
          try {
            const current = (await this.conversations.storageSessions()).find(row => row.id === item.id);
            requireValue(current?.eligible && current.version === item.version && !await this.externalCodex(), '会话或运行状态已变化，请重新扫描', 409);
            const result = await this.conversations.remove(item.id, owner);
            results.push({ id: item.id, title: item.title, status: '完成', message: result.warning ?? '已核对原生会话删除' });
          } catch (error: any) { results.push({ id: item.id, title: item.title, status: '待核查', message: String(error.message).slice(0, 300) }); }
          save(null);
        }
      });
      return { id, results };
    } finally { save(Date.now()); this.executing = false; }
  }
  history(owner: string) {
    return this.db.prepare('SELECT id,started,finished,result FROM home_maintenance_runs WHERE owner=? ORDER BY started DESC LIMIT 30')
      .all(owner).map(row => ({ ...row, result: JSON.parse(String(row.result)) }));
  }
}
