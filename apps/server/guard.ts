import { constants } from 'node:fs';
import { open, realpath, lstat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { requireValue } from './common.js';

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
    const names = parts(relative, allowRoot), leaf = names.pop() ?? '';
    const handles: FileHandle[] = [];
    let current = this.root;
    if (process.platform === 'linux') current = '/proc/self/fd/' + this.rootHandle!.fd;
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
    return this.parent(relative, async file => {
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
      try { const s = await handle.stat(); requireValue(s.isFile(), '只允许普通文件'); return handle; }
      catch (error) { await handle.close(); throw error; }
    });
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
