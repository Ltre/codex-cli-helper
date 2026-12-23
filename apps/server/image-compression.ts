import { randomUUID } from 'node:crypto';
import { link, lstat, opendir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileTypeFromBuffer } from 'file-type';
import sharp from 'sharp';
import { AppError, requireValue } from './common.js';
import { checkVersion, type Files, webUploadLimit } from './files.js';
import { parts } from './guard.js';
import { isPaidOperation } from './paid-slots.js';

const raster = /\.(?:png|jpe?g|webp|gif|avif|tiff?|bmp)$/i;
const readableImages = new Set(['png', 'jpg', 'webp', 'gif', 'avif', 'tif', 'bmp']);
const maxPixels = 40_000_000;

function bmpInput(buffer: Buffer) {
  requireValue(buffer.length >= 54 && buffer.readUInt32LE(14) >= 40, '不支持此 BMP 文件头', 415);
  const offset = buffer.readUInt32LE(10), width = buffer.readInt32LE(18), height = buffer.readInt32LE(22);
  const rows = Math.abs(height), bits = buffer.readUInt16LE(28), pixelBytes = bits / 8;
  requireValue(width > 0 && rows > 0 && width * rows <= maxPixels && (bits === 24 || bits === 32) &&
    buffer.readUInt16LE(26) === 1 && buffer.readUInt32LE(30) === 0 && offset >= 14 + buffer.readUInt32LE(14),
    '仅支持非压缩的 24 位或 32 位 BMP', 415);
  const stride = Math.ceil(width * pixelBytes / 4) * 4;
  requireValue(offset + stride * rows <= buffer.length, 'BMP 像素数据不完整', 415);
  const rgb = Buffer.alloc(width * rows * 3);
  for (let y = 0; y < rows; y++) {
    let source = offset + (height > 0 ? rows - 1 - y : y) * stride;
    for (let x = 0, destination = y * width * 3; x < width; x++, source += pixelBytes, destination += 3) {
      rgb[destination] = buffer[source + 2];
      rgb[destination + 1] = buffer[source + 1];
      rgb[destination + 2] = buffer[source];
    }
  }
  return sharp(rgb, { raw: { width, height: rows, channels: 3 }, limitInputPixels: maxPixels });
}
type SelectedFile = { path: string; version: string };
export type CompressionSpec = { path: string; version: string; scale: number; quality: number; pngOnly: boolean; selection?: SelectedFile[] };
export type CompressionProgress = { done: number; skipped: number; total: number; destination: string | null;
  state: 'running' | 'done' | 'failed' | 'cancelled'; error: string | null };

export function compressionSpec(body: any): CompressionSpec {
  const validVersion = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const list = body?.selection;
  const source = parts(body?.path, list !== undefined).join('/');
  const { scale, quality } = body;
  requireValue(Number.isInteger(scale) && scale >= 1 && scale <= 100 &&
    Number.isInteger(quality) && quality >= 1 && quality <= 100, '缩小比例和压缩质量须为 1–100');
  if (list !== undefined) {
    requireValue(Array.isArray(list) && list.length >= 1 && list.length <= 200, '请选择 1 到 200 个文件或目录');
    const selection: SelectedFile[] = list.map(item => {
      const relative = parts(item?.path).join('/');
      const parent = relative.split('/').slice(0, -1).join('/');
      requireValue(parent === source && validVersion(item?.version), '所选项不在当前目录或文件版本无效');
      return { path: relative, version: item.version };
    });
    requireValue(new Set(selection.map(item => item.path)).size === selection.length, '所选文件或目录重复');
    return { path: source, version: '', scale, quality, pngOnly: false, selection };
  }
  requireValue(validVersion(body?.version), '源文件版本无效');
  return { path: source, version: body.version, scale, quality, pngOnly: body.pngOnly === true };
}

export class ImageCompression {
  private running = new Map<string, { controller: AbortController; completion: Promise<void> }>();
  constructor(private files: Files, private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS image_compression_work(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL, total INTEGER NOT NULL,
      done INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0, destination TEXT, error TEXT);
      UPDATE image_compression_work SET state='failed', error='运行环境已重启，已保留输出' WHERE state='running';`);
  }
  private async inventory(sources: string[], pngOnly: boolean, signal?: AbortSignal) {
    const paths: string[] = [];
    let count = 0;
    const walk = async (relative: string, depth: number) => {
      signal?.throwIfAborted();
      requireValue(++count <= 20_000 && depth <= 64, '目录超过单次压缩的文件数量或深度上限', 413);
      const info = await this.files.upload.parent(relative, file => lstat(file));
      if (!info.isDirectory()) {
        requireValue(info.isFile(), '目录包含链接或特殊文件，无法安全复制', 415);
        if ((pngOnly ? /\.png$/i : raster).test(relative)) paths.push(relative);
        return;
      }
      await this.files.upload.directory(relative, async directory => {
        for await (const entry of await opendir(directory)) {
          if (!entry.name.startsWith('.upload-')) await walk(relative + '/' + entry.name, depth + 1);
        }
      });
    };
    for (const source of sources) await walk(source, 0);
    return paths;
  }
  async quote(spec: CompressionSpec) {
    if (spec.selection) {
      for (const row of spec.selection) await this.checkSelected(row);
      const images = await this.inventory(spec.selection.map(row => row.path), false);
      requireValue(images.length, '没有可压缩的图片');
      return { total: images.length, directory: true };
    }
    const stat = await this.files.upload.parent(spec.path, file => lstat(file));
    checkVersion(stat, spec.version);
    const images = await this.inventory([spec.path], spec.pngOnly);
    requireValue(images.length, spec.pngOnly ? '没有可转换的 PNG 图片' : '没有可压缩的图片');
    return { total: images.length, directory: stat.isDirectory() };
  }
  status(owner: string, id: string) {
    requireValue(isPaidOperation(id), '压缩任务标识无效');
    const row = this.db.prepare('SELECT state,total,done,skipped,destination,error FROM image_compression_work WHERE id=? AND owner=?').get(id, owner);
    requireValue(row, '压缩任务不存在', 404);
    return row as CompressionProgress;
  }
  start(owner: string, id: string, spec: CompressionSpec, total: number, quota: number) {
    requireValue(isPaidOperation(id) && Number.isSafeInteger(total) && total >= 1 && total <= 20_000 &&
      Number.isSafeInteger(quota) && quota > 0, '压缩任务参数无效');
    if (this.db.prepare('SELECT 1 FROM image_compression_work WHERE id=?').get(id)) return this.status(owner, id);
    requireValue(this.running.size < 2, '正在执行的压缩任务较多', 429);
    this.db.prepare("INSERT INTO image_compression_work(id,owner,state,total) VALUES(?,?,'running',?)").run(id, owner, total);
    const controller = new AbortController();
    const completion = this.process(id, spec, total, quota, controller.signal).finally(() => this.running.delete(id));
    this.running.set(id, { controller, completion });
    return this.status(owner, id);
  }
  cancel(owner: string, id: string) {
    const state = this.status(owner, id);
    this.running.get(id)?.controller.abort();
    return state;
  }
  async close() {
    for (const job of this.running.values()) job.controller.abort();
    await Promise.allSettled([...this.running.values()].map(job => job.completion));
  }
  private async checkSelected(row: SelectedFile) {
    const info = await this.files.upload.parent(row.path, file => lstat(file));
    checkVersion(info, row.version);
    requireValue(info.isFile() || info.isDirectory(), '只能压缩普通文件或目录', 415);
    return info;
  }
  private async copySelection(id: string, spec: CompressionSpec, quota: number, signal: AbortSignal) {
    for (const row of spec.selection!) { signal.throwIfAborted(); await this.checkSelected(row); }
    const digits = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Singapore', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    let destination = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      signal.throwIfAborted();
      const fields = Object.fromEntries(digits.formatToParts(new Date()).map(part => [part.type, part.value]));
      destination = path.posix.join(spec.path, '压图(多选)-' + fields.year + fields.month + fields.day + fields.hour + fields.minute + fields.second);
      try { await this.files.mkdir(destination); break; }
      catch (error: any) {
        if (attempt === 2 || error.code !== 'EEXIST') throw error;
        await new Promise(resolve => setTimeout(resolve, 1000 - Date.now() % 1000 + 10));
      }
    }
    this.db.prepare('UPDATE image_compression_work SET destination=? WHERE id=?').run(destination, id);
    for (const row of spec.selection!) {
      signal.throwIfAborted();
      await this.files.copyEntry(row.path, destination + '/' + path.posix.basename(row.path), row.version, quota, signal);
    }
    return destination;
  }
  private async process(id: string, spec: CompressionSpec, total: number, quota: number, signal: AbortSignal) {
    try {
      let source = spec.path;
      let directory = Boolean(spec.selection);
      if (spec.selection) source = await this.copySelection(id, spec, quota, signal);
      else {
        directory = (await this.checkSelected(spec)).isDirectory();
        if (directory) {
          const destination = await this.withName(source, true, name => this.files.copyEntry(source, name, spec.version, quota, signal));
          this.db.prepare('UPDATE image_compression_work SET destination=? WHERE id=?').run(destination, id);
          source = destination;
        }
      }
      const images = await this.inventory([source], spec.pngOnly, signal);
      requireValue(images.length <= total, '源目录新增了图片，请重新提交以核对费用', 409);
      for (const image of images) {
        signal.throwIfAborted();
        try {
          const output = await this.compress(image, spec, directory, quota, signal);
          this.db.prepare('UPDATE image_compression_work SET done=done+1,destination=COALESCE(destination,?) WHERE id=?').run(output, id);
        } catch (error: any) {
          if (signal.aborted || error.code === 'STORAGE_QUOTA') throw error;
          this.db.prepare('UPDATE image_compression_work SET skipped=skipped+1 WHERE id=?').run(id);
        }
      }
      const done = this.db.prepare('SELECT done FROM image_compression_work WHERE id=?').get(id)?.done;
      requireValue(done, '所选图片无法解码或已发生变化，未生成 JPG', 422);
      this.db.prepare("UPDATE image_compression_work SET state='done' WHERE id=?").run(id);
    } catch (error) {
      this.db.prepare('UPDATE image_compression_work SET state=?, error=? WHERE id=?')
        .run(signal.aborted ? 'cancelled' : 'failed', signal.aborted ? null :
          error instanceof AppError ? error.message : '图片压缩未完成，已保留输出', id);
    }
  }
  private async withName(source: string, directory: boolean, publish: (relative: string) => Promise<void>) {
    const name = path.posix.basename(source), parent = path.posix.dirname(source);
    const stem = directory ? name : name.slice(0, -path.posix.extname(name).length);
    for (let index = 1; index <= 10_000; index++) {
      const suffix = '_compress_' + index + (directory ? '' : '.jpg');
      const chars = Array.from(stem);
      while (Buffer.byteLength(chars.join('') + suffix) > 255) chars.pop();
      const relative = path.posix.join(parent, chars.join('') + suffix);
      const exists = await this.files.upload.parent(relative, file => lstat(file).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      }));
      if (exists) continue;
      try { await publish(relative); return relative; }
      catch (error: any) { if (error.code !== 'EEXIST') throw error; }
    }
    throw new AppError(409, '压缩输出名称已用完');
  }
  private async compress(source: string, spec: CompressionSpec, withinCopy: boolean, quota: number, signal: AbortSignal) {
    const handle = await this.files.upload.read(source);
    try {
      const before = await handle.stat();
      requireValue(before.size > 0 && before.size <= webUploadLimit, '图片超出单文件处理上限', 413);
      const buffer = Buffer.alloc(before.size);
      for (let start = 0; start < buffer.length;) {
        const { bytesRead } = await handle.read(buffer, start, buffer.length - start, start);
        requireValue(bytesRead > 0, '图片在读取期间变化', 409);
        start += bytesRead;
      }
      const content = await fileTypeFromBuffer(buffer);
      requireValue(content && readableImages.has(content.ext) && (!spec.pngOnly || content.ext === 'png'), '图片类型无法确认', 415);
      const input = content.ext === 'bmp' ? bmpInput(buffer) : sharp(buffer, { failOn: 'error', limitInputPixels: maxPixels });
      const meta = await input.metadata();
      requireValue(meta.width && meta.height, '图片尺寸无法确认', 422);
      const width = (meta.orientation ?? 1) >= 5 ? meta.height : meta.width;
      const data = await input.rotate().flatten({ background: '#ffffff' })
        .resize({ width: Math.max(1, Math.round(width * spec.scale / 100)), withoutEnlargement: true })
        .jpeg({ quality: spec.quality }).toBuffer();
      const publish = async (destination: string) => this.files.quota.run(async () => {
        signal.throwIfAborted();
        await this.files.quota.requireRoom(withinCopy ? Math.max(0, data.length - before.size) : data.length, quota);
        signal.throwIfAborted();
        await this.files.upload.parent(source, async original => {
          const current = await lstat(original);
          requireValue(current.dev === before.dev && current.ino === before.ino && current.ctimeMs === before.ctimeMs,
            '图片在压缩期间变化', 409);
          await this.files.upload.parent(destination, async file => {
            const tmp = path.join(path.dirname(file), '.upload-' + randomUUID());
            await writeFile(tmp, data, { mode: 0o600, flag: 'wx' });
            try {
              signal.throwIfAborted();
              if (source === destination) await rename(tmp, file);
              else {
                await link(tmp, file);
                if (withinCopy) {
                  try { await unlink(original); }
                  catch (error) { await unlink(file); throw error; }
                }
              }
            } finally { await unlink(tmp).catch(() => {}); }
          });
        });
      });
      if (!withinCopy) return this.withName(source, false, publish);
      const destination = source.replace(/\.[^.\/]+$/, '.jpg');
      try { await publish(destination); return destination; }
      catch (error: any) {
        if (error.code !== 'EEXIST') throw error;
        return this.withName(source, false, publish);
      }
    } finally { await handle.close(); }
  }
}
