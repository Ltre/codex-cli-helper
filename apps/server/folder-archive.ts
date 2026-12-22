import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import type { FileGuard } from './guard.js';
import { parts } from './guard.js';
import { AppError, requireValue } from './common.js';
import { mebibyte } from '../../packages/storage-units.js';
import { defaultPrices } from '../../packages/billing-prices.js';

export function zipPrice(bytes: number, files: number, directories: number, prices = defaultPrices) {
  return Math.ceil(bytes / (40 * mebibyte)) * prices.zipBytes + Math.ceil(files / 100) * prices.zipFiles + Math.ceil(directories / 200) * prices.zipDirs;
}

export const folderDownloadLimit = 20_000_000;
const maxEntries = 4_000;

export async function folderArchive(guard: FileGuard, value: unknown, limit = folderDownloadLimit) {
  const names = parts(value);
  const first = names.join('/');
  const entries: { path: string; directory: boolean; size: number; ino: number; dev: number; stamp: number }[] = [];
  let total = 0;
  async function walk(relative: string, depth: number): Promise<void> {
    parts(relative);
    requireValue(depth <= 64 && entries.length < maxEntries, '目录层级或文件数量超出网页打包范围', 413);
    const children = await guard.parent(relative, async file => {
      const info = await lstat(file);
      requireValue(info.isDirectory() || info.isFile(), '打包范围包含链接或特殊文件');
      const size = info.isFile() ? info.size : 0;
      total += size;
      if (total > limit) throw new AppError(413, '目录大小超过 20 MB');
      entries.push({ path: relative, directory: info.isDirectory(), size, ino: info.ino, dev: info.dev, stamp: info.mtimeMs });
      if (!info.isDirectory()) return [];
      const dir = await open(file, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const opened = await dir.stat();
        requireValue(opened.ino === info.ino && opened.dev === info.dev, '目录发生变化，请重试', 409);
        // On Linux the directory path remains valid only while this handle is open.
        return await readdir(process.platform === 'linux' ? '/proc/self/fd/' + dir.fd : file);
      } finally { await dir.close(); }
    });
    for (const child of children) await walk(relative + '/' + child, depth + 1);
  }
  try { await walk(first, 0); }
  catch (error) { if (error instanceof AppError && error.statusCode === 413) return null; throw error; }
  const chunks: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path.slice(first.length - names.at(-1)!.length) + (entry.directory ? '/' : ''));
    let data = Buffer.alloc(0);
    if (!entry.directory) {
      const file = await guard.read(entry.path);
      try {
        const matches = async () => { const info = await file.stat(); return info.ino === entry.ino && info.dev === entry.dev && info.size === entry.size && info.mtimeMs === entry.stamp; };
        requireValue(await matches(), '文件已变化，请重新下载', 409);
        data = Buffer.alloc(entry.size);
        for (let start = 0; start < data.length;) {
          const { bytesRead } = await file.read(data, start, data.length - start, start);
          requireValue(bytesRead > 0, '文件已变化，请重新下载', 409);
          start += bytesRead;
        }
        requireValue(await matches(), '文件已变化，请重新下载', 409);
      } finally { await file.close(); }
    }
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(33, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50); record.writeUInt16LE(20, 4);
    local.copy(record, 6, 4, 28); record.writeUInt32LE(entry.directory ? 16 : 0, 38);
    record.writeUInt32LE(offset, 42);
    offset += local.length + name.length + data.length;
    chunks.push(local, name, data); central.push(record, name);
  }
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50); footer.writeUInt16LE(entries.length, 8); footer.writeUInt16LE(entries.length, 10);
  footer.writeUInt32LE(central.reduce((sum, part) => sum + part.length, 0), 12); footer.writeUInt32LE(offset, 16);
  const directories = entries.filter(entry => entry.directory).length;
  return { name: names.at(-1)! + '.zip', data: Buffer.concat([...chunks, ...central, footer]),
    price: zipPrice(total, entries.length - directories, directories), total, files: entries.length - directories, directories };
}
