import { lstat, opendir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { AppError, requireValue } from './common.js';
import type { FileGuard } from './guard.js';
import { gibibyte } from '../../packages/storage-units.js';

export const defaultStorageQuota = gibibyte;
const runFile = promisify(execFile);
const scanTimeout = 20_000;
const scanHome = async (home: string, timeout: number) => {
  const { stdout } = await runFile('/usr/bin/du', ['-s', '-B1', '--', home], {
    timeout, maxBuffer: 32_768, env: { ...process.env, LC_ALL: 'C' },
  });
  return stdout;
};

export async function linuxHomeUsage(home: string, scan = scanHome) {
  const started = performance.now();
  let reason = 'invalid-total';
  for (let attempt = 0; attempt < 2; attempt++) {
    const timeout = Math.ceil(scanTimeout - (performance.now() - started));
    if (timeout <= 0) break;
    try {
      const bytes = Number(/^([0-9]+)\t/.exec(await scan(home, timeout))?.[1]);
      if (Number.isSafeInteger(bytes) && bytes >= 0) return bytes;
      break;
    } catch (error) {
      const failure = error as { code?: string | number; killed?: boolean; stderr?: string };
      const reports = String(failure.stderr ?? '').trim().split('\n');
      const replaced = failure.code === 1 && reports.every(line => /^(?:\/usr\/bin\/)?du: cannot (?:access|read directory) .+: No such file or directory$/.test(line));
      reason = replaced ? 'changed-during-scan' : failure.killed ? 'timeout' : 'scan-failed';
      if (!replaced) break;
    }
  }
  console.warn('HOME storage usage unavailable (%s, %d ms)', reason, Math.round(performance.now() - started));
  throw new AppError(503, '暂时无法核对运行环境的网盘用量，请稍后重试', 'STORAGE_USAGE_UNAVAILABLE');
}

export class StorageQuota {
  private pending = Promise.resolve();
  constructor(private upload: FileGuard, private home: string) {}

  async usage() {
    if (process.platform === 'linux') return linuxHomeUsage(this.home);
    const count = async (directory: string): Promise<number> => {
      let bytes = 0;
      for await (const item of await opendir(directory)) {
        const file = path.join(directory, item.name);
        const entry = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (entry) bytes += entry.isDirectory() && !entry.isSymbolicLink() ? await count(file) : entry.size;
      }
      return bytes;
    };
    return count(this.home);
  }

  private async uploadUsage() {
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
    if (bytes > 0 && await this.uploadUsage() + bytes > limit) {
      throw new AppError(413, '运行环境的网盘配额不足，请释放空间或联系管理员加量', 'STORAGE_QUOTA');
    }
  }

  async requireUploadRoom(bytes: number, limit: number, duplicateBytes = 0) {
    requireValue(Number.isSafeInteger(limit) && limit > 0, '网盘配额无效', 500);
    if (await this.usage() - duplicateBytes + bytes > limit) {
      throw new AppError(413, '网盘配额超限，请释放空间或扩容后再上传', 'STORAGE_QUOTA');
    }
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.then(() => {}, () => {});
    return result;
  }
}
