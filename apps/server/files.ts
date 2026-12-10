import { mkdir, readdir, lstat, rename, rmdir, unlink, statfs, readFile } from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { fileTypeFromFile } from 'file-type';
import sharp from 'sharp';
import * as yauzl from 'yauzl';
import { parse as yaml } from 'yaml';
import { parse as toml } from '@iarna/toml';
import { AppError, requireValue, privateDirectory, type WorkerConfig } from './common.js';
import { FileGuard, parts } from './guard.js';
import { StorageQuota, defaultStorageQuota } from './storage-quota.js';

const textTypes = new Set(['txt', 'md', 'json', 'csv', 'tsv', 'yaml', 'yml', 'toml', 'log', 'srt', 'vtt', 'ass', 'ssa', 'lrc', 'rst', 'ini']);
const imageTypes = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp']);
const videoTypes = new Set(['mkv', 'webm', 'mp4', 'mov', 'm4v', 'avi', 'mpg', 'mpeg']);
const audioTypes = new Set(['mp3', 'wav', 'flac', 'm4a', 'aac', 'opus', 'ogg']);
const allowed = new Set([...textTypes, ...imageTypes, ...videoTypes, ...audioTypes, 'pdf', 'zip', 'docx', 'xlsx', 'pptx']);
export const webUploadLimit = 50_000_000;
function extension(name: string) { return path.posix.extname(name).slice(1).toLowerCase(); }
export function safeName(name: string) {
  requireValue(typeof name === 'string' && name.length <= 180, '文件名无效');
  requireValue(name !== '.' && name !== '..' && !/[\\/\x00-\x1f\x7f]/.test(name), '文件名包含路径或控制字符');
  return name.normalize('NFC').replace(/[<>:"|?*]/g, '_');
}
export function checkUploadName(name: string) {
  const clean = safeName(name);
  requireValue(allowed.has(extension(clean)), '不允许该扩展名：' + extension(clean), 415);
  return clean;
}
async function zipEntries(file: string) {
  return new Promise<string[]>((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
      if (error || !zip) return reject(new AppError(415, 'ZIP容器无效'));
      const entries: string[] = []; let expanded = 0;
      zip.on('error', () => { zip.close(); reject(new AppError(415, 'ZIP目录无效')); });
      zip.on('entry', entry => {
        expanded += entry.uncompressedSize;
        if (entries.length >= 10000 || expanded > 1024 ** 3 || /(^|\/)\.\.(\/|$)|^\/|\\|\x00/.test(entry.fileName) ||
            ((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000 || (entry.generalPurposeBitFlag & 1)) {
          zip.close(); reject(new AppError(415, '拒绝越界、加密、链接或过量ZIP容器')); return;
        }
        entries.push(entry.fileName); zip.readEntry();
      });
      zip.on('end', () => resolve(entries));
      zip.readEntry();
    });
  });
}
export async function validateUpload(file: string, name: string, mime: string) {
  const ext = extension(name);
  requireValue(allowed.has(ext), '不允许该文件类型', 415);
  if (textTypes.has(ext)) {
    requireValue(['text/plain', 'text/markdown', 'text/csv', 'text/tab-separated-values', 'text/vtt', 'application/x-subrip',
      'text/srt', 'text/x-ssa', 'text/x-ass', 'application/json', 'application/yaml', 'application/x-yaml', 'text/yaml',
      'application/toml', 'application/octet-stream', 'application/vnd.ms-excel'].includes(mime), '文本MIME不匹配', 415);
    const data = await readFile(file);
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
    catch { throw new AppError(415, '文本必须为有效UTF-8'); }
    requireValue(!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text), '文本含二进制控制字符', 415);
    try {
      if (ext === 'json') JSON.parse(text);
      if (ext === 'yaml' || ext === 'yml') yaml(text, { maxAliasCount: 20 });
      if (ext === 'toml') toml(text);
    } catch { throw new AppError(415, '结构化文本格式无效'); }
    return { mime: 'text/plain; charset=utf-8', image: false };
  }
  const type = await fileTypeFromFile(file);
  requireValue(type, '无法识别真实格式', 415);
  const normalized = ext === 'jpeg' ? 'jpg' : ext;
  const office = ['docx', 'xlsx', 'pptx'].includes(ext);
  requireValue(type.ext === normalized || ext === 'mpeg' && type.ext === 'mpg' || (office && (type.ext === ext || type.ext === 'zip')), '扩展名与真实格式不符', 415);
  requireValue(mime === 'application/octet-stream' || mime === type.mime ||
    (office && mime === ({ docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' } as any)[ext]) ||
    (ext === 'bmp' && mime === 'image/x-ms-bmp') || videoTypes.has(ext) && mime.startsWith('video/') ||
    audioTypes.has(ext) && mime.startsWith('audio/'), 'MIME与真实格式不符', 415);
  if (imageTypes.has(ext)) {
    if (ext === 'bmp') {
      const data = await readFile(file);
      requireValue(data.length >= 54 && data.readUInt16LE(26) === 1 && data.readInt32LE(18) > 0, 'BMP结构无效', 415);
      const w = data.readInt32LE(18), h = Math.abs(data.readInt32LE(22)), bits = data.readUInt16LE(28);
      requireValue(w * h <= 40_000_000 && h > 0 && [1, 4, 8, 16, 24, 32].includes(bits) &&
        data.readUInt32LE(30) === 0 && data.readUInt32LE(10) + Math.ceil(w * bits / 32) * 4 * h <= data.length, 'BMP数据或尺寸无效', 415);
    } else {
      try {
        const metadata = await sharp(file, { limitInputPixels: 40_000_000, failOn: 'error' }).metadata();
        requireValue(!!metadata.width && !!metadata.height && (metadata.pages ?? 1) <= 200, '图片尺寸或帧数超限', 415);
      } catch { throw new AppError(415, '图片格式或尺寸无效'); }
    }
  }
  if (ext === 'zip' || office) {
    const entries = await zipEntries(file);
    if (office) {
      const required = ({ docx: 'word/document.xml', xlsx: 'xl/workbook.xml', pptx: 'ppt/presentation.xml' } as any)[ext];
      requireValue(entries.includes('[Content_Types].xml') && entries.includes(required) && !entries.some(p => /vbaProject\.bin$/i.test(p)), 'Office容器结构无效或含宏', 415);
    }
  }
  return { mime: type.mime, image: imageTypes.has(ext) };
}
export class Files {
  upload: FileGuard; trash: FileGuard; db: DatabaseSync;
  quota: StorageQuota;
  constructor(public config: WorkerConfig) {
    this.upload = new FileGuard(config.uploadDir); this.trash = new FileGuard(config.trashDir);
    this.quota = new StorageQuota(this.upload);
    this.db = new DatabaseSync(path.join(config.stateDir, 'files.sqlite'));
    this.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS trash(id TEXT PRIMARY KEY,path TEXT NOT NULL,deleted_at TEXT NOT NULL);');
  }
  static async create(config: WorkerConfig) {
    for (const dir of [config.uploadDir, config.trashDir, config.stateDir]) await privateDirectory(dir);
    const f = new Files(config); await f.upload.init(); await f.trash.init(); return f;
  }
  async list(relative: string, offset = 0) {
    return this.upload.parent(relative, async directory => {
      const s = await lstat(directory); requireValue(s.isDirectory() && !s.isSymbolicLink(), '不是安全目录');
      const entries = await readdir(directory, { withFileTypes: true });
      return Promise.all(entries.filter(e => !e.name.startsWith('.upload-')).sort((a, b) => a.name.localeCompare(b.name) || (a.name < b.name ? -1 : Number(a.name !== b.name))).slice(offset, offset + 2000).map(async e => {
        const stat = await lstat(path.join(directory, e.name));
        return { name: e.name, path: [relative, e.name].filter(Boolean).join('/'), directory: stat.isDirectory(), unsupported: !stat.isDirectory() && !stat.isFile(), size: stat.size, modified: stat.mtime.toISOString(), uploadedAt: (stat.birthtimeMs > 0 ? stat.birthtime : stat.mtime).toISOString(), version: fileVersion(stat), realPath: path.join(this.config.uploadDir, relative, e.name) };
      }));
    }, true);
  }
  async mkdir(relative: string) {
    return this.upload.parent(relative, async file => { await mkdir(file, { mode: 0o700 }); return { ok: true }; });
  }
  async save(stream: Readable & { truncated?: boolean }, original: string, mime: string, limit = 100 * 1024 ** 2, destination?: string, generated?: { id: string; path: string }, quota = defaultStorageQuota) {
    const name = checkUploadName(original);
    const space = await statfs(this.config.uploadDir);
    requireValue(Number(space.bavail) * Number(space.bsize) > limit + 1024 * 1024, '磁盘剩余空间不足', 507);
    const id = randomUUID();
    let target: string;
    if (generated) {
      requireValue(/^[a-f0-9-]{36}$/.test(generated.id) && /^\d{8}\//.test(generated.path) &&
        parts(generated.path).at(-1) === generated.id + '_' + name, '上传目标无效');
      target = generated.path;
    } else if (destination !== undefined) {
      const names = parts(destination);
      requireValue(names.at(-1) === name && names.every(part => !part.startsWith('.upload-')), '目标文件名无效');
      target = destination;
    } else {
      target = await this.stagedDestination(id, name);
    }
    return this.upload.parent(target, async finalFile => {
      const tempFile = path.join(path.dirname(finalFile), '.upload-' + id);
      let handle;
      try {
        const { open } = await import('node:fs/promises');
        handle = await open(tempFile, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW || 0), 0o600);
        const digest = generated ? createHash('sha256') : undefined;
        let size = 0;
        for await (const chunk of stream) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          digest?.update(bytes);
          size += bytes.length; requireValue(size <= limit, '文件超过大小限制', 413);
          let written = 0;
          while (written < bytes.length) {
            const result = await handle.write(bytes, written, bytes.length - written);
            requireValue(result.bytesWritten > 0, '磁盘写入未完成', 507); written += result.bytesWritten;
          }
        }
        await handle.sync(); await handle.close(); handle = undefined;
        requireValue(!stream.truncated, '文件超过大小限制', 413);
        const format = await validateUpload(tempFile, name, mime);
        const { link } = await import('node:fs/promises');
        await this.quota.run(async () => {
          const existingTarget = await lstat(finalFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
          if (!existingTarget) {
            await this.quota.requireRoom(size, quota);
            try { await link(tempFile, finalFile); return; }
            catch (error: any) { if (error.code !== 'EEXIST' || !digest) throw error; }
          }
          requireValue(digest, '上传目标已存在，未覆盖', 409);
          // A worker can exit after publishing the file and before storing the completion result.
          const existing = await this.upload.read(target);
          try {
            requireValue((await existing.stat()).size === size, '上传目标已存在，未覆盖', 409);
            const hash = createHash('sha256');
            for await (const chunk of existing.createReadStream({ autoClose: false })) hash.update(chunk);
            requireValue(hash.digest('hex') === digest.digest('hex'), '上传目标已存在，未覆盖', 409);
          } finally { await existing.close(); }
        });
        return { path: target, originalName: name, realPath: path.join(this.config.uploadDir, target), size, ...format };
      } finally { if (handle) await handle.close(); await unlink(tempFile).catch(() => {}); }
    });
  }
  async stagedDestination(id: string, name: string) {
    const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Singapore' }).format(new Date()).replaceAll('-', '');
    await this.upload.parent(date, async file => { try { await mkdir(file, { mode: 0o700 }); } catch (e: any) { if (e.code !== 'EEXIST') throw e; } });
    return date + '/' + id + '_' + name;
  }
  async saveAt(stream: Readable, destination: unknown, quota = defaultStorageQuota) {
    const names = parts(destination);
    return this.save(stream, names.at(-1)!, 'application/octet-stream', undefined, names.join('/'), undefined, quota);
  }
  async rename(source: string, destination: string, expected?: unknown) {
    parts(source); parts(destination);
    return this.upload.parent(source, async from => this.upload.parent(destination, async to => {
      const stat = await lstat(from);
      checkVersion(stat, expected);
      if (stat.isDirectory()) {
        requireValue(process.platform === 'linux' && path.posix.dirname(source) === path.posix.dirname(destination), '目录只允许在同一位置改名', 501);
        await mkdir(to, { mode: 0o700 });
        const reserved = await lstat(to);
        try { await rename(from, to); }
        catch (error) {
          const current = await lstat(to).catch(() => undefined);
          if (current?.ino === reserved.ino && current.dev === reserved.dev) await rmdir(to).catch(() => {});
          throw error;
        }
        return { ok: true };
      }
      requireValue(stat.isFile(), '只支持普通文件与目录重命名');
      const { link } = await import('node:fs/promises');
      await link(from, to); await unlink(from); return { ok: true };
    }));
  }
  async remove(relative: string, expected?: unknown) {
    const id = randomUUID();
    return this.upload.parent(relative, async source => {
      await this.trash.parent(id, async destination => {
        const current = await lstat(source);
        requireValue(current.isFile() || current.isDirectory(), '不操作链接及特殊文件');
        checkVersion(current, expected);
        this.db.prepare('INSERT INTO trash VALUES(?,?,?)').run(id, relative, new Date().toISOString());
        try { await rename(source, destination); }
        catch (error) { this.db.prepare('DELETE FROM trash WHERE id=?').run(id); throw error; }
      });
      return { id };
    });
  }
  deleted() { return this.db.prepare('SELECT id,path,deleted_at FROM trash ORDER BY deleted_at DESC LIMIT 1000').all(); }
  async restore(id: string, quota = defaultStorageQuota) {
    requireValue(/^[a-f0-9-]{36}$/.test(id), '回收条目无效');
    const row = this.db.prepare('SELECT path FROM trash WHERE id=?').get(id) as any; requireValue(row, '回收条目不存在', 404);
    return this.trash.parent(id, async from => this.upload.parent(row.path, async to => {
      const info = await lstat(from);
      requireValue(info.isFile(), '目录恢复尚未开放，回收内容保留', 501);
      const { link } = await import('node:fs/promises');
      return this.quota.run(async () => {
        await this.quota.requireRoom(info.size, quota);
        await link(from, to); await unlink(from); this.db.prepare('DELETE FROM trash WHERE id=?').run(id); return { ok: true };
      });
    }));
  }
  async close() { this.db.close(); await this.upload.close(); await this.trash.close(); }
}

function fileVersion(stat: Stats) {
  return createHash('sha256').update([stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')).digest('hex');
}

export function checkVersion(stat: Stats, expected: unknown) {
  requireValue(expected === undefined || expected === fileVersion(stat), '文件或目录已变化，请刷新后再操作', 409);
}
