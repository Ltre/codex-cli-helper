import type { DatabaseSync } from 'node:sqlite';
import { AppError, requireValue } from './common.js';
import type { CompressionProgress, CompressionSpec } from './image-compression.js';
import type { MilkBilling } from './milk-billing.js';
import { isPaidOperation } from './paid-slots.js';

export type CompressionOwner = { account: number; environment: string; uid: number };
type Job = CompressionOwner & { id: string; spec: string; total: number; rate: number; quota: number; created: number;
  state: 'queued' | CompressionProgress['state']; cancel: number; done: number; skipped: number; destination: string | null; error: string | null; directory: number };
type WorkerCall = (owner: CompressionOwner, method: 'GET' | 'POST' | 'DELETE', route: string, body?: unknown) => Promise<any>;

export class CompressionJobs {
  private pending?: Promise<void>;
  constructor(private db: DatabaseSync, private billing: MilkBilling, private worker: WorkerCall) {
    db.exec(`CREATE TABLE IF NOT EXISTS image_compression_jobs(
      id TEXT PRIMARY KEY, account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      environment TEXT NOT NULL, uid INTEGER NOT NULL, spec TEXT NOT NULL, total INTEGER NOT NULL, rate INTEGER NOT NULL, directory INTEGER NOT NULL,
      quota INTEGER NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
      cancel INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0,
      destination TEXT, error TEXT);
      CREATE INDEX IF NOT EXISTS image_compression_owner ON image_compression_jobs(account,environment,created DESC);
      CREATE INDEX IF NOT EXISTS image_compression_queue ON image_compression_jobs(state,created);`);
    if (!db.prepare('PRAGMA table_info(image_compression_jobs)').all().some(column => column.name === 'cleared'))
      db.exec('ALTER TABLE image_compression_jobs ADD COLUMN cleared INTEGER NOT NULL DEFAULT 0');
  }
  private get(id: string) { return this.db.prepare('SELECT * FROM image_compression_jobs WHERE id=?').get(id) as Job | undefined; }
  private view(job: Job) {
    return { id: job.id, source: (JSON.parse(job.spec) as CompressionSpec).path, created: job.created, state: job.state,
      cancelling: Boolean(job.cancel) && job.state === 'running', total: job.total, done: job.done, skipped: job.skipped,
      destination: job.destination, directory: Boolean(job.directory), error: job.error, fee: Math.ceil(job.done / 5) * job.rate };
  }
  list(owner: CompressionOwner) {
    return (this.db.prepare('SELECT * FROM image_compression_jobs WHERE account=? AND environment=? AND uid=? AND cleared=0 ORDER BY created DESC LIMIT 100')
      .all(owner.account, owner.environment, owner.uid) as Job[]).map(job => this.view(job));
  }
  async submit(owner: CompressionOwner, id: unknown, spec: CompressionSpec, quota: number, recheck: () => void, expectedRate?: unknown) {
    requireValue(isPaidOperation(id), '压缩任务标识无效');
    const encoded = JSON.stringify(spec);
    const sameJob = (job: Job) => {
      requireValue(job.account === owner.account && job.environment === owner.environment && job.uid === owner.uid &&
        job.spec === encoded, '压缩任务标识已被使用', 409);
      return this.view(job);
    };
    const existing = this.get(id);
    if (existing) return sameJob(existing);
    const { total, directory } = await this.worker(owner, 'POST', '/internal/compression/quote', spec);
    recheck();
    requireValue(Number.isSafeInteger(total) && total >= 1 && total <= 20_000, '无法核对待处理的图片数量', 502);
    const rate = this.billing.prices().prices.image;
    requireValue(expectedRate === undefined || expectedRate === rate, '图片计费已变化，请重新核对后提交', 409);
    const concurrent = this.get(id);
    if (concurrent) return sameJob(concurrent);
    this.billing.hold(owner.account, id, 'image_compression', Math.ceil(total / 5) * rate, () => {
      const count = this.db.prepare("SELECT count(*) AS count FROM image_compression_jobs WHERE account=? AND state IN ('queued','running')").get(owner.account);
      requireValue(Number(count?.count) < 12, '已有 12 个压缩任务，请等待处理完成', 429);
      this.db.prepare('INSERT INTO image_compression_jobs(id,account,environment,uid,spec,total,rate,quota,created,directory) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(id, owner.account, owner.environment, owner.uid, encoded, total, rate, quota, Date.now(), Number(directory === true));
    });
    void this.tick().catch(() => {});
    return this.view(this.get(id)!);
  }
  cancel(owner: CompressionOwner, id: string) {
    requireValue(isPaidOperation(id), '压缩任务标识无效');
    const job = this.get(id);
    requireValue(job?.account === owner.account && job.environment === owner.environment && job.uid === owner.uid, '压缩任务不存在', 404);
    if (job.state === 'queued') this.billing.release(job.account, job.id, () =>
      this.db.prepare("UPDATE image_compression_jobs SET state='cancelled' WHERE id=?").run(job.id));
    else if (job.state === 'running') this.db.prepare('UPDATE image_compression_jobs SET cancel=1 WHERE id=?').run(job.id);
    void this.tick().catch(() => {});
    return this.view(this.get(id)!);
  }
  clear(owner: CompressionOwner, id: string) {
    requireValue(isPaidOperation(id), '压缩任务标识无效');
    const job = this.get(id);
    requireValue(job?.account === owner.account && job.environment === owner.environment && job.uid === owner.uid, '压缩任务不存在', 404);
    requireValue(job.state !== 'queued' && job.state !== 'running', '任务结束后可清除记录', 409);
    this.db.prepare('UPDATE image_compression_jobs SET cleared=1 WHERE id=?').run(id);
    return { ok: true };
  }
  tick() {
    if (!this.pending) this.pending = this.advance().finally(() => { this.pending = undefined; });
    return this.pending;
  }
  async close() { await this.pending?.catch(() => {}); }
  private async advance() {
    const rows = this.db.prepare("SELECT * FROM image_compression_jobs WHERE state='running' ORDER BY created").all() as Job[];
    await Promise.allSettled(rows.map(job => this.sync(job)));
    const active = Number(this.db.prepare("SELECT count(*) AS count FROM image_compression_jobs WHERE state='running'").get()?.count);
    if (active >= 2) return;
    const queued = this.db.prepare("SELECT * FROM image_compression_jobs WHERE state='queued' ORDER BY created,rowid LIMIT ?").all(2 - active) as Job[];
    const start = this.db.prepare("UPDATE image_compression_jobs SET state='running' WHERE id=? AND state='queued'");
    await Promise.allSettled(queued.filter(job => start.run(job.id).changes === 1).map(job => this.sync(job)));
  }
  private async sync(job: Job) {
    const route = '/internal/compression/' + job.id;
    let progress: CompressionProgress;
    try { progress = await this.worker(job, job.cancel ? 'DELETE' : 'GET', route); }
    catch (error) {
      if (!(error instanceof AppError) || error.statusCode !== 404) return;
      if (job.cancel) {
        this.finish(job, { done: 0, skipped: 0, total: job.total, destination: null, state: 'cancelled', error: null });
        return;
      }
      try {
        progress = await this.worker(job, 'POST', route, { spec: JSON.parse(job.spec), total: job.total, quota: job.quota });
      } catch (failure) {
        if (failure instanceof AppError && failure.statusCode < 500 && failure.statusCode !== 429) {
          this.finish(job, { done: 0, skipped: 0, total: job.total, destination: null, state: 'failed', error: failure.message });
        }
        return;
      }
    }
    requireValue(Number.isSafeInteger(progress.done) && Number.isSafeInteger(progress.skipped) && progress.done >= 0 &&
      progress.skipped >= 0 && progress.done + progress.skipped <= job.total, '压缩任务进度无效', 502);
    if (progress.state === 'running') {
      this.db.prepare('UPDATE image_compression_jobs SET done=?,skipped=?,destination=? WHERE id=?')
        .run(progress.done, progress.skipped, progress.destination, job.id);
    } else this.finish(job, progress);
  }
  private finish(job: Job, progress: CompressionProgress) {
    requireValue(['done', 'failed', 'cancelled'].includes(progress.state), '压缩任务状态无效', 502);
    const save = () => this.db.prepare('UPDATE image_compression_jobs SET state=?,done=?,skipped=?,destination=?,error=? WHERE id=?')
      .run(progress.state, progress.done, progress.skipped, progress.destination, progress.error, job.id);
    const fee = Math.ceil(progress.done / 5) * job.rate;
    if (fee) this.billing.settle(job.account, job.id, fee, save);
    else this.billing.release(job.account, job.id, save);
  }
}
