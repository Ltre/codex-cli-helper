import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { opendir, lstat, readFile, readlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { createZstdDecompress } from 'node:zlib';
import type { Stats } from 'node:fs';
import type { FileGuard } from './guard.js';
import { AppError, requireValue } from './common.js';

export const imageRoot = '.codex/generated_images';
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const generated = new RegExp('^' + uuid + '/exec-' + uuid + '\\.png$', 'i');
const namePattern = new RegExp('exec-' + uuid + '\\.png', 'ig');
const directoryPattern = new RegExp('generated_images[/\\\\]+(' + uuid + ')[/\\\\]?(?=$|[\\s"\\x27;),\\]])', 'ig');
const sessionRoots = ['.codex/sessions', '.codex/archived_sessions'];
const run = promisify(execFile);
export const imagePath = (name: string) => generated.test(name);
export const identity = (stat: Stats) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.nlink].join(':');
type Entry = { relative: string; version: string; size: number };
type ImageContext = { files: Set<string>; directories: Set<string> };

export function imageMentions(value: string, context: ImageContext) {
  collectMentions(value, context, namePattern, directoryPattern);
}

function collectMentions(value: string, context: ImageContext, names: RegExp, directories: RegExp) {
  if (!/exec-|generated_images|%|\\u00/i.test(value)) return;
  const normalized = value.replace(/\\u00([a-f0-9]{2})|%([a-f0-9]{2})/gi,
    (_, json, url) => String.fromCharCode(parseInt(json ?? url, 16))).replace(/\\\//g, '/');
  for (const match of normalized.matchAll(names)) context.files.add(match[0].toLowerCase());
  for (const match of normalized.matchAll(directories)) context.directories.add(match[1].toLowerCase());
}

export async function checkedDirectory(guard: FileGuard, relative: string, baseMount: string, action: (directory: string) => Promise<void>) {
  await guard.directory(relative, async directory => {
    requireValue(await mountId(directory) === baseMount, '检测到跨挂载目录', 409);
    await action(directory);
  });
}

export async function mountId(file: FileHandle | string) {
  if (process.platform !== 'linux') return 'local';
  const fd = typeof file === 'string' ? /^\/proc\/self\/fd\/(\d+)\/\.$/.exec(file)?.[1] : file.fd;
  requireValue(fd !== undefined, '无法核对目录挂载身份', 409);
  const id = /^mnt_id:\s*(\d+)/m.exec(await readFile('/proc/self/fdinfo/' + fd, 'utf8'))?.[1];
  requireValue(id, '无法核对文件挂载身份', 409);
  return id;
}

export async function inventory(guard: FileGuard, relative: string, options: {
  accept: (name: string) => boolean; optional?: boolean; strict?: boolean; stop: () => void;
  link?: (relative: string, target: string) => void;
}) {
  const entries: Entry[] = [];
  let visited = 0;
  let mount = '';
  await guard.directory('', async directory => { mount = await mountId(directory); });
  async function walk(dir: string, depth: number) {
    requireValue(depth <= 64, '文件层级超出扫描范围', 409);
    await checkedDirectory(guard, dir, mount, async directory => {
      for await (const child of await opendir(directory)) {
        options.stop();
        requireValue(++visited <= 100_000, '文件数量超出扫描范围', 409);
        if (child.isSymbolicLink()) {
          requireValue(!options.strict, '会话目录包含链接，引用范围无法确认', 409);
          if (options.link) options.link(dir ? dir + '/' + child.name : child.name, await readlink(path.join(directory, child.name)));
          continue;
        }
        const name = dir ? dir + '/' + child.name : child.name;
        if (child.isDirectory()) await walk(name, depth + 1);
        else if (child.isFile() && options.accept(name)) {
          const stat = await lstat(path.join(directory, child.name));
          requireValue(stat.isFile(), '文件在扫描期间变化', 409);
          entries.push({ relative: name, version: identity(stat), size: stat.size });
        }
      }
    });
  }
  try { await walk(relative, 0); }
  catch (error) {
    if (!options.optional || visited || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { entries, mount };
}

export function scanDeadline(duration = 30_000) {
  const expires = Date.now() + duration;
  const check = () => requireValue(Date.now() < expires, '扫描超过时限，引用范围无法确认', 409);
  return Object.assign(check, { remaining: () => Math.max(1, expires - Date.now()) });
}

export async function nativeImages(guard: FileGuard, stop: () => void, onlyOwners?: Set<string>) {
  const versions = new Map<string, string>();
  const context: ImageContext = { files: new Set(), directories: new Set() };
  const threads = new Set<string>(), origins = new Map<string, string>();
  let scanned = 0;
  let decoded = 0;
  for (const root of sessionRoots) {
    const listing = await inventory(guard, root, { accept: () => true, optional: true, strict: true, stop });
    for (const entry of listing.entries) {
      stop();
      requireValue(/\.jsonl(?:\.zst)?$/i.test(entry.relative), '发现无法识别的会话存档格式', 409);
      versions.set(entry.relative, entry.version);
      const handle = await guard.read(entry.relative);
      try {
        requireValue(identity(await handle.stat()) === entry.version && await mountId(handle) === listing.mount, '会话文件身份已变化', 409);
        const source = handle.createReadStream({ autoClose: false, highWaterMark: 256 * 1024 });
        const decoder = entry.relative.endsWith('.zst') ? createZstdDecompress() : undefined;
        if (decoder) source.on('error', error => decoder.destroy(error));
        const stream = decoder ? source.pipe(decoder) : source;
        let tail = '', thread = '';
        const utf8 = new TextDecoder('utf-8', { fatal: true });
        const read = (raw: string) => {
          if (!raw.trim()) return;
          requireValue(raw.trimStart().startsWith('{') && raw.trimEnd().endsWith('}'), '会话记录包含无法解析的行', 409);
          let row;
          try { row = JSON.parse(raw); }
          catch { requireValue(false, '会话记录无法解析', 409); }
          const metadata = !thread, payload = row.payload;
          requireValue(typeof row.type === 'string', '会话记录格式无法确认', 409);
          if (!onlyOwners) imageMentions(raw, context);
          if (metadata) {
            requireValue(row.type === 'session_meta' && typeof payload?.id === 'string' &&
              new RegExp('^' + uuid + '$', 'i').test(payload.id), '会话 ID 无法核对', 409);
            thread = payload.id.toLowerCase(); threads.add(thread);
          }
          if (onlyOwners && !onlyOwners.has(thread)) return;
          const item = payload?.item;
          if (row.type !== 'event_msg' || payload?.type !== 'item_completed' || !item) return;
          const native = item.type === 'Extension' && item.kind === 'image_gen.generation';
          const legacy = item.type === 'ImageGeneration' || item.type === 'imageGeneration';
          if ((!native && !legacy) || item.status !== 'completed' || item.failure) return;
          const output = item.savedPath ?? item.saved_path;
          if (typeof output !== 'string') return;
          const root = (guard.root.replaceAll('\\', '/') + '/' + imageRoot + '/').toLowerCase();
          const normalized = output.replaceAll('\\', '/');
          if (!normalized.toLowerCase().startsWith(root)) return;
          const relative = normalized.slice(root.length);
          if (imagePath(relative) && relative.split('/')[0].toLowerCase() === thread) origins.set(relative, thread);
        };
        try {
          for await (const value of stream) {
            stop();
            const buffer = value as Buffer, chunk = utf8.decode(buffer, { stream: true });
            decoded += buffer.length;
            requireValue(decoded < 2 * 1024 ** 3, '历史记录超过扫描上限，引用范围无法确认', 409);
            const rows = (tail + chunk).split('\n');
            tail = rows.pop()!;
            requireValue(tail.length < 48 * 1024 ** 2, '会话记录过大，引用范围无法确认', 409);
            for (const row of rows) read(row);
          }
          tail += utf8.decode();
          requireValue(!tail.trim() && thread, '会话写入未完成或缺少元数据', 409);
          requireValue(identity(await handle.stat()) === entry.version, '会话记录在扫描期间变化', 409);
        } finally { stream.destroy(); source.destroy(); }
        scanned++;
      } finally { await handle.close(); }
    }
  }
  const verify = async () => {
    let count = 0;
    for (const root of sessionRoots) {
      const current = await inventory(guard, root, { accept: () => true, optional: true, strict: true, stop });
      for (const entry of current.entries) {
        requireValue(versions.get(entry.relative) === entry.version, '会话记录在扫描期间变化，请重新扫描', 409);
        count++;
      }
    }
    requireValue(count === versions.size, '会话记录在扫描期间变化，请重新扫描', 409);
  };
  await verify();
  return { ...context, threads, origins, scanned, verify };
}

const nativeDatabases = {
  'state_5.sqlite': { threads: ['id', 'first_user_message', 'preview', 'rollout_path'], thread_attachments: ['thread_id', 'payload'] },
  'thread_history_1.sqlite': { thread_items: ['thread_id', 'item_json'], thread_realtime_items: ['thread_id', 'item_json'],
    thread_turns: ['thread_id', 'error_json'], thread_history_projection_state: ['thread_id'] },
};

// Keep SQLite calls and row parsing in a short-lived process. It returns only identifiers needed by the reference check.
const indexReader = `
import { lstatSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const fileIdentity = (${identity});
const readMentions = (${collectMentions});
const names = ${namePattern}, directories = ${directoryPattern};
const [file, expected, spec] = process.argv.slice(1);
const stat = lstatSync(file);
if (!stat.isFile() || fileIdentity(stat) !== expected || realpathSync(file) !== file) process.exit(2);
const db = new DatabaseSync(file, { readOnly: true, timeout: 0 });
const threads = new Set(), context = { files: new Set(), directories: new Set() };
try {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;');
  let bytes = 0;
  for (const [table, columns] of Object.entries(JSON.parse(spec))) {
    const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(table);
    if (typeof schema?.sql !== 'string' || !/^CREATE TABLE/i.test(schema.sql)) process.exit(3);
    const available = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => row.name));
    if (!columns.every(column => available.has(column))) process.exit(3);
    for (const row of db.prepare('SELECT ' + columns.join(',') + ' FROM ' + table).iterate()) {
      const id = row.thread_id ?? row.id;
      if (typeof id === 'string') threads.add(id.toLowerCase());
      for (const column of columns) {
        const value = row[column];
        if (value === null) continue;
        if (typeof value !== 'string') process.exit(3);
        bytes += Buffer.byteLength(value);
        if (bytes >= 512 * 1024 ** 2) process.exit(4);
        readMentions(value, context, names, directories);
      }
    }
  }
} finally { db.close(); }
process.stdout.write(JSON.stringify({ threads: [...threads], files: [...context.files], directories: [...context.directories] }));`;

export async function indexedImageReferences(guard: FileGuard, context: ImageContext, threads: Set<string>,
  stop: ReturnType<typeof scanDeadline>) {
  const names = Object.keys(nativeDatabases);
  const signatures = async () => {
    const stamps = new Map<string, string>();
    await guard.directory('.codex', async directory => {
      for await (const child of await opendir(directory)) {
        stop();
        if (/^(?:state|thread_history)_\d+\.sqlite$/.test(child.name))
          requireValue(names.includes(child.name), '原生历史索引版本未验证', 409);
        if (!names.some(name => child.name === name || child.name === name + '-wal' || child.name === name + '-shm')) continue;
        const stat = await lstat(path.join(directory, child.name));
        requireValue(stat.isFile() && stat.nlink === 1, '原生历史索引文件身份无法确认', 409);
        // Read-only SQLite can create empty WAL sidecars. Only a WAL with data can change the references.
        if (!child.name.endsWith('-shm') && (!child.name.endsWith('-wal') || stat.size > 0)) stamps.set(child.name, identity(stat));
      }
    });
    return stamps;
  };
  const before = await signatures();
  for (const [file, tables] of Object.entries(nativeDatabases)) {
    if (!before.has(file)) {
      requireValue(!before.has(file + '-wal'), '原生历史索引缺少主文件', 409);
      continue;
    }
    await guard.directory('.codex', async directory => {
      const expected = before.get(file)!;
      requireValue(identity(await lstat(path.join(directory, file))) === expected, '原生历史索引在扫描期间变化', 409);
      stop();
      const result = await run(process.execPath, ['--input-type=module', '-e', indexReader, path.join(guard.root, '.codex', file),
        expected, JSON.stringify(tables)], { timeout: stop.remaining(), maxBuffer: 8 * 1024 ** 2 }).catch((error: any) => {
        const reason = error.code === 2 ? '索引文件身份变化' : error.code === 3 ? '索引表结构或记录类型不兼容' :
          error.code === 4 ? '索引扫描数据超过 512 MiB' : error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? '引用清单超过输出上限' :
          error.killed ? '索引扫描耗尽本次时间预算' : /SQLITE_BUSY|database is locked/i.test(error.stderr ?? '') ? '索引当前被占用' : '索引读取失败';
        throw new AppError(409, '原生历史索引未能完整扫描，引用范围无法确认（' + file + ' · ' + reason + '）', 'IMAGE_INDEX_SCAN_FAILED');
      });
      stop();
      const found = JSON.parse(result.stdout) as { threads: string[]; files: string[]; directories: string[] };
      for (const id of found.threads) threads.add(id);
      for (const name of found.files) context.files.add(name);
      for (const name of found.directories) context.directories.add(name);
    });
  }
  const verify = async () => {
    const after = await signatures();
    requireValue(before.size === after.size && [...before].every(([name, version]) => after.get(name) === version),
      '原生历史索引在扫描期间变化，请重新扫描', 409);
  };
  await verify();
  return verify;
}

export async function digestFile(guard: FileGuard, file: Entry, mount: string, stop: () => void) {
  const handle = await guard.read(file.relative);
  try {
    requireValue(identity(await handle.stat()) === file.version && await mountId(handle) === mount, '图片文件在扫描期间变化', 409);
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) { stop(); hash.update(chunk); }
    requireValue(identity(await handle.stat()) === file.version, '图片文件在扫描期间变化', 409);
    return hash.digest('hex');
  } finally { await handle.close(); }
}
