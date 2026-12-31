import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { AppError, requireValue } from './common.js';
import type { Conversations } from './conversations.js';
import { DirectoryChanges } from './directory-changes.js';
import { fileVersion } from './files.js';
import { type FileGuard, parts } from './guard.js';

type ArtifactEntry = {
  path: string; directory: boolean; size: number; modified: string; version: string; identity: string;
  sha256?: string; writing?: boolean; error?: string;
};
const quietMs = 1500;
const temporary = (name: string) => name.startsWith('.upload-') || name.startsWith('.codex-transfer-');
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
const join = (parent: string, child: string) => parent && child ? parent + '/' + child : parent || child;

export class SessionArtifacts {
  private revision = randomUUID();
  private directories = new Map<string, string>();
  private listeners = new Set<() => void>();
  private digests = new Map<string, string>();
  private scans = new Map<string, Promise<ArtifactEntry[]>>();
  private changes: DirectoryChanges;
  private closed = false;

  constructor(private guard: FileGuard, private sessions: Conversations) {
    this.changes = new DirectoryChanges(guard, 15_000, location => this.changed(location), 8192);
    sessions.outputChanged = () => this.changed();
  }

  private changed(location?: string) {
    this.revision = randomUUID();
    if (location !== undefined) for (const root of this.directories.keys()) {
      if (!root || location === root || location.startsWith(root + '/') || !location || root.startsWith(location + '/'))
        this.directories.set(root, this.revision);
    }
    for (const notify of this.listeners) notify();
  }

  async listing(owner: string, after: unknown, signal: AbortSignal) {
    requireValue(/^[a-f0-9]{32}$/.test(owner), '运行环境无效');
    requireValue(after === undefined || typeof after === 'string' && /^[a-f0-9-]{36}$/.test(after), '变更游标无效');
    if (!this.closed && after === this.revision && !signal.aborted) {
      requireValue(this.listeners.size < 64, '产物变更监听繁忙', 503);
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          this.listeners.delete(done);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, 12_000);
        this.listeners.add(done);
        signal.addEventListener('abort', done, { once: true });
      });
    }
    signal.throwIfAborted();
    const revision = this.revision;
    const sessions = await this.sessions.outputSessions(owner);
    return { revision, sessions: sessions.map(session => ({ ...session, revision: this.directories.get(session.directory) ?? '' })) };
  }

  async manifest(id: string, owner: string) {
    const before = await this.sessions.outputSession(id, owner);
    const base = before.directory;
    if (!this.directories.has(base)) {
      if (this.directories.size >= 4096) this.directories.delete(this.directories.keys().next().value!);
      this.directories.set(base, randomUUID());
    }
    const revision = this.directories.get(base);
    let scan = this.scans.get(base);
    if (!scan) {
      requireValue(this.scans.size < 8, '正在核对其他产物目录，请稍后再试', 429);
      scan = this.scan(base).finally(() => this.scans.delete(base));
      this.scans.set(base, scan);
    }
    const entries = await scan;
    this.sessions.requireOutputBinding(id, owner, base);
    return { ...before, revision, entries };
  }

  private async scan(base: string) {
    const entries: ArtifactEntry[] = [];
    let entered = false;
    const watch = (relative: string) => this.changes.wait(relative, undefined, new AbortController().signal).catch(() => {});
    const walk = async (relative: string): Promise<void> => {
      const location = join(base, relative);
      await this.guard.directory(location, async folder => {
        entered = true;
        const initial = fileVersion(await lstat(folder));
        await watch(location);
        for (const name of await readdir(folder)) {
          if (temporary(name)) continue;
          const child = join(relative, name);
          const stat = await lstat(join(folder, name));
          const entry: ArtifactEntry = { path: child, directory: stat.isDirectory(), size: stat.size, modified: stat.mtime.toISOString(),
            version: fileVersion(stat), identity: [stat.dev, stat.ino, stat.birthtimeMs].join(':') };
          entries.push(entry);
          try { parts(join(base, child)); }
          catch { entry.error = '路径包含不受支持的文件名或层级'; continue; }
          if (!stat.isDirectory() && !stat.isFile()) { entry.error = '只同步普通文件和目录'; continue; }
          if (entry.directory) { await walk(child); continue; }
          if (Date.now() - Math.max(stat.mtimeMs, stat.ctimeMs) < quietMs) { entry.writing = true; continue; }
          const prior = this.digests.get(entry.version);
          if (prior) { entry.sha256 = prior; continue; }
          const { handle } = await this.guard.readBelow(base, child);
          try {
            if (fileVersion(await handle.stat()) !== entry.version) { entry.writing = true; continue; }
            const hash = createHash('sha256');
            for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
            if (fileVersion(await handle.stat()) !== entry.version) { entry.writing = true; continue; }
            entry.sha256 = hash.digest('hex');
            if (this.digests.size >= 30_000) this.digests.delete(this.digests.keys().next().value!);
            this.digests.set(entry.version, entry.sha256);
          } finally { await handle.close(); }
        }
        requireValue(initial === fileVersion(await lstat(folder)), '产物目录正在变化，请稍后核对', 409);
      });
    };
    try { await walk(''); }
    catch (error) {
      if (!missing(error)) throw error;
      if (entered) throw new AppError(409, '产物目录正在变化，请稍后核对');
      // Watch the closest existing ancestor so recreation wakes clients before the fallback scan.
      const names = base.split('/');
      for (let length = names.length - 1; length >= 0; length--) {
        const ancestor = names.slice(0, length).join('/');
        try { await this.changes.wait(ancestor, undefined, new AbortController().signal); break; }
        catch (failure) { if (!missing(failure)) break; }
      }
    }
    return entries;
  }

  async openFile(id: string, owner: string, query: { path?: string; directory?: string; expected?: string }) {
    const { directory } = await this.sessions.outputSession(id, owner);
    requireValue(directory === query.directory && typeof query.expected === 'string' && /^[a-f0-9]{64}$/.test(query.expected),
      '基准目录或文件版本已变化', 409);
    const relative = parts(query.path).join('/');
    requireValue(!relative.split('/').some(temporary), '产物路径无效');
    let handle: FileHandle;
    try { ({ handle } = await this.guard.readBelow(directory, relative)); }
    catch (error) { if (missing(error)) throw new AppError(409, '产物已移动或删除，请刷新'); throw error; }
    try {
      const stat = await handle.stat();
      requireValue(fileVersion(stat) === query.expected && Date.now() - Math.max(stat.mtimeMs, stat.ctimeMs) >= quietMs,
        '产物正在写入或版本已变化', 409);
      this.sessions.requireOutputBinding(id, owner, directory);
      return { handle, stat };
    } catch (error) { await handle.close(); throw error; }
  }

  close() {
    this.closed = true;
    this.changes.close();
    for (const notify of this.listeners) notify();
  }
}
