import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, unlinkSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { requireValue } from './common.js';
import type { FileGuard } from './guard.js';
import { checkedDirectory, digestFile, identity, imageMentions, imagePath, imageRoot, indexedImageReferences, inventory,
  nativeImages, scanDeadline } from './generated-image-history.js';

type Snapshot = { relative: string; version: string; sha: string; size: number };
type Candidate = { id: string; native: string; original: Snapshot; export: Snapshot; originThread: string };
type Result = { id: string; title: string; status: string; message: string };
type ImageInspection = ReturnType<GeneratedImages['inspect']> extends Promise<infer T> ? T : never;
const photo = /\.(?:png|webp|jpe?g|avif)$/i;
const maxImageBytes = 64 * 1024 ** 2;
const maxBatch = 10;

export class GeneratedImages {
  private pending = false;
  private previews = new Map<string, { expires: number; entries: Map<string, Candidate> }>();
  private plans = new Map<string, { owner: string; expires: number; selection: Candidate[] }>();
  constructor(private db: DatabaseSync, private home: FileGuard, private upload: FileGuard, private uid: number,
    private deletedThreads: (owner: string) => Set<string>, private savedWebTurns: () => Iterable<string>) {
    db.exec('CREATE TABLE IF NOT EXISTS generated_image_origins(path TEXT PRIMARY KEY, thread TEXT NOT NULL, sha TEXT NOT NULL, version TEXT NOT NULL)');
  }

  async rememberBeforeDelete(threads: Set<string>) {
    const stop = scanDeadline(12_000);
    const files: { entries: { relative: string; version: string; size: number }[]; mount: string }[] = [];
    for (const thread of threads) {
      if (!/^[0-9a-f-]{36}$/.test(thread)) continue;
      const listing = await inventory(this.home, imageRoot + '/' + thread,
        { accept: name => imagePath(name.slice(imageRoot.length + 1)), optional: true, stop });
      if (listing.entries.length) files.push(listing);
    }
    if (!files.length) return;
    const history = await nativeImages(this.home, stop, threads);
    const save = this.db.prepare('INSERT OR IGNORE INTO generated_image_origins VALUES(?,?,?,?)');
    for (const { entries, mount } of files) {
      for (const entry of entries) {
        const relative = entry.relative.slice(imageRoot.length + 1), owner = history.origins.get(relative);
        if (!owner || entry.size <= 0 || entry.size > maxImageBytes) continue;
        const sha = await digestFile(this.home, entry, mount, stop);
        save.run(relative, owner, sha, entry.version);
      }
    }
  }

  private async inspect(owner: string) {
    const stop = scanDeadline();
    const { entries: cache, mount } = await inventory(this.home, imageRoot, { accept: name => photo.test(name),
      optional: true, stop });
    requireValue(cache.length <= 2500, '生图数量超过单次扫描上限', 409);
    const sizes = new Set(cache.filter(file => file.size > 0 && file.size <= maxImageBytes).map(file => file.size));
    const absoluteImageRoot = path.join(this.home.root, imageRoot);
    const history = await nativeImages(this.home, stop);
    const uploadLinks = new Map<string, string>();
    const exports = await inventory(this.upload, '', { accept: name => photo.test(name), stop, link: (name, target) => uploadLinks.set(name, target) });
    let referencedRoot = false;
    for (const [name, target] of uploadLinks) {
      const absoluteTarget = path.resolve(this.upload.root, path.dirname(name), target);
      if (absoluteTarget === absoluteImageRoot || absoluteImageRoot.startsWith(absoluteTarget + path.sep)) referencedRoot = true;
      imageMentions(absoluteTarget.replaceAll('\\', '/'), history);
    }
    const verifyIndexes = await indexedImageReferences(this.home, history, history.threads, stop);
    for (const turn of this.savedWebTurns()) { stop(); imageMentions(turn, history); }
    const exportBySize = new Map<number, typeof exports.entries>();
    for (const match of exports.entries) {
      if (!sizes.has(match.size)) continue;
      const group = exportBySize.get(match.size) ?? [];
      if (!group.length) exportBySize.set(match.size, group);
      group.push(match);
    }
    const deleted = this.deletedThreads(owner), duplicates = new Map<string, string>();
    const candidateMap = new Map<string, Candidate>();
    const info: { id: string; image: string; bytes: number; origin?: string; duplicate?: string; state: string; selectable: boolean }[] = [];
    const origins = this.db.prepare('SELECT thread,sha,version FROM generated_image_origins WHERE path=?');
    for (const file of cache) {
      stop();
      const relative = file.relative.slice(imageRoot.length + 1);
      const id = createHash('sha256').update(relative).digest('hex');
      const item: (typeof info)[number] = { id, image: relative, bytes: file.size, state: '归属待核对', selectable: false };
      info.push(item);
      if (!imagePath(relative)) continue;
      const name = path.posix.basename(relative).toLowerCase(), folder = relative.split('/')[0].toLowerCase();
      const recorded = origins.get(relative);
      const provenance = history.origins.get(relative) ?? (recorded?.version === file.version ? String(recorded.thread) : undefined);
      const referenced = referencedRoot || history.files.has(name) || history.directories.has(folder) || history.threads.has(folder);
      item.origin = provenance;
      item.state = referenced ? '仍有会话引用或归属会话仍保留' : provenance ? '网盘未找到相同成品' : '归属待核对';
      if (!exportBySize.has(file.size)) continue;
      const sha = await digestFile(this.home, file, mount, stop);
      for (const entry of exportBySize.get(file.size)!) {
        const old = duplicates.get(entry.relative);
        const digest = old ?? await digestFile(this.upload, entry, exports.mount, stop);
        duplicates.set(entry.relative, digest);
        if (digest !== sha || entry.version === file.version) continue;
        item.duplicate = entry.relative;
        if (referenced || !provenance || !deleted.has(provenance) || recorded?.sha !== sha || !file.version.endsWith(':1')) {
          if (!referenced) item.state = provenance ? '仍需确认来源会话已永久删除及文件身份' : '归属待核对';
          break;
        }
        item.state = '已确认无引用，可清理副本';
        item.selectable = true;
        candidateMap.set(id, { id, native: relative, original: { ...file, sha }, export: { ...entry, sha }, originThread: provenance });
        break;
      }
    }
    const verify = async () => {
      await history.verify();
      await verifyIndexes();
      let matchedLinks = 0;
      await inventory(this.upload, '', { accept: () => false, stop, link: (name, target) => {
        requireValue(uploadLinks.get(name) === target, '网盘链接在扫描期间变化', 409);
        matchedLinks++;
      } });
      requireValue(matchedLinks === uploadLinks.size, '网盘链接在扫描期间变化', 409);
    };
    await verify();
    return { info, candidateMap, scanned: history.scanned, mount, exportMount: exports.mount, verify, stop };
  }

  async scan(owner: string) {
    requireValue(!this.pending, '已有生图扫描正在运行', 409);
    this.pending = true;
    try {
      const snapshot = await this.inspect(owner);
      const now = Date.now();
      for (const [key, preview] of this.previews) if (preview.expires <= now) this.previews.delete(key);
      this.previews.set(owner, { expires: now + 5 * 60_000, entries: snapshot.candidateMap });
      return { entries: snapshot.info, scanned: snapshot.scanned, at: now };
    } finally { this.pending = false; }
  }

  prepare(owner: string, ids: unknown) {
    requireValue(Array.isArray(ids) && ids.length >= 1 && ids.length <= maxBatch &&
      ids.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)), '请选择最多 10 个已确认的生图副本');
    const preview = this.previews.get(owner), now = Date.now();
    requireValue(preview && preview.expires > now, '扫描结果已过期，请重新扫描', 409);
    const selection = [...new Set(ids as string[])].map(id => {
      const candidate = preview.entries.get(id);
      requireValue(candidate, '生图副本尚未通过核对或不属于此环境', 409);
      return candidate;
    });
    for (const [id, plan] of this.plans) if (plan.expires <= now) this.plans.delete(id);
    requireValue(this.plans.size < 20, '待确认计划过多，请稍后重试', 409);
    const id = randomUUID(), expires = now + 120_000;
    this.plans.set(id, { owner, expires, selection });
    return { id, expires, entries: selection.map(row => ({ image: row.native, export: row.export.relative, bytes: row.original.size })) };
  }

  async clean(owner: string, id: string, active: () => Promise<boolean>, save: (result: Result) => void) {
    const plan = this.plans.get(id);
    requireValue(plan?.owner === owner && plan.expires > Date.now(), '生图清理计划失效，请重新扫描', 409);
    requireValue(!this.pending, '已有生图扫描正在运行', 409);
    this.pending = true;
    this.plans.delete(id);
    this.previews.delete(owner);
    try {
      requireValue(!await active(), '检测到活动终端或 Codex 进程，请稍后重试', 409);
      const snapshot = await this.inspect(owner);
      await snapshot.verify();
      for (const item of plan.selection) {
        try {
          const latest = snapshot.candidateMap.get(item.id);
          requireValue(latest?.original.version === item.original.version && latest.original.sha === item.original.sha &&
            latest.export.relative === item.export.relative && latest.export.version === item.export.version &&
            latest.export.sha === item.export.sha && latest.originThread === item.originThread, '图片、引用状态或网盘成品已变化', 409);
          await this.unlinkDuplicate(item, snapshot, active);
          save({ id: item.id, title: item.native, status: '完成', message: '已清理确认无引用的副本' });
        } catch {
          save({ id: item.id, title: item.native, status: '跳过', message: '身份、引用或使用状态未通过复核，请重新扫描' });
        }
      }
    } finally { this.pending = false; }
  }

  private async unlinkDuplicate(item: Candidate, snapshot: ImageInspection, active: () => Promise<boolean>) {
    const source = item.original.relative, destination = item.export.relative;
    requireValue(await digestFile(this.home, item.original, snapshot.mount, snapshot.stop) === item.original.sha &&
      await digestFile(this.upload, item.export, snapshot.exportMount, snapshot.stop) === item.original.sha,
      '生图或网盘成品内容已变化', 409);
    await snapshot.verify();
    requireValue(!await active(), '检测到正在使用的 Codex', 409);
    await checkedDirectory(this.home, path.posix.dirname(source), snapshot.mount, directory =>
      checkedDirectory(this.upload, path.posix.dirname(destination) === '.' ? '' : path.posix.dirname(destination), snapshot.exportMount, async exportDir => {
        const file = path.join(directory, path.posix.basename(source));
        const protectedFile = path.join(exportDir, path.posix.basename(destination));
        const current = lstatSync(file), copy = lstatSync(protectedFile);
        requireValue(current.isFile() && current.nlink === 1 && current.uid === this.uid && copy.isFile() && copy.uid === this.uid &&
          (current.dev !== copy.dev || current.ino !== copy.ino) && identity(current) === item.original.version &&
          identity(copy) === item.export.version, '生图或网盘成品身份已变化', 409);
        unlinkSync(file);
      }));
  }
}
