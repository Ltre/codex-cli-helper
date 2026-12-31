import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { AppError, requireValue } from './common.js';
import type { FileGuard } from './guard.js';

type WatchedDirectory = {
  device: number;
  inode: number;
  watcher: FSWatcher;
  revision: string;
  listeners: Set<() => void>;
  idle?: ReturnType<typeof setTimeout>;
  batch?: ReturnType<typeof setTimeout>;
};

export class DirectoryChanges {
  private watched = new Map<string, WatchedDirectory>();
  private closed = false;

  constructor(private guard: FileGuard, private waitMs = 15_000, private changed?: (path: string) => void,
    private capacity = 128) {}

  async wait(path: string, after: string | undefined, signal: AbortSignal) {
    requireValue(after === undefined || /^[a-f0-9-]{36}$/.test(after), '目录变更游标无效');
    const entry = await this.guard.directory(path, async directory => {
      const { dev, ino } = await lstat(directory);
      signal.throwIfAborted();
      if (this.closed) throw new AppError(503, '目录监听已关闭');
      const current = this.watched.get(path);
      if (current && current.device === dev && current.inode === ino) return current;
      if (current) this.drop(path, current);
      if (this.watched.size >= this.capacity) throw new AppError(503, '目录监听繁忙');
      const watcher = watch(directory, { persistent: false }, (_event, name) => {
        if (name?.startsWith('.upload-') || entry.batch) return;
        entry.batch = setTimeout(() => { entry.batch = undefined; this.publish(path, entry); }, 80).unref();
      });
      const entry: WatchedDirectory = { device: dev, inode: ino, watcher, revision: randomUUID(), listeners: new Set() };
      watcher.on('error', () => this.drop(path, entry));
      this.watched.set(path, entry);
      return entry;
    });
    clearTimeout(entry.idle);
    entry.idle = setTimeout(() => this.drop(path, entry), this.changed ? 120_000 : 60_000).unref();
    signal.throwIfAborted();
    if (after === entry.revision) {
      if (entry.listeners.size >= 64) throw new AppError(503, '目录监听繁忙');
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timeout);
          entry.listeners.delete(done);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const timeout = setTimeout(done, this.waitMs);
        entry.listeners.add(done);
        signal.addEventListener('abort', done, { once: true });
      });
    }
    return { revision: entry.revision };
  }

  private publish(path: string, entry: WatchedDirectory) {
    entry.revision = randomUUID();
    for (const notify of entry.listeners) notify();
    if (!this.closed) this.changed?.(path);
  }

  private drop(path: string, entry: WatchedDirectory) {
    if (this.watched.get(path) !== entry) return;
    this.watched.delete(path);
    clearTimeout(entry.batch);
    clearTimeout(entry.idle);
    entry.watcher.close();
    this.publish(path, entry);
  }

  close() {
    this.closed = true;
    for (const [path, entry] of this.watched) this.drop(path, entry);
  }
}
