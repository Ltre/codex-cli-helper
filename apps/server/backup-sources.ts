import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import type { Stats } from 'node:fs';
import { requireValue, type WorkerConfig } from './common.js';
import { FileGuard } from './guard.js';

export const backupChunkBytes = 16 * 1024 ** 2;
export const backupJobLifetime = 12 * 3600_000;
export const backupRunId = /^[a-f0-9]{32}$/;
export type BackupItem = { path: string; size: number; index: number | null };
type Source = { guard: FileGuard; file: string; stat: Stats };
type Plan = { directory: string; staged?: FileGuard; files: Source[]; timer: NodeJS.Timeout };
const ignored = /^(?:\.upload-|\.chunks-|\.codex-transfer-|\.sqlite-reclaim-|\.review-)/;

function unchanged(previous: Stats, current: Stats) {
  return previous.dev === current.dev && previous.ino === current.ino && previous.size === current.size &&
    previous.mtimeMs === current.mtimeMs && previous.ctimeMs === current.ctimeMs;
}

export async function readBackupPart(source: Source, offset: number, length: number) {
  requireValue(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(length) && length >= 0 &&
    length <= backupChunkBytes && offset + length <= source.stat.size, '备份分段参数无效');
  const handle = await source.guard.read(source.file);
  try {
    requireValue(unchanged(source.stat, await handle.stat()), '备份源文件已变化，请重新备份', 409);
    const data = Buffer.alloc(length);
    for (let index = 0; index < length;) {
      const { bytesRead } = await handle.read(data, index, length - index, offset + index);
      requireValue(bytesRead > 0, '备份源文件长度已变化', 409);
      index += bytesRead;
    }
    requireValue(unchanged(source.stat, await handle.stat()), '备份源文件在读取期间发生变化', 409);
    return data;
  } finally { await handle.close(); }
}

export class WorkerBackupSources {
  private plan?: { id: string; value: Plan };
  constructor(private config: WorkerConfig, private home: FileGuard, private trashRevision: () => number) {}
  async close(id?: string) {
    const current = this.plan;
    if (!current || id && current.id !== id) return;
    this.plan = undefined;
    clearTimeout(current.value.timer);
    await current.value.staged?.close();
    await rm(current.value.directory, { recursive: true, force: true });
  }
  async *inventory(id: string): AsyncGenerator<BackupItem> {
    requireValue(backupRunId.test(id) && !this.plan, '该运行环境已有备份任务', 409);
    const directory = await mkdtemp(path.join(tmpdir(), 'codex-backup-worker-'));
    if (this.plan) { await rm(directory, { recursive: true }); requireValue(false, '该运行环境已有备份任务', 409); }
    const current: Plan = { directory, files: [], timer: setTimeout(() => { void this.close(id).catch(() => {}); }, backupJobLifetime).unref() };
    this.plan = { id, value: current };
    try {
      const homePath = (absolute: string) => {
        const relative = path.relative(this.config.homeDir, absolute);
        requireValue(relative && !relative.startsWith('..') && !path.isAbsolute(relative), '备份源超出客户 HOME');
        return relative.split(path.sep).join('/');
      };
      current.staged = await new FileGuard(directory).init();
      const databases = ['files.sqlite', 'conversations.sqlite', 'client-activity.sqlite'].map(name => ({ name,
        relative: homePath(this.config.stateDir) + '/' + name, required: true }));
      for (const name of ['state_5.sqlite', 'thread_history_1.sqlite']) databases.push({ name, relative: '.codex/' + name, required: false });
      for (const { name, relative, required } of databases) {
        const revision = name === 'files.sqlite' ? this.trashRevision() : undefined;
        const saved = await this.home.parent(relative, async source => {
          const stat = await lstat(source);
          requireValue(stat.isFile(), '运行环境数据库不是普通文件');
          const input = new DatabaseSync(source, { readOnly: true });
          try { await backup(input, path.join(directory, name), { rate: 128 }); }
          finally { input.close(); }
          return true;
        }).catch((error: NodeJS.ErrnoException) => {
          if (required || error.code !== 'ENOENT') throw error;
          return false;
        });
        if (!saved) continue;
        const stat = await lstat(path.join(directory, name));
        const index = current.files.push({ guard: current.staged, file: name, stat }) - 1;
        yield { path: relative, size: stat.size, index };
        if (revision !== undefined) {
          yield* this.walk(homePath(this.config.uploadDir), current);
          yield* this.walk(homePath(this.config.trashDir), current);
          requireValue(this.trashRevision() === revision, '备份采集时网盘回收站已变化，请重试备份', 409);
        }
      }
      const titleIndex = '.codex/session_index.jsonl';
      const titleStat = await this.home.parent(titleIndex, file => lstat(file)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (titleStat?.isFile()) {
        const index = current.files.push({ guard: this.home, file: titleIndex, stat: titleStat }) - 1;
        yield { path: titleIndex, size: titleStat.size, index };
      }
      const roots = new Set([
        homePath(this.config.sessionsDir),
        ...(this.config.desktopDir ? [homePath(this.config.desktopDir)] : []),
        '.codex/archived_sessions', '.codex/generated_images', '.agents/skills', 'mydir/codex/workspace', 'mydir/codex/rules',
      ]);
      for (const root of roots) {
        const meta = await this.home.parent(root, file => lstat(file)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (meta?.isDirectory()) yield* this.walk(root, current);
      }
    } catch (error) {
      await this.close(id);
      throw error;
    }
  }
  private async *walk(relative: string, plan: Plan): AsyncGenerator<BackupItem> {
    // Collect metadata while the parent inode is open. Every later file read rechecks its version.
    const children = await this.home.directory(relative, async directory => {
      const entries = await readdir(directory, { withFileTypes: true });
      const items: { name: string; stat: Stats }[] = [];
      for (const entry of entries) {
        requireValue(this.plan?.value === plan, '备份目录快照已关闭', 409);
        if (entry.isSymbolicLink() || ignored.test(entry.name) || relative === '.agents/skills' && entry.name === '.system') continue;
        const stat = await lstat(path.join(directory, entry.name));
        if (stat.isDirectory() || stat.isFile()) items.push({ name: entry.name, stat });
      }
      return items;
    });
    yield { path: relative, size: 0, index: null };
    for (const child of children) {
      const file = relative + '/' + child.name;
      if (child.stat.isDirectory()) yield* this.walk(file, plan);
      else {
        requireValue(plan.files.length < 200_000, '运行环境文件数超过单次备份上限');
        const index = plan.files.push({ guard: this.home, file, stat: child.stat }) - 1;
        yield { path: file, size: child.stat.size, index };
      }
    }
  }
  async read(id: string, index: number, offset: number, length: number) {
    const current = this.plan;
    const source = current?.id === id && Number.isSafeInteger(index) && index >= 0 && current.value.files[index];
    requireValue(source, '备份文件编号无效', 404);
    return readBackupPart(source, offset, length);
  }
}
