import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { AppError, requireValue, type WorkerConfig } from './common.js';
import { parts, type FileGuard } from './guard.js';
import { imageRoot, identity } from './generated-image-history.js';

export function generatedPreviewRoot(config: WorkerConfig) {
  const relative = path.relative(config.homeDir, config.generatedImagesDir ?? path.join(config.homeDir, imageRoot));
  requireValue(relative && !path.isAbsolute(relative) && relative.split(path.sep).every(part => part !== '..'),
    '原生生图预览目录无效', 500);
  return relative.split(path.sep).join('/');
}

export class PreviewPairs {
  private checking = false;
  constructor(private db: DatabaseSync, private home: FileGuard, private upload: FileGuard, private root: string,
    private historyImage?: (record: string, absolute: string) => Promise<Buffer | undefined>) {
    db.exec(`CREATE TABLE IF NOT EXISTS preview_image_digests(
      source TEXT NOT NULL,path TEXT NOT NULL,version TEXT NOT NULL,size INTEGER NOT NULL,digest TEXT NOT NULL,
      checked INTEGER NOT NULL,PRIMARY KEY(source,path)
    )`);
  }
  async check(body: any) {
    const list = (value: unknown) => {
      requireValue(Array.isArray(value) && value.length <= 512, '图片候选范围无效');
      return [...new Set(value.map(item => parts(item).join('/')))];
    };
    const generated = list(body?.generated), uploads = list(body?.uploads);
    const references = new Map<string, string>();
    for (const name of generated) {
      const value = Object.hasOwn(body?.history ?? {}, name) ? body.history[name] : undefined;
      if (typeof value === 'string' && value.length <= 120) references.set(name, value);
    }
    requireValue(!this.checking, '正在比对其他图片，请稍后重试', 429);
    this.checking = true;
    try {
      return await this.compare(generated, uploads, references);
    } finally { this.checking = false; }
  }
  private async compare(generated: string[], uploads: string[], references: Map<string, string>) {
    const read = this.db.prepare('SELECT version,size,digest FROM preview_image_digests WHERE source=? AND path=?');
    const save = this.db.prepare(`INSERT INTO preview_image_digests VALUES(?,?,?,?,?,?)
      ON CONFLICT(source,path) DO UPDATE SET version=excluded.version,size=excluded.size,digest=excluded.digest,checked=excluded.checked`);
    const sizes: Record<string, Record<string, number>> = { generated: Object.create(null), upload: Object.create(null) };
    const deadline = Date.now() + 12_000;
    let remaining = 256 * 1024 ** 2;
    const file = async (source: 'generated' | 'upload', relative: string, matches?: Set<number>) => {
      const key = source === 'generated' ? this.root + '/' + relative : relative;
      const prior = read.get(source, key) as { version: string; size: number; digest: string } | undefined;
      let handle;
      try { handle = await (source === 'generated' ? this.home : this.upload).read(key); }
      catch (error) {
        if (source === 'generated' && (error as NodeJS.ErrnoException).code === 'ENOENT') {
          const record = references.get(relative);
          if (!record || !matches?.size || remaining < 1024 ** 2 || Date.now() >= deadline) return prior;
          const image = await this.historyImage?.(record, path.join(this.home.root, key));
          if (image) {
            remaining -= image.length;
            sizes.generated[relative] = image.length;
            if (matches.has(image.length)) return { size: image.length, digest: createHash('sha256').update(image).digest('hex') };
            return;
          }
          return prior;
        }
        if (error instanceof AppError || ['ENOENT', 'EACCES', 'EPERM', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
        throw error;
      }
      try {
        const stat = await handle.stat(), version = identity(stat);
        sizes[source][relative] = stat.size;
        if (!matches?.has(stat.size) || stat.size < 1 || stat.size > 100 * 1024 ** 2) return { size: stat.size, digest: '' };
        if (prior?.version === version) return prior;
        if (remaining < stat.size || Date.now() >= deadline) return;
        remaining -= stat.size;
        const hash = createHash('sha256');
        for await (const chunk of handle.createReadStream({ autoClose: false })) {
          if (Date.now() >= deadline) return;
          hash.update(chunk);
        }
        if (identity(await handle.stat()) !== version) return;
        const digest = hash.digest('hex');
        save.run(source, key, version, stat.size, digest, Date.now());
        return { size: stat.size, digest };
      } finally { await handle.close().catch(() => {}); }
    };
    const uploadSizes = new Set<number>();
    for (const name of uploads) {
      const info = await file('upload', name);
      if (info) uploadSizes.add(info.size);
    }
    const originals = new Map<string, string>(), matchSizes = new Set<number>();
    for (const name of generated) {
      const info = await file('generated', name, uploadSizes);
      if (info?.digest) {
        if (!originals.has(info.digest)) originals.set(info.digest, name);
        matchSizes.add(info.size);
      }
    }
    const pairs: { generated: string; upload: string }[] = [];
    for (const name of uploads) {
      const info = await file('upload', name, matchSizes);
      const original = info && originals.get(info.digest);
      if (original) pairs.push({ generated: original, upload: name });
    }
    return { pairs, sizes };
  }
}
