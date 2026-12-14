import { constants } from 'node:fs';
import { open, unlink, statfs } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { checkUploadName, Files, webUploadLimit } from './files.js';
import { defaultStorageQuota } from './storage-quota.js';
import { AppError, privateDirectory, requireValue } from './common.js';
import { FileGuard } from './guard.js';

const chunkSize = 2 * 1024 ** 2;
const lifetime = 24 * 60 * 60_000;
type Upload = { id: string; owner: string; name: string; mime: string; size: number; received: number; touched: number; target: string; result: string | null };

export class ChunkUploads {
  private directory: string;
  private guard?: Promise<FileGuard>;
  private sweeping?: Promise<void>;
  private active = new Set<string>();
  private timer: ReturnType<typeof setInterval>;
  constructor(private files: Files) {
    this.directory = path.join(files.config.homeDir, 'mydir', 'codex', 'upload-chunks');
    files.db.exec(`CREATE TABLE IF NOT EXISTS chunk_uploads(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
      size INTEGER NOT NULL, received INTEGER NOT NULL DEFAULT 0, touched INTEGER NOT NULL,
      target TEXT NOT NULL, result TEXT
    )`);
    this.timer = setInterval(() => { void this.cleanExpired().catch(() => {}); }, lifetime);
    this.timer.unref();
    if (files.db.prepare('SELECT 1 FROM chunk_uploads LIMIT 1').get()) void this.cleanExpired().catch(() => {});
  }
  private root() {
    return this.guard ??= privateDirectory(this.directory).then(() => new FileGuard(this.directory).init()).catch(error => {
      this.guard = undefined;
      throw error;
    });
  }
  private entry(owner: string, id: unknown) {
    requireValue(typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id), '上传标识无效');
    const entry = this.files.db.prepare('SELECT * FROM chunk_uploads WHERE id=? AND owner=?').get(id, owner) as Upload | undefined;
    requireValue(entry, '该上传已过期或不存在，请重新选择文件', 404);
    return entry;
  }
  async start(owner: string, body: any, quota = defaultStorageQuota) {
    requireValue(/^[a-f0-9]{32}$/.test(owner) && typeof body?.id === 'string' && /^[a-f0-9-]{36}$/.test(body.id), '上传标识无效');
    const id = body.id, name = checkUploadName(body.name), size = body.size, mime = body.mime || 'application/octet-stream';
    requireValue(Number.isSafeInteger(size) && size >= 0 && size <= webUploadLimit, '单个文件不得超过 50 MB', 413);
    requireValue(typeof mime === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mime) && mime.length <= 128, '上传类型无效');
    const existing = this.files.db.prepare('SELECT * FROM chunk_uploads WHERE id=?').get(id) as Upload | undefined;
    if (existing) {
      requireValue(existing.owner === owner && existing.name === name && existing.size === size && existing.mime === mime, '上传标识已被使用', 409);
      if (this.active.has(id)) throw new AppError(409, '上一个分片仍在处理，请重试', 'CHUNK_BUSY');
      this.files.db.prepare('UPDATE chunk_uploads SET touched=? WHERE id=?').run(Date.now(), id);
      return { id, received: existing.received, chunkSize };
    }
    await this.files.quota.requireUploadRoom(size, quota);
    await this.root();
    const free = await statfs(this.directory);
    requireValue(Number(free.bavail) * Number(free.bsize) > size * 2 + 1024 ** 2, '磁盘剩余空间不足', 507);
    const target = await this.files.stagedDestination(id, name, body.directory);
    const count = this.files.db.prepare('SELECT count(*) AS n FROM chunk_uploads WHERE result IS NULL').get()!.n;
    requireValue(Number(count) < 32, '待完成上传已达上限，请完成已有上传或稍后重试', 429);
    this.files.db.prepare('INSERT OR IGNORE INTO chunk_uploads(id,owner,name,mime,size,touched,target) VALUES(?,?,?,?,?,?,?)').run(id, owner, name, mime, size, Date.now(), target);
    const entry = this.entry(owner, id);
    requireValue(entry.name === name && entry.size === size && entry.mime === mime, '上传标识已被使用', 409);
    return { id, received: entry.received, chunkSize };
  }
  async append(owner: string, id: unknown, offset: number, stream: Readable) {
    return this.withEntry(owner, id, async entry => {
      requireValue(Number.isSafeInteger(offset) && offset >= 0 && offset < entry.size && offset % chunkSize === 0, '分片位置无效');
      requireValue(offset <= entry.received, '请按顺序上传分片', 409);
      const expected = Math.min(chunkSize, entry.size - offset), buffers: Buffer[] = [];
      let length = 0;
      for await (const data of stream) {
        const bytes = Buffer.from(data);
        length += bytes.length;
        requireValue(length <= expected, '分片超过预期大小', 413);
        buffers.push(bytes);
      }
      requireValue(length === expected, '分片未传输完整，请重试');
      if (offset < entry.received) return { received: entry.received };
      await (await this.root()).parent(entry.id, async file => {
        const handle = await open(file, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0), 0o600);
        try {
          const stat = await handle.stat();
          requireValue(stat.isFile() && stat.nlink === 1 && stat.size >= offset, '分片临时文件已改变', 409);
          await handle.truncate(offset);
          const buffer = Buffer.concat(buffers, length);
          for (let written = 0; written < length;) {
            const result = await handle.write(buffer, written, length - written, offset + written);
            requireValue(result.bytesWritten, '磁盘写入未完成', 507);
            written += result.bytesWritten;
          }
          await handle.sync();
        } finally { await handle.close(); }
      });
      const received = offset + length;
      this.files.db.prepare('UPDATE chunk_uploads SET received=?,touched=? WHERE id=?').run(received, Date.now(), entry.id);
      return { received };
    });
  }
  async finish(owner: string, id: unknown, quota = defaultStorageQuota) {
    return this.withEntry(owner, id, async entry => {
      if (entry.result) return { ...JSON.parse(entry.result), replayed: true };
      requireValue(entry.received === entry.size, '文件分片尚未传完', 409);
      const root = await this.root();
      const handle = entry.size ? await root.read(entry.id) : undefined;
      const stream = handle?.createReadStream();
      const input = stream || Readable.from([]);
      try {
        const staged = await handle?.stat();
        if (staged) requireValue(staged.size === entry.size, '分片数据已改变，请重新上传', 409);
        const duplicateBytes = staged ? (process.platform === 'linux' ? staged.blocks * 512 : staged.size) : 0;
        const value = await this.files.save(input, entry.name, entry.mime, entry.size, undefined,
          { id: entry.id, path: entry.target, duplicateBytes }, quota);
        this.files.db.prepare('UPDATE chunk_uploads SET result=?,touched=? WHERE id=?').run(JSON.stringify(value), Date.now(), entry.id);
        await root.parent(entry.id, file => unlink(file)).catch(() => {});
        return value;
      } finally { stream?.destroy(); await handle?.close().catch(() => {}); }
    });
  }
  private async withEntry<T>(owner: string, id: unknown, action: (entry: Upload) => Promise<T>) {
    const entry = this.entry(owner, id);
    if (this.active.has(entry.id)) throw new AppError(409, '上一个分片仍在处理，请重试', 'CHUNK_BUSY');
    this.active.add(entry.id);
    try {
      this.files.db.prepare('UPDATE chunk_uploads SET touched=? WHERE id=?').run(Date.now(), entry.id);
      return await action(entry);
    } finally { this.active.delete(entry.id); }
  }
  private async sweep() {
    const expired = this.files.db.prepare('SELECT id FROM chunk_uploads WHERE touched<?').all(Date.now() - lifetime) as { id: string }[];
    for (const { id } of expired) {
      if (this.active.has(id)) continue;
      this.active.add(id);
      try {
        await (await this.root()).parent(id, file => unlink(file)).catch(error => { if (error.code !== 'ENOENT') throw error; });
        this.files.db.prepare('DELETE FROM chunk_uploads WHERE id=?').run(id);
      } finally { this.active.delete(id); }
    }
  }
  cleanExpired() {
    return this.sweeping ??= this.sweep().finally(() => { this.sweeping = undefined; });
  }
  async close() { clearInterval(this.timer); await this.sweeping?.catch(() => {}); await (await this.guard?.catch(() => undefined))?.close(); }
}
