import { lstat, opendir } from 'node:fs/promises';
import path from 'node:path';
import { AppError, requireValue } from './common.js';
import type { FileGuard } from './guard.js';

export const defaultStorageQuota = 512_000_000;

export class StorageQuota {
  private pending = Promise.resolve();
  constructor(private upload: FileGuard) {}

  async usage() {
    let total = 0;
    const walk = async (relative: string) => this.upload.parent(relative, async directory => {
      const stat = await lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return;
      for await (const item of await opendir(directory)) {
        if (/^\.upload-[0-9a-f-]{36}$/.test(item.name)) continue;
        if (item.isFile()) {
          const entry = await lstat(path.join(directory, item.name)).catch(error => {
            if (error.code === 'ENOENT') return;
            throw error;
          });
          if (entry?.isFile()) total += entry.size;
        } else if (item.isDirectory()) {
          await walk([relative, item.name].filter(Boolean).join('/')).catch(error => {
            if (error.code !== 'ENOENT') throw error;
          });
        }
      }
    }, true);
    await walk('');
    return total;
  }

  async requireRoom(bytes: number, limit: number) {
    requireValue(Number.isSafeInteger(limit) && limit > 0, '网盘配额无效', 500);
    if (bytes > 0 && await this.usage() + bytes > limit) {
      throw new AppError(413, '运行环境的网盘配额不足，请释放空间或联系管理员加量', 'STORAGE_QUOTA');
    }
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.then(() => {}, () => {});
    return result;
  }
}
