import { mkdir, opendir, readdir, lstat, rename, rmdir, unlink, statfs, readFile, link, open, rm } from 'node:fs/promises';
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
const webviewSourceTypes = new Map([
  ['html', ['text/html']],
  ['htm', ['text/html']],
  ['svg', ['image/svg+xml', 'application/xml', 'text/xml']],
]);
const allowed = new Set([...textTypes, ...imageTypes, ...videoTypes, ...audioTypes, ...webviewSourceTypes.keys(), 'pdf', 'zip', 'docx', 'xlsx', 'pptx']);
const binaryControlCharacters = /[\x00-\x08\x0b\x0c\x0e-\x1f]/;
export const webUploadLimit = 50_000_000;
export const previewLimit = 10_000_000;
const sourceTypes = new Set([...textTypes, 'markdown', 'mmd', 'mermaid', 'py', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'go', 'rs', 'c', 'h', 'cpp', 'hpp', 'java', 'kt', 'cs', 'rb', 'php', 'swift', 'sql', 'vue', 'html', 'htm', 'css', 'scss', 'sh', 'ps1', 'lua', 'pl', 'xml', 'svg', 'conf', 'cfg', 'gradle']);
function extension(name: string) { return path.posix.extname(name).slice(1).toLowerCase(); }
export function editableFile(name: string) { return sourceTypes.has(extension(name)) || /^(?:Dockerfile|Makefile)$/i.test(name); }
export function textContent(bytes: Buffer) {
  requireValue(!bytes.includes(0), '仅支持 UTF-8 文本', 415);
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new AppError(415, '仅支持 UTF-8 文本'); }
}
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
  const webviewMimes = webviewSourceTypes.get(ext);
  if (webviewMimes) {
    requireValue(mime === 'application/octet-stream' || mime === 'text/plain' || webviewMimes.includes(mime), 'WebView 文件 MIME 不匹配', 415);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const decode = (bytes?: Buffer) => {
      let text: string;
      try { text = decoder.decode(bytes, { stream: bytes !== undefined }); }
      catch { throw new AppError(415, 'WebView 文件必须为有效 UTF-8'); }
      requireValue(!binaryControlCharacters.test(text), 'WebView 文件含二进制控制字符', 415);
    };
    for await (const bytes of createReadStream(file)) decode(bytes);
    decode();
    return { mime: 'text/plain; charset=utf-8', image: false };
  }
  if (textTypes.has(ext)) {
    requireValue(['text/plain', 'text/markdown', 'text/csv', 'text/tab-separated-values', 'text/vtt', 'application/x-subrip',
      'text/srt', 'text/x-ssa', 'text/x-ass', 'application/json', 'application/yaml', 'application/x-yaml', 'text/yaml',
      'application/toml', 'application/octet-stream', 'application/vnd.ms-excel'].includes(mime), '文本MIME不匹配', 415);
    const data = await readFile(file);
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
    catch { throw new AppError(415, '文本必须为有效UTF-8'); }
    requireValue(!binaryControlCharacters.test(text), '文本含二进制控制字符', 415);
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
  private trashRevision = 0;
  private trashWrites = 0;
  private desktopSizeBusy = false;
  constructor(public config: WorkerConfig) {
    this.upload = new FileGuard(config.uploadDir); this.trash = new FileGuard(config.trashDir);
    this.quota = new StorageQuota(this.upload, config.homeDir);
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
      const page = entries.filter(e => !e.name.startsWith('.upload-')).sort((a, b) => a.name.localeCompare(b.name) || (a.name < b.name ? -1 : Number(a.name !== b.name))).slice(offset, offset + 2000);
      const result = [];
      for (let i = 0; i < page.length; i += 64) {
        result.push(...await Promise.all(page.slice(i, i + 64).map(async e => {
          const stat = await lstat(path.join(directory, e.name));
          return { name: e.name, path: [relative, e.name].filter(Boolean).join('/'), directory: stat.isDirectory(), unsupported: !stat.isDirectory() && !stat.isFile(), size: stat.size, modified: stat.mtime.toISOString(), uploadedAt: (stat.birthtimeMs > 0 ? stat.birthtime : stat.mtime).toISOString(), version: fileVersion(stat), realPath: path.join(this.config.uploadDir, relative, e.name) };
        })));
      }
      return result;
    }, true);
  }
  async mkdir(relative: string) {
    return this.upload.parent(relative, async file => { await mkdir(file, { mode: 0o700 }); return { ok: true }; });
  }
  async directorySizes(paths: unknown) {
    requireValue(Array.isArray(paths) && paths.length <= 12 && paths.every(item => typeof item === 'string'), '目录统计请求无效');
    const results: { path: string; bytes: number | null; files?: number; directories?: number }[] = [];
    const signal = AbortSignal.timeout(2500);
    for (const relative of paths) {
      const stats = await this.directoryStats(relative, signal).catch(() => null);
      results.push({ path: relative, ...(stats ?? { bytes: null }) });
    }
    return { results };
  }
  async desktopDirectorySize(relative: unknown, signal: AbortSignal) {
    parts(relative);
    if (this.desktopSizeBusy) return { bytes: null };
    this.desktopSizeBusy = true;
    try { return { bytes: (await this.directoryStats(relative as string, AbortSignal.any([signal, AbortSignal.timeout(75_000)])).catch(() => null))?.bytes ?? null }; }
    finally { this.desktopSizeBusy = false; }
  }
  private async directoryStats(relative: string, signal: AbortSignal, device?: number): Promise<{ bytes: number; files: number; directories: number }> {
    signal.throwIfAborted();
    return this.upload.directory(relative, async directory => {
      const root = await lstat(directory);
      requireValue(root.isDirectory() && (device === undefined || root.dev === device), '目录已变化');
      const result = { bytes: 0, files: 0, directories: 0 };
      for await (const entry of await opendir(directory)) {
        signal.throwIfAborted();
        if (entry.isSymbolicLink() || entry.name.startsWith('.upload-')) continue;
        if (entry.isDirectory()) {
          const child = await this.directoryStats(relative + '/' + entry.name, signal, root.dev);
          result.bytes += child.bytes;
          result.files += child.files;
          result.directories += child.directories + 1;
        }
        else if (entry.isFile()) {
          const stat = await lstat(path.join(directory, entry.name));
          if (stat.isFile()) { result.bytes += stat.size; result.files++; }
        }
      }
      return result;
    });
  }
  async readText(relative: string) {
    const names = parts(relative);
    requireValue(names.every(name => !name.startsWith('.')), '隐藏文件不可预览', 403);
    const handle = await this.upload.read(relative);
    try {
      const info = await handle.stat();
      requireValue(info.size < previewLimit, '文件达到 10 MB，无法在线预览', 413);
      const buffer = Buffer.alloc(info.size);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      requireValue(bytesRead === buffer.length && fileVersion(await handle.stat()) === fileVersion(info), '文件已变化，请重新打开', 409);
      const name = names.at(-1)!;
      return { name, text: textContent(buffer), version: fileVersion(info), editable: editableFile(name) };
    } finally { await handle.close(); }
  }
  async writeText(relative: string, content: unknown, expected: unknown, quota: number) {
    const names = parts(relative);
    requireValue(names.every(name => !name.startsWith('.')) && editableFile(names.at(-1)!), '该文件不支持在线编辑', 415);
    requireValue(typeof content === 'string' && Buffer.byteLength(content) < previewLimit && !content.includes('\0'), '编辑内容须为小于 10 MB 的文本', 413);
    requireValue(typeof expected === 'string' && expected, '缺少文件版本', 409);
    return this.upload.parent(relative, file => this.quota.run(async () => {
      const current = await lstat(file);
      requireValue(current.isFile(), '只允许编辑普通文件', 415);
      checkVersion(current, expected);
      await this.quota.requireRoom(Math.max(0, Buffer.byteLength(content) - current.size), quota);
      const stage = path.join(path.dirname(file), '.upload-' + randomUUID());
      const handle = await open(stage, 'wx', 0o600);
      try {
        try { await handle.writeFile(content, 'utf8'); await handle.sync(); } finally { await handle.close(); }
        checkVersion(await lstat(file), expected);
        await rename(stage, file);
        return { version: fileVersion(await lstat(file)) };
      } finally { await unlink(stage).catch(() => {}); }
    }));
  }
  async batch(operation: unknown, items: unknown, target: unknown, quota: number) {
    requireValue(operation === 'trash' || operation === 'copy' || operation === 'move', '未知文件操作');
    requireValue(Array.isArray(items) && items.length > 0 && items.length <= 100, '请选择 1～100 个文件或目录');
    const selection = items.map(item => {
      const source = parts(item?.path).join('/');
      requireValue(typeof item.version === 'string' && !!item.version, '缺少文件版本');
      return { source, expected: item.version as string };
    });
    const sources = new Set(selection.map(item => item.source));
    requireValue(sources.size === selection.length && selection.every(({ source }) => !source.split('/').slice(0, -1).some((_, i, parts) => sources.has(parts.slice(0, i + 1).join('/')))), '选择包含重复或相互嵌套的项目');
    const folder = operation === 'trash' ? '' : parts(target, true).join('/');
    const results = [];
    for (const { source, expected } of selection) {
      try {
        if (operation === 'trash') await this.remove(source, expected);
        else {
          requireValue(folder !== source && !folder.startsWith(source + '/'), '不能把目录放入自身或子目录', 409);
          const destination = [folder, path.posix.basename(source)].filter(Boolean).join('/');
          requireValue(source !== destination, '项目已在该目录', 409);
          if (operation === 'copy') await this.copyEntry(source, destination, expected, quota);
          else await this.rename(source, destination, expected, true);
        }
        results.push({ path: source, ok: true });
      } catch (error: any) { results.push({ path: source, ok: false, error: error instanceof AppError ? error.message :
        error.code === 'EEXIST' ? '目标已存在' : '文件操作未完成，请刷新核对' }); }
    }
    return { results };
  }
  async copyEntry(source: string, destination: string, expected: string, quota: number, compressionSignal?: AbortSignal) {
    return this.upload.parent(destination, target => this.quota.run(async () => {
      const stage = path.join(path.dirname(target), '.upload-' + randomUUID());
      let entries = 0, bytes = 0;
      const copy = async (relative: string, output: string, depth: number): Promise<void> => {
        compressionSignal?.throwIfAborted();
        requireValue(++entries <= (compressionSignal ? 20_000 : 2000) && depth <= (compressionSignal ? 64 : 32),
          '目录超过单次处理上限', 413);
        await this.upload.parent(relative, async file => {
          const stat = await lstat(file);
          if (!depth) checkVersion(stat, expected);
          if (stat.isDirectory()) {
            await mkdir(output, { mode: 0o700 });
            const dir = await open(file, constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0));
            try {
              const children = await readdir(process.platform === 'linux' ? '/proc/self/fd/' + dir.fd : file);
              for (const name of children) if (!name.startsWith('.upload-')) await copy(relative + '/' + name, path.join(output, name), depth + 1);
            } finally { await dir.close(); }
            return;
          }
          requireValue(stat.isFile(), '目录包含链接或特殊文件', 415);
          bytes += stat.size;
          requireValue(bytes <= (compressionSignal ? quota : 100 * 1024 ** 2), '复制内容过大，请检查网盘容量', 413);
          const handle = await this.upload.read(relative);
          try {
            requireValue(fileVersion(await handle.stat()) === fileVersion(stat), '源文件已变化', 409);
            const dest = await open(output, 'wx', 0o600);
            try {
              if (stat.size) for await (const chunk of handle.createReadStream({ end: stat.size - 1, autoClose: false })) {
                compressionSignal?.throwIfAborted();
                await dest.writeFile(chunk);
              }
              await dest.sync();
            }
            finally { await dest.close(); }
            requireValue(fileVersion(await handle.stat()) === fileVersion(stat), '源文件已变化', 409);
          } finally { await handle.close(); }
        });
      };
      try {
        await copy(source, stage, 0);
        compressionSignal?.throwIfAborted();
        await this.quota.requireRoom(bytes, quota);
        compressionSignal?.throwIfAborted();
        if ((await lstat(stage)).isDirectory()) {
          requireValue(process.platform === 'linux', '当前系统不支持目录复制', 501);
          await this.publishDirectory(stage, target);
        } else await link(stage, target);
      } finally { await rm(stage, { recursive: true, force: true }); }
    }));
  }
  private async publishDirectory(from: string, to: string) {
    await mkdir(to, { mode: 0o700 });
    const reserved = await lstat(to);
    try { await rename(from, to); }
    catch (error) {
      const current = await lstat(to).catch(() => undefined);
      if (current?.ino === reserved.ino && current.dev === reserved.dev) await rmdir(to).catch(() => {});
      throw error;
    }
  }
  save(stream: Readable & { truncated?: boolean }, original: string, mime: string, limit = 100 * 1024 ** 2, destination?: string, generated?: { id: string; path: string; duplicateBytes: number }, quota = defaultStorageQuota, expectedBytes = 0) {
    return this.quota.run(() => this.saveUnderQuota(stream, original, mime, limit, destination, generated, quota, expectedBytes));
  }
  private async saveUnderQuota(stream: Readable & { truncated?: boolean }, original: string, mime: string, limit: number,
    destination: string | undefined, generated: { id: string; path: string; duplicateBytes: number } | undefined, quota: number, expectedBytes: number) {
    const name = checkUploadName(original);
    if (!generated) await this.quota.requireUploadRoom(expectedBytes, quota);
    const space = await statfs(this.config.uploadDir);
    requireValue(Number(space.bavail) * Number(space.bsize) > limit + 1024 * 1024, '磁盘剩余空间不足', 507);
    const id = randomUUID();
    let target: string;
    if (generated) {
      requireValue(/^[a-f0-9-]{36}$/.test(generated.id) &&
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
        const publish = async () => {
          const existingTarget = await lstat(finalFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
          if (!existingTarget) {
            await this.quota.requireUploadRoom(0, quota, generated?.duplicateBytes);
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
        };
        await publish();
        return { path: target, originalName: name, realPath: path.join(this.config.uploadDir, target), size, ...format };
      } finally { if (handle) await handle.close(); await unlink(tempFile).catch(() => {}); }
    });
  }
  async stagedDestination(id: string, name: string, directory?: unknown) {
    if (directory !== undefined && directory !== '') {
      const names = parts(directory);
      requireValue(names.every(part => !part.startsWith('.upload-')), '上传目录无效');
      return this.upload.parent(names.join('/'), async folder => {
        requireValue((await lstat(folder)).isDirectory(), '上传目标目录不存在', 404);
        return names.join('/') + '/' + id + '_' + name;
      });
    }
    const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Singapore' }).format(new Date()).replaceAll('-', '');
    await this.upload.parent(date, async file => { try { await mkdir(file, { mode: 0o700 }); } catch (e: any) { if (e.code !== 'EEXIST') throw e; } });
    return date + '/' + id + '_' + name;
  }
  async saveAt(stream: Readable, destination: unknown, quota = defaultStorageQuota, expectedBytes = 0) {
    const names = parts(destination);
    return this.save(stream, names.at(-1)!, 'application/octet-stream', undefined, names.join('/'), undefined, quota, expectedBytes);
  }
  async rename(source: string, destination: string, expected?: unknown, allowMove = false) {
    parts(source); parts(destination);
    return this.upload.parent(source, async from => this.upload.parent(destination, async to => {
      const stat = await lstat(from);
      checkVersion(stat, expected);
      if (stat.isDirectory()) {
        requireValue(process.platform === 'linux' && (allowMove || path.posix.dirname(source) === path.posix.dirname(destination)), '当前系统不支持该目录操作', 501);
        await this.publishDirectory(from, to);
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
        await this.changeTrash(async () => {
          this.db.prepare('INSERT INTO trash VALUES(?,?,?)').run(id, relative, new Date().toISOString());
          try { await rename(source, destination); }
          catch (error) { this.db.prepare('DELETE FROM trash WHERE id=?').run(id); throw error; }
        });
      });
      return { id };
    });
  }
  // A backup verifies this epoch across the index snapshot and file inventory without holding a lock.
  trashBackupRevision() {
    requireValue(!this.trashWrites, '备份采集时网盘回收站正在变化，请重试备份', 409);
    return this.trashRevision;
  }
  private async changeTrash<T>(mutate: () => Promise<T>): Promise<T> {
    this.trashRevision++;
    this.trashWrites++;
    try { return await mutate(); }
    finally { this.trashWrites--; }
  }
  deleted() { return this.db.prepare('SELECT id,path,deleted_at FROM trash ORDER BY deleted_at DESC LIMIT 1000').all(); }
  async emptyTrash(only?: string) {
    return this.quota.run(async () => {
      const entries = only ? this.db.prepare('SELECT id FROM trash WHERE id=?').all(only) : this.db.prepare('SELECT id FROM trash').all();
      if (!entries.length) return { deleted: 0 };
      const remove = this.db.prepare('DELETE FROM trash WHERE id=?');
      let deleted = 0;
      const device = (await lstat(this.trash.root)).dev;
      const erase = async (relative: string): Promise<void> => this.trash.parent(relative, async file => {
        const stat = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (!stat) return;
        requireValue(stat.dev === device, '回收内容包含跨挂载目录，未清空', 409);
        if (!stat.isDirectory()) { await unlink(file); return; }
        await this.trash.directory(relative, async directory => {
          for await (const entry of await opendir(directory)) await erase(relative + '/' + entry.name);
          const current = await lstat(file), opened = await lstat(directory);
          requireValue(current.dev === opened.dev && current.ino === opened.ino, '回收目录已变化', 409);
          await rmdir(file);
        });
      });
      await this.changeTrash(async () => {
        for (const row of entries) {
          const id = String(row.id);
          requireValue(/^[a-f0-9-]{36}$/.test(id), '回收条目标识无效', 409);
          await erase(id);
          remove.run(id);
          deleted++;
        }
      });
      return { deleted };
    });
  }
  private async trashDirectoryBytes(relative: string, device: number): Promise<number> {
    return this.trash.parent(relative, async file => this.trash.directory(relative, async directory => {
      const opened = await lstat(directory);
      requireValue(opened.isDirectory() && !opened.isSymbolicLink() && opened.dev === device, '回收目录包含跨挂载或异常条目，未恢复', 409);
      let bytes = 0;
      for await (const entry of await opendir(directory)) {
        const stat = await lstat(path.join(directory, entry.name));
        requireValue(stat.dev === device, '回收内容包含跨挂载目录，未恢复', 409);
        if (stat.isDirectory()) bytes += await this.trashDirectoryBytes(relative + '/' + entry.name, device);
        else if (stat.isFile()) bytes += stat.size;
        else throw new AppError(415, '目录包含链接或特殊文件，未恢复');
      }
      const current = await lstat(file);
      requireValue(current.dev === opened.dev && current.ino === opened.ino, '回收目录已变化，未恢复', 409);
      return bytes;
    }));
  }
  async restore(id: string, quota = defaultStorageQuota) {
    requireValue(/^[a-f0-9-]{36}$/.test(id), '回收条目无效');
    const row = this.db.prepare('SELECT path FROM trash WHERE id=?').get(id) as any; requireValue(row, '回收条目不存在', 404);
    const { link } = await import('node:fs/promises');
    return this.quota.run(() => this.trash.parent(id, async from => {
      const info = await lstat(from);
      requireValue(info.isFile() || info.isDirectory(), '不操作链接及特殊文件', 415);
      try {
        return await this.upload.parent(row.path, async to => {
          if (info.isFile()) {
            await this.quota.requireRoom(info.size, quota);
            return this.changeTrash(async () => {
              try { await link(from, to); }
              catch (error: any) {
                if (error.code === 'EEXIST') throw new AppError(409, '原位置已存在同名文件或目录，回收内容保留');
                throw error;
              }
              await unlink(from); this.db.prepare('DELETE FROM trash WHERE id=?').run(id); return { ok: true };
            });
          }
          const trashDevice = (await lstat(this.trash.root)).dev;
          const uploadDevice = (await lstat(this.upload.root)).dev;
          requireValue(info.dev === trashDevice && trashDevice === uploadDevice, '回收内容包含跨挂载目录，未恢复', 409);
          const bytes = await this.trashDirectoryBytes(id, info.dev);
          await this.quota.requireRoom(bytes, quota);
          return this.changeTrash(async () => {
            const current = await lstat(from);
            requireValue(current.isDirectory() && current.dev === info.dev && current.ino === info.ino, '回收目录已变化，未恢复', 409);
            try {
              if (process.platform === 'linux') await this.publishDirectory(from, to);
              else {
                const existing = await lstat(to).catch((error: any) => { if (error.code !== 'ENOENT') throw error; });
                requireValue(!existing, '原位置已存在同名文件或目录，回收内容保留', 409);
                await rename(from, to);
              }
            } catch (error: any) {
              if (error.code === 'EEXIST' || error.code === 'ENOTEMPTY' || error.code === 'EISDIR') {
                throw new AppError(409, '原位置已存在同名文件或目录，回收内容保留');
              }
              throw error;
            }
            try { this.db.prepare('DELETE FROM trash WHERE id=?').run(id); }
            catch (error) { await rename(to, from).catch(() => {}); throw error; }
            return { ok: true };
          });
        });
      } catch (error: any) {
        if (error?.code === 'ENOENT' && !(error instanceof AppError)) {
          throw new AppError(409, '原所在目录不存在，请先恢复或重建上级目录');
        }
        throw error;
      }
    }));
  }
  async close() { this.db.close(); await this.upload.close(); await this.trash.close(); }
}

export function fileVersion(stat: Stats) {
  return createHash('sha256').update([stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')).digest('hex');
}

export function checkVersion(stat: Stats, expected: unknown) {
  requireValue(expected === undefined || expected === fileVersion(stat), '文件或目录已变化，请刷新后再操作', 409);
}
