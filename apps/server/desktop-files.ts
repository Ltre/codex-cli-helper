import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { AppError, requireValue, type WorkerConfig } from './common.js';
import { FileGuard, parts } from './guard.js';

const limit = 100 * 1024 ** 2;
const maxEntries = 3000;
const temporaryPrefix = '.codex-transfer-';
const digestPattern = /^[a-f0-9]{64}$/;

function desktopPath(value: unknown) {
  const names = parts(value);
  requireValue(names.every(name => !name.startsWith(temporaryPrefix) && !/[:*?"<>|]/.test(name) && !/[ .]$/.test(name)), '目录路径包含不支持的名称');
  requireValue(names.length <= 24, '目录层级过深');
  return names;
}

async function fingerprint(guard: FileGuard, relative: string) {
  const handle = await guard.read(relative);
  try {
    const { size } = await handle.stat();
    requireValue(size <= limit, '桌面文件超过100 MiB', 413);
    const hash = createHash('sha256');
    for await (const buffer of handle.createReadStream({ autoClose: false, end: limit })) hash.update(buffer);
    return { size, sha256: hash.digest('hex') };
  } finally { await handle.close(); }
}

export class DesktopFiles {
  private guard?: Promise<FileGuard>;
  private uploads = new Set<string>();
  constructor(private config: WorkerConfig, private mountInfo = () => readFile('/proc/self/mountinfo', 'utf8')) {}

  private async openGuard() {
    const root = this.config.desktopDir;
    const expected = path.join(this.config.homeDir, 'mydir/codex/desktop');
    requireValue(root === expected, '此运行环境尚未准备桌面目录', 503);
    const resolved = await realpath(root);
    requireValue(resolved === root && (await lstat(root)).uid === this.config.uid, '桌面目录身份或路径异常', 503);
    const matches = (await this.mountInfo()).split('\n').map(line => line.split(' ')).filter(fields => fields[4] === root);
    requireValue(matches.length === 1 && matches[0][5].split(',').includes('noexec'), '桌面目录未挂载为禁止执行，请联系管理员', 503);
    return new FileGuard(root).init();
  }
  private ready() {
    if (!this.guard) this.guard = this.openGuard().catch(error => {
      this.guard = undefined;
      if (error instanceof AppError) throw error;
      throw new AppError(503, '桌面目录不可用，请联系管理员');
    });
    return this.guard;
  }
  async list(folder: unknown) {
    const names = desktopPath(folder);
    requireValue(names.length === 1, '挂载目录名无效');
    const guard = await this.ready();
    const entries: { path: string; directory?: boolean; size?: number; sha256?: string }[] = [];
    const walk = async (relative: string) => guard.parent(relative, async directory => {
      const folderStat = await lstat(directory);
      requireValue(folderStat.isDirectory() && !folderStat.isSymbolicLink(), '桌面路径不是安全目录');
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isFile() || entry.name.startsWith(temporaryPrefix)) continue;
        const localPath = relative.slice(names[0].length + 1);
        const child = [localPath, entry.name].filter(Boolean).join('/');
        desktopPath(names[0] + '/' + child);
        requireValue(entries.length < maxEntries, '桌面目录超过可同步的项目数量', 413);
        if (entry.isDirectory()) { entries.push({ path: child, directory: true }); await walk(names[0] + '/' + child); }
        else entries.push({ path: child, ...await fingerprint(guard, names[0] + '/' + child) });
      }
    });
    try { await walk(names[0]); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // A concurrent rename anywhere below the root can also raise ENOENT.
      const exists = await guard.parent(names[0], file => lstat(file).then(() => true, (e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return false;
        throw e;
      }));
      requireValue(!exists, '目录正在变化，请重试', 409);
    }
    return { entries, remotePath: '~/mydir/codex/desktop/' + names[0] };
  }
  async directory(relative: unknown) {
    const names = desktopPath(relative), guard = await this.ready();
    for (let depth = 1; depth <= names.length; depth++) {
      await guard.parent(names.slice(0, depth).join('/'), async file => {
        try { await mkdir(file, { mode: 0o700 }); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          requireValue((await lstat(file)).isDirectory(), '目录位置已有文件或链接', 409);
        }
      });
    }
    return { ok: true };
  }
  async download(relative: unknown) {
    const names = desktopPath(relative);
    requireValue(names.length >= 2, '文件路径无效');
    const handle = await (await this.ready()).read(names.join('/'));
    try {
      const { size } = await handle.stat();
      requireValue(size <= limit, '桌面文件超过100 MiB', 413);
      return { size, stream: handle.createReadStream({ autoClose: true }) };
    } catch (error) { await handle.close(); throw error; }
  }
  async upload(relative: unknown, expected: unknown, sha256: unknown, input: Readable,
    quota?: import('./storage-quota.js').StorageQuota, quotaLimit = 0, expectedBytes = 0) {
    const names = desktopPath(relative), key = names.join('/');
    requireValue(names.length >= 2 && typeof sha256 === 'string' && digestPattern.test(sha256) &&
      typeof expected === 'string' && (expected === 'missing' || digestPattern.test(expected)), '文件版本无效');
    requireValue(!this.uploads.has(key) && this.uploads.size < 4, '文件正在传输，请稍后重试', 409);
    this.uploads.add(key);
    try {
      if (quota) await quota.requireUploadRoom(expectedBytes, quotaLimit);
      const guard = await this.ready();
      return await guard.parent(key, async finalPath => {
        const temporary = path.join(path.dirname(finalPath), temporaryPrefix + randomUUID());
        const hash = createHash('sha256');
        let size = 0;
        try {
          const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
          try {
            for await (const chunk of input) {
              const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              size += buffer.length;
              requireValue(size <= limit, '桌面文件超过100 MiB', 413);
              hash.update(buffer);
              let offset = 0;
              while (offset < buffer.length) {
                const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
                requireValue(bytesWritten > 0, '文件写入未完成', 507);
                offset += bytesWritten;
              }
            }
            await handle.sync();
          } finally { await handle.close(); }
          requireValue(hash.digest('hex') === sha256, '文件传输校验失败，请重试', 409);
          const publish = async () => {
          if (quota) await quota.requireUploadRoom(0, quotaLimit);
          if (expected === 'missing') {
            try { await link(temporary, finalPath); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
              throw new AppError(409, '服务器已有同名文件，请先同步');
            }
          } else {
            const current = await fingerprint(guard, key);
            requireValue(current.sha256 === expected, '服务器文件已变化，请先同步', 409);
            // Keep the prior cloud version if a local Codex edit races with replacement.
            const previous = path.join(path.dirname(finalPath), temporaryPrefix + 'previous-' + createHash('sha256').update(key).digest('hex'));
            const stagedPrevious = temporary + '-previous';
            try { await link(finalPath, stagedPrevious); await rename(stagedPrevious, previous); }
            finally { await unlink(stagedPrevious).catch(() => {}); }
            await rename(temporary, finalPath);
          }
          };
          if (quota) await quota.run(publish);
          else await publish();
          return { size, sha256 };
        } finally { await unlink(temporary).catch(() => {}); }
      });
    } finally { this.uploads.delete(key); }
  }
  async close() { await (await this.guard?.catch(() => undefined))?.close(); }
}
