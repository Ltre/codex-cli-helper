import { constants } from 'node:fs';
import { open, realpath, lstat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { AppError, requireValue } from './common.js';

export function parts(relative: unknown, allowRoot = false): string[] {
  requireValue(typeof relative === 'string' && relative.length <= 2048, '路径无效');
  if (!relative && allowRoot) return [];
  requireValue(!!relative && !relative.includes('\\') && !/[\x00-\x1f\x7f]/.test(relative) && !path.posix.isAbsolute(relative), '只允许业务根内的相对路径');
  const result = relative.split('/');
  requireValue(result.every(p => p && p !== '.' && p !== '..' && Buffer.byteLength(p) <= 255), '路径越界或文件名过长');
  return result;
}
// Linux使用已打开父目录的/proc/self/fd锚点，避免校验与操作间父路径被替换。
export class FileGuard {
  private rootHandle?: FileHandle;
  constructor(public root: string) {}
  async init() {
    requireValue((await lstat(this.root)).isDirectory() && !(await lstat(this.root)).isSymbolicLink(), '业务根目录不安全');
    this.root = await realpath(this.root);
    this.rootHandle = await open(this.root, constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0));
    return this;
  }
  async parent<T>(relative: string, action: (file: string, name: string) => Promise<T>, allowRoot = false): Promise<T> {
    const root = process.platform === 'linux' ? '/proc/self/fd/' + this.rootHandle!.fd : this.root;
    return this.parentAt(root, relative, action, allowRoot);
  }
  private async parentAt<T>(root: string, relative: string, action: (file: string, name: string) => Promise<T>, allowRoot = false): Promise<T> {
    const names = parts(relative, allowRoot), leaf = names.pop() ?? '';
    const handles: FileHandle[] = [];
    let current = root;
    try {
      for (const name of names) {
        const next = path.join(current, name);
        const s = await lstat(next); requireValue(!s.isSymbolicLink() && s.isDirectory(), '拒绝符号链接目录');
        const handle = await open(next, constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0));
        handles.push(handle);
        current = process.platform === 'linux' ? '/proc/self/fd/' + handle.fd : next;
      }
      return await action(leaf ? path.join(current, leaf) : current + '/.', leaf);
    } finally { await Promise.all(handles.map(h => h.close())); }
  }
  async read(relative: string) {
    return this.parent(relative, openRegular);
  }
  async readBelow(directory: string, relative: string, expected?: DirectoryIdentity) {
    let entered = false;
    try {
      return await this.directory(directory, async root => {
        entered = true;
        const { dev, ino, birthtimeMs } = await lstat(root);
        requireValue(!expected || (expected.dev === dev && expected.ino === ino && expected.birthtimeMs === birthtimeMs),
          '预览目录已变化，请重新打开', 410);
        const handle = await this.parentAt(root, relative, async file => {
          const candidate = await lstat(file);
          requireValue(candidate.isFile() && !candidate.isSymbolicLink(), '只允许普通静态文件', 403);
          const opened = await openRegular(file);
          try {
            const current = await opened.stat();
            requireValue(current.dev === candidate.dev && current.ino === candidate.ino, '预览资源已变化', 409);
            return opened;
          } catch (error) { await opened.close(); throw error; }
        });
        return { handle, root: { dev, ino, birthtimeMs } };
      });
    } catch (error) {
      if (expected && !entered && (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '') || error instanceof AppError)) {
        throw new AppError(410, '预览目录已变化，请重新打开');
      }
      throw error;
    }
  }
  async directory<T>(relative: string, action: (directory: string) => Promise<T>) {
    return this.parent(relative, async file => {
      const stat = await lstat(file);
      requireValue(stat.isDirectory() && !stat.isSymbolicLink(), '目录身份已变化', 409);
      if (process.platform !== 'linux') return action(file);
      const handle = await open(file, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const opened = await handle.stat();
        requireValue(opened.dev === stat.dev && opened.ino === stat.ino, '目录身份已变化', 409);
        return await action('/proc/self/fd/' + handle.fd + '/.');
      } finally { await handle.close(); }
    }, true);
  }
  async close() { await this.rootHandle?.close(); }
}
export type DirectoryIdentity = { dev: number; ino: number; birthtimeMs: number };
async function openRegular(file: string) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try { requireValue((await handle.stat()).isFile(), '只允许普通文件'); return handle; }
  catch (error) { await handle.close(); throw error; }
}
