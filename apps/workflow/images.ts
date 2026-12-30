import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import sharp from 'sharp';
import { type CoreHttp, CoreResponseError } from './core-http.js';
import { need, type InstanceConfig } from './config.js';
import { type Artifact, type Batch, type Task, type WorkflowStore } from './store.js';

export type Entry = { name: string; path: string; directory: boolean; unsupported: boolean; size: number; version: string };
const maxFile = 100 * 1024 ** 2;
const settleMs = 1800;
export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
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
  private async collect(batch: Batch, base: string, files = new Map<string, Entry>()) {
    const entries = await this.directory(batch, base);
    if (batch.phase === 'running' || batch.phase === 'closing') this.watch(batch, base);
    for (const entry of entries) {
      if (entry.directory) await this.collect(batch, entry.path, files);
      else if (/\.(png|jpe?g)$/i.test(entry.name)) files.set(entry.path, entry);
    }
    return files;
  }
  private async convert(batch: Batch, item: Artifact, entry: Entry, entries: Map<string, Entry>) {
    const png = /\.png$/i.test(item.source);
    if (png && item.output && item.digest) {
      const existing = entries.get(item.output);
      if (existing && hash(await this.file(batch, existing.path, existing.version, existing.size)) === item.digest) {
        await this.removeSource(batch, item, entry, existing);
        return;
      }
    }
    const original = await this.file(batch, entry.path, entry.version, entry.size);
    const decoder = sharp(original, imageOptions);
    const input = await decoder.metadata();
    need(input.format === (png ? 'png' : 'jpeg') && input.width > 0 && input.height > 0, '图片格式或尺寸无效', 415);
    const jpeg = png ? await decoder.flatten({ background: batch.config.background }).jpeg({ quality: batch.config.quality }).toBuffer() : original;
    const checked = sharp(jpeg, imageOptions);
    const output = await checked.metadata();
    await checked.stats();
    need(output.format === 'jpeg' && output.width === input.width && output.height === input.height, '转换后的图片尺寸或格式校验失败', 415);
    const digest = hash(jpeg);
    if (!png) {
      this.store.saveArtifact({ ...item, digest, output: entry.path, bytes: jpeg.length, outputVersion: entry.version, state: 'processed', error: undefined });
      return;
    }
    const names = new Set([...entries.keys()].map(name => name.toLowerCase()));
    let target = entry.path.replace(/\.png$/i, '.jpg');
    if (names.has(target.toLowerCase())) target = entry.path + '.jpg';
    for (let suffix = 2; names.has(target.toLowerCase()); suffix++) target = entry.path + '-' + suffix + '.jpg';
    const planned: Artifact = { ...item, digest, output: target, bytes: jpeg.length, state: 'converting', error: undefined };
    this.store.saveArtifact(planned);
    // Core uses a temporary file, validates the upload and publishes only if the destination is absent.
    await (await this.request(batch, '/files/local-content', 'PUT', jpeg, { path: target })).body?.cancel();
    const result = await this.find(batch, target);
    need(result && hash(await this.file(batch, target, result.version, result.size)) === digest, '服务器成品校验失败，原图已保留', 409);
    entries.set(target, result);
    await this.removeSource(batch, planned, entry, result);
  }
  private async removeSource(batch: Batch, item: Artifact, original: Entry, result: Entry) {
    await (await this.request(batch, '/files/item', 'DELETE', { path: original.path, expected: original.version })).body?.cancel();
    this.store.saveArtifact({ ...item, outputVersion: result.version, state: 'processed', error: undefined });
  }
  async scan(batch: Batch, task: Task, known: Artifact[]) {
    const records = known.filter(item => item.task === task.id);
    let entries: Map<string, Entry>;
    try { entries = await this.collect(batch, task.directory); }
    catch (error) {
      if (!(error instanceof CoreResponseError && error.statusCode === 404)) throw error;
      entries = new Map();
    }
    const prior = new Map(records.map(item => [item.source, item]));
    const published = new Set(records.filter(item => item.output !== item.source).map(item => item.output));
    const now = Date.now();
    for (const entry of entries.values()) {
      if (published.has(entry.path)) continue;
      const previous = prior.get(entry.path);
      if (previous?.version !== entry.version) {
        this.store.saveArtifact({ id: previous?.id ?? hash(task.id + ':' + entry.path), batch: batch.id, task: task.id,
          source: entry.path, version: entry.version, size: entry.size, observed: now, state: 'stable' });
        continue;
      }
      if (!['stable', 'converting'].includes(previous.state) || now - previous.observed < settleMs) continue;
      try { await this.convert(batch, previous, entry, entries); }
      catch (error) {
        const updated = this.store.artifacts(batch.id).find(item => item.id === previous.id) ?? previous;
        if (error instanceof CoreResponseError && (error.statusCode >= 500 || error.statusCode === 409)) continue;
        this.store.saveArtifact({ ...updated, state: 'failed', error: '图片读取、解码或转换未完成，原图已保留' });
      }
    }
    for (const item of records) {
      if (!entries.has(item.source) && !item.output && ['stable', 'converting', 'failed'].includes(item.state)) {
        this.removeDelivery(batch, item);
        continue;
      }
      if (!item.output || !item.digest) continue;
      const output = entries.get(item.output);
      if (!entries.has(item.source) && (!output || item.state === 'missing') && ['processed', 'available', 'missing'].includes(item.state)) {
        if (item.state !== 'missing') this.removeDelivery(batch, item);
        if (!output) continue;
      }
      if (!output || item.outputVersion === output.version || item.output === item.source) continue;
      if (item.state === 'converting' && entries.has(item.source)) continue;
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
      this.store.saveArtifact({ ...item, state: 'missing', stepError: undefined });
      const delivery = this.store.delivery(batch.customer, item.id);
      if (delivery?.state === 'available') this.store.saveDelivery({ ...delivery, state: 'missing' }, batch.customer);
    });
  }
}
