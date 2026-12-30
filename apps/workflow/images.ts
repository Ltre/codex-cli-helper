import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import sharp from 'sharp';
import { type CoreHttp, CoreResponseError } from './core-http.js';
import { need, WorkflowError, type InstanceConfig } from './config.js';
import { type Artifact, type Batch, type Task, type WorkflowStore } from './store.js';

export type Entry = { name: string; path: string; directory: boolean; unsupported: boolean; size: number; version: string };
const maxFile = 100 * 1024 ** 2;
const settleMs = 1800;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const imageOptions = { limitInputPixels: 40_000_000, failOn: 'warning' as const };

export class ImageWorkflow {
  readonly definition = { id: 'images', title: '生图专用工作流', version: 1, icon: 'picture',
    description: '试生成、审批、批量生图及成品交付',
    directoryPolicy: '~/mydir/codex/upload/生图-年月日-时分秒/会话-序号', artifactSource: 'images' };
  readonly naming = {
    batch: (stamp: string) => '生图-' + stamp,
    session: (directory: string, number: number) => ({ title: directory + '-会话-' + number, directory: directory + '/会话-' + number }),
  };
  estimatedBytes(config: InstanceConfig, produced = 0) { return Math.max(0, config.images - produced) * 1_200_000; }
  estimate(config: InstanceConfig) {
    const turns = config.messages.length * config.sessionCount;
    return { turns, commentary: turns, bytes: this.estimatedBytes(config), files: config.images, directories: config.sessionCount + 1,
      downloads: config.images, reserve: config.slotPriority.reserve ? turns : 0,
      immediate: config.slotPriority.immediate ? turns : 0 };
  }
  private readonly watchers = new Map<string, { seen: number }>();
  constructor(private readonly core: CoreHttp, private readonly store: WorkflowStore, private readonly changed: () => void = () => {}) {}
  private watch(batch: Batch, path: string) {
    const key = batch.environment + ':' + path, watching = this.watchers.get(key);
    if (watching) { watching.seen = Date.now(); return; }
    if (this.watchers.size >= 96) return;
    const fresh = { seen: Date.now() };
    this.watchers.set(key, fresh);
    void (async () => {
      let after: string | undefined;
      try {
        while (Date.now() - fresh.seen < 25_000) {
          const report = await this.core.json<{ revision: string }>(batch.customer, batch.environment,
            '/files/changes', 'GET', undefined, { path, ...(after && { after }) });
          if (after && after !== report.revision) this.changed();
          after = report.revision;
        }
      } catch { /* Periodic recursive reconciliation covers missed events and unavailable watchers. */ }
      finally { this.watchers.delete(key); }
    })();
  }

  request(batch: Batch, route: string, method = 'GET', body?: unknown, query?: Record<string, string>) {
    return this.core.call(batch.customer, batch.environment, route, method, body, query);
  }
  async directory(batch: Pick<Batch, 'customer' | 'environment'>, path: string) {
    const result: Entry[] = [];
    for (let offset = 0; ; offset += 2000) {
      const page = await this.core.json<{ files: Entry[] }>(batch.customer, batch.environment, '/files', 'GET', undefined, { path, offset: String(offset) });
      result.push(...page.files.filter(entry => !entry.unsupported && posix.dirname(entry.path) === (path || '.')));
      if (page.files.length < 2000) return result;
    }
  }
  async mkdir(batch: Batch, path: string) {
    try { await (await this.request(batch, '/files/folder', 'POST', { path })).body?.cancel(); }
    catch (error) {
      if (!(error instanceof CoreResponseError && error.code === 'EEXIST')) throw error;
      const existing = await this.find(batch, path);
      need(existing?.directory, '产物目录已被占用', 409);
    }
  }
  async find(batch: Batch, path: string) {
    const parent = posix.dirname(path);
    return (await this.directory(batch, parent === '.' ? '' : parent)).find(entry => entry.path === path);
  }
  async file(batch: Batch, name: string, expected: string, size: number) {
    need(size > 0 && size <= maxFile, '文件超出图片处理范围', 415);
    const response = await this.request(batch, '/files/local-content', 'GET', undefined, { path: name, expected });
    const content = Buffer.from(await response.arrayBuffer());
    need(content.length === size, '文件长度已变化，请重新核对', 409);
    return content;
  }
  async digest(batch: Batch, name: string, expected: string, size: number) {
    const response = await this.request(batch, '/files/local-content', 'GET', undefined, { path: name, expected });
    need(response.body, '服务器未返回文件内容', 503);
    const digest = createHash('sha256');
    let bytes = 0;
    for await (const chunk of Readable.fromWeb(response.body as unknown as ReadableStream<Uint8Array>)) {
      bytes += chunk.length;
      need(bytes <= size, '文件长度已变化，请重新核对', 409);
      digest.update(chunk);
    }
    need(bytes === size, '文件长度已变化，请重新核对', 409);
    return digest.digest('hex');
  }
  private async collect(batch: Batch, base: string, files = new Map<string, Entry>()) {
    let entries: Entry[];
    try { entries = await this.directory(batch, base); }
    catch (error) {
      if (error instanceof CoreResponseError && error.statusCode === 404) return files;
      throw error;
    }
    if (batch.phase === 'running' || batch.phase === 'closing') this.watch(batch, base);
    for (const entry of entries) {
      if (entry.directory) await this.collect(batch, entry.path, files);
      else if (/\.(png|jpe?g)$/i.test(entry.name)) files.set(entry.path, entry);
    }
    return files;
  }
  private planned(item: Artifact) {
    return item.conversion ?? (!item.original && item.output && item.output !== item.source && item.digest && item.bytes
      ? { path: item.output, digest: item.digest, bytes: item.bytes } : undefined);
  }
  private completed(batch: Batch, item: Artifact, output: Entry, digest: string, original = false, error?: string) {
    const delivered = this.store.delivery(batch.customer, item.id);
    const available = delivered?.state === 'available' && delivered.path === output.path && delivered.version === output.version &&
      delivered.digest === digest && Boolean(delivered.original) === original;
    this.store.saveArtifact({ ...item, output: output.path, bytes: output.size, outputVersion: output.version, digest,
      state: available ? 'available' : 'processed', original, error, stepError: undefined, checkPending: undefined,
      retryAt: undefined, conversion: original ? this.planned(item) : undefined });
  }
  private async finishConversion(batch: Batch, item: Artifact, output: Entry, digest: string, source?: Entry) {
    need(await this.digest(batch, output.path, output.version, output.size) === digest, '服务器成品内容校验失败', 409);
    if (source) {
      await (await this.request(batch, '/files/item', 'DELETE', { path: source.path, expected: source.version })).body?.cancel();
    }
    this.completed(batch, item, output, digest);
  }
  private async convert(batch: Batch, item: Artifact, entry: Entry, entries: Map<string, Entry>, original: Buffer) {
    const plan = this.planned(item);
    const pending = plan && entries.get(plan.path);
    if (pending) {
      if (await this.digest(batch, pending.path, pending.version, pending.size) === plan.digest) {
        await (await this.request(batch, '/files/item', 'DELETE', { path: entry.path, expected: entry.version })).body?.cancel();
        this.completed(batch, item, pending, plan.digest);
        return;
      }
    }
    const decoder = sharp(original, imageOptions);
    const input = await decoder.metadata();
    need(['png', 'jpeg'].includes(input.format ?? '') && input.width > 0 && input.height > 0, '文件无法识别为有效的 PNG 或 JPG', 415);
    const jpeg = input.format === 'png'
      ? await decoder.flatten({ background: batch.config.background }).jpeg({ quality: batch.config.quality }).toBuffer() : original;
    const checked = sharp(jpeg, imageOptions);
    const output = await checked.metadata();
    await checked.stats();
    need(output.format === 'jpeg' && output.width === input.width && output.height === input.height, '转换后的图片尺寸或格式校验失败', 415);
    const digest = hash(jpeg);
    if (input.format === 'jpeg' && /\.jpe?g$/i.test(entry.path)) {
      this.completed(batch, item, entry, digest);
      return;
    }
    const names = new Set([...entries.keys()].map(name => name.toLowerCase()));
    let target = entry.path.replace(/\.(png|jpe?g)$/i, '.jpg');
    if (names.has(target.toLowerCase())) target = entry.path + '.jpg';
    for (let suffix = 2; names.has(target.toLowerCase()); suffix++) target = entry.path + '-' + suffix + '.jpg';
    const planned: Artifact = { ...item, conversion: { path: target, digest, bytes: jpeg.length }, state: 'converting', error: undefined };
    this.store.saveArtifact(planned);
    // Core uses a temporary file, validates the upload and publishes only if the destination is absent.
    await (await this.request(batch, '/files/local-content', 'PUT', jpeg, { path: target })).body?.cancel();
    const result = await this.find(batch, target);
    need(result, '服务器未返回刚写入的 JPG 文件', 409);
    entries.set(target, result);
    await this.finishConversion(batch, planned, result, digest, entry);
  }
  async scan(batch: Batch, task: Task, known: Artifact[]) {
    const records = known.filter(item => item.task === task.id);
    const entries = await this.collect(batch, task.directory);
    const prior = new Map(records.map(item => [item.source, item]));
    const published = new Set(records.flatMap(item => [this.planned(item)?.path, item.output !== item.source ? item.output : undefined]));
    const now = Date.now();
    let remaining = 12;
    for (const entry of [...entries.values()]) {
      if (published.has(entry.path)) continue;
      const previous = prior.get(entry.path);
      if (previous?.version !== entry.version) {
        this.store.saveArtifact({ id: previous?.id ?? hash(task.id + ':' + entry.path), batch: batch.id, task: task.id,
          source: entry.path, version: entry.version, size: entry.size, observed: now, state: 'stable' });
        continue;
      }
      const legacy = previous.state === 'failed' && previous.error === '图片读取、解码或转换未完成，原图已保留';
      const leftover = !previous.original && ['processed', 'available'].includes(previous.state) && !!this.planned(previous);
      if (remaining <= 0 || now - previous.observed < settleMs || (previous.retryAt ?? 0) > now ||
        !(['stable', 'queued', 'converting'].includes(previous.state) || legacy || leftover)) continue;
      remaining--;
      const processing: Artifact = { ...previous, state: 'converting', error: undefined };
      this.store.saveArtifact(processing);
      let original: Buffer | undefined;
      try {
        if (entry.size > maxFile) {
          const digest = await this.digest(batch, entry.path, entry.version, entry.size);
          this.completed(batch, processing, entry, digest, true, '文件超过转码的大小限制，保留原图');
          continue;
        }
        original = await this.file(batch, entry.path, entry.version, entry.size);
        await this.convert(batch, processing, entry, entries, original);
      }
      catch (error) {
        const updated = this.store.artifact(previous.id) ?? processing;
        const detail = error instanceof WorkflowError || error instanceof CoreResponseError ? error.message :
          original ? '图片解码或转码失败' : '读取服务器文件失败';
        const attempts = (previous.attempts ?? 0) + 1;
        if (original) {
          this.completed(batch, { ...updated, attempts }, entry, hash(original), true, detail);
        } else if (attempts < 3 && (error instanceof TypeError || error instanceof Error && error.name === 'TimeoutError' ||
            (error instanceof CoreResponseError || error instanceof WorkflowError) && (error.statusCode === 409 || error.statusCode >= 500))) {
          this.store.saveArtifact({ ...updated, state: 'queued', attempts, retryAt: now + 2000 * attempts, error: detail });
        } else {
          this.store.saveArtifact({ ...updated, state: 'failed', attempts, retryAt: undefined, error: detail });
        }
      }
    }
    for (const item of records) {
      const source = entries.get(item.source);
      if (source && item.version !== source.version) continue;
      const plan = this.planned(item), published = plan && entries.get(plan.path);
      if (!source && item.state !== 'missing' && published && (item.outputVersion !== published.version || item.original) && plan) {
        try { await this.finishConversion(batch, item, published, plan.digest); }
        catch {
          if (item.state === 'converting' || item.state === 'queued') {
            this.store.saveArtifact({ ...item, state: 'failed', error: '原文件已不存在，转换文件完整性核对失败' });
          }
        }
        continue;
      }
      if (!source && !item.output && !published && ['stable', 'queued', 'converting', 'failed'].includes(item.state)) {
        this.removeDelivery(batch, this.store.artifact(item.id) ?? item);
        continue;
      }
      if (!item.output || !item.digest) continue;
      const output = entries.get(item.output);
      if (!entries.has(item.source) && (!output || item.state === 'missing') && ['processed', 'available', 'missing'].includes(item.state)) {
        if (item.state !== 'missing') this.removeDelivery(batch, item);
        if (!output) continue;
      }
      if (!output || item.outputVersion === output.version || item.output === item.source) continue;
      if (source && ['stable', 'queued', 'converting', 'failed'].includes(item.state)) continue;
      if (now - (this.outputChanges.get(item.id) ?? now) < settleMs) {
        if (!this.outputChanges.has(item.id)) this.outputChanges.set(item.id, now);
        continue;
      }
      this.outputChanges.delete(item.id);
      try {
        const bytes = await this.file(batch, output.path, output.version, output.size);
        const decoder = sharp(bytes, imageOptions);
        need((await decoder.metadata()).format === 'jpeg', '已修改文件无法确认为 JPG');
        await decoder.stats();
        this.store.saveArtifact({ ...item, digest: hash(bytes), bytes: bytes.length, outputVersion: output.version, state: 'processed', stepError: undefined });
      } catch {
        // A changed file remains in the directory while it is being edited.
      }
    }
  }
  private readonly outputChanges = new Map<string, number>();
  removeDelivery(batch: Batch, item: Artifact) {
    this.store.transaction(() => {
      this.store.saveArtifact({ ...item, state: 'missing', stepError: undefined, checkPending: undefined });
      const delivery = this.store.delivery(batch.customer, item.id);
      if (delivery?.state === 'available') this.store.saveDelivery({ ...delivery, state: 'missing' }, batch.customer);
    });
  }
}
