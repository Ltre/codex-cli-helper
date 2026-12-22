import type { DatabaseSync } from 'node:sqlite';
import { Transform } from 'node:stream';
import { AppError, requireValue } from './common.js';
import { MilkBilling, trafficBlockBytes } from './milk-billing.js';
import { isPaidOperation } from './paid-slots.js';
import { mebibyte } from '../../packages/storage-units.js';

type Direction = 'up' | 'down';
export type MeteredTransfer = { id: string; account: number; environment: string; direction: Direction; expected: number;
  bytes: number; charged: number; state: 'open' | 'success' | 'failed'; touched: number; block_bytes: number; base_fee: number; block_price: number };
export class TransferBilling {
  constructor(private db: DatabaseSync, private billing: MilkBilling) {
    db.exec(`CREATE TABLE IF NOT EXISTS transfer_billing_tasks(
      id TEXT PRIMARY KEY,account INTEGER NOT NULL,environment TEXT NOT NULL,direction TEXT NOT NULL,expected INTEGER NOT NULL,
      bytes INTEGER NOT NULL DEFAULT 0,charged INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL DEFAULT 'open',touched INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS transfer_billing_ranges(
      task TEXT NOT NULL,range TEXT NOT NULL,bytes INTEGER NOT NULL,PRIMARY KEY(task,range));
      CREATE TABLE IF NOT EXISTS transfer_billing_files(file TEXT PRIMARY KEY,task TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS transfer_billing_finished(
      task TEXT NOT NULL,part TEXT NOT NULL,PRIMARY KEY(task,part));
      CREATE TABLE IF NOT EXISTS customer_traffic(
        id TEXT PRIMARY KEY,account INTEGER NOT NULL,environment TEXT NOT NULL,kind TEXT NOT NULL,at INTEGER NOT NULL,bytes INTEGER NOT NULL);`);
    db.exec('BEGIN IMMEDIATE');
    try {
      const columns = new Set(db.prepare('PRAGMA table_info(transfer_billing_tasks)').all().map(column => column.name));
      if (!columns.has('block_bytes'))
        db.exec('ALTER TABLE transfer_billing_tasks ADD COLUMN block_bytes INTEGER NOT NULL DEFAULT ' + 5 * mebibyte);
      if (!columns.has('base_fee')) db.exec('ALTER TABLE transfer_billing_tasks ADD COLUMN base_fee INTEGER NOT NULL DEFAULT 2');
      if (!columns.has('block_price')) db.exec('ALTER TABLE transfer_billing_tasks ADD COLUMN block_price INTEGER NOT NULL DEFAULT 1');
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  check(id: unknown, account: number, environment: string, direction?: Direction) {
    requireValue(isPaidOperation(id), '传输任务标识无效');
    const task = this.db.prepare('SELECT * FROM transfer_billing_tasks WHERE id=?').get(id) as MeteredTransfer | undefined;
    requireValue(task?.account === account && task.environment === environment && (!direction || task.direction === direction), '传输任务不存在', 404);
    return task;
  }
  start(id: unknown, account: number, environment: string, direction: unknown, expected: unknown) {
    requireValue(isPaidOperation(id) && (direction === 'up' || direction === 'down') &&
      typeof expected === 'number' && Number.isSafeInteger(expected) && expected > 0, '传输任务参数无效');
    if (this.db.prepare('SELECT 1 FROM transfer_billing_tasks WHERE id=?').get(id)) {
      const task = this.check(id, account, environment, direction);
      requireValue(task.expected === expected && task.state === 'open', '传输任务已结束或参数不一致', 409);
      return task;
    }
    const prices = this.billing.prices().prices, blockPrice = direction === 'up' ? prices.upload : prices.download;
    this.billing.hold(account, id, direction === 'up' ? 'transfer_up' : 'transfer_down', prices.transfer, () =>
      this.db.prepare('INSERT INTO transfer_billing_tasks(id,account,environment,direction,expected,touched,block_bytes,base_fee,block_price) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id, account, environment, direction, expected, Date.now(), trafficBlockBytes, prices.transfer, blockPrice));
    return this.check(id, account, environment, direction);
  }
  bind(file: string, task: MeteredTransfer) {
    this.db.prepare('INSERT OR IGNORE INTO transfer_billing_files VALUES(?,?)').run(file, task.id);
    requireValue(this.db.prepare('SELECT task FROM transfer_billing_files WHERE file=?').get(file)?.task === task.id,
      '该文件已归入其他传输任务', 409);
  }
  taskFor(file: string) { return this.db.prepare('SELECT task FROM transfer_billing_files WHERE file=?').get(file)?.task; }
  stream(task: MeteredTransfer, range: string) {
    let bytes = 0;
    return new Transform({ transform: (buffer: Buffer, _encoding, next) => {
      try {
        bytes += buffer.length;
        this.progress(task, range, bytes);
        next(null, buffer);
      } catch (error) { next(error as Error); }
    } });
  }
  progress(task: MeteredTransfer, range: string, bytes: number) {
    if (bytes <= Number(this.db.prepare('SELECT bytes FROM transfer_billing_ranges WHERE task=? AND range=?').get(task.id, range)?.bytes ?? 0)) return;
    this.billing.advanceTraffic(task.account, task.id, () => {
      const current = this.check(task.id, task.account, task.environment);
      const prior = Number(this.db.prepare('SELECT bytes FROM transfer_billing_ranges WHERE task=? AND range=?').get(task.id, range)?.bytes ?? 0);
      const received = Math.max(0, bytes - prior), total = current.bytes + received;
      const charged = Math.floor(total / current.block_bytes) * current.block_price, amount = charged - current.charged;
      this.db.prepare('INSERT INTO transfer_billing_ranges VALUES(?,?,?) ON CONFLICT(task,range) DO UPDATE SET bytes=max(bytes,excluded.bytes)').run(task.id, range, bytes);
      this.db.prepare('UPDATE transfer_billing_tasks SET bytes=?,charged=?,touched=? WHERE id=?').run(total, charged, Date.now(), task.id);
      if (received > 0) this.db.prepare('INSERT INTO customer_traffic VALUES(?,?,?,?,?,?)')
        .run(task.id + ':' + total, task.account, task.environment, task.direction === 'up' ? 'upload' : 'download', Date.now(), received);
      return { amount, reserve: current.base_fee + Math.ceil(total / current.block_bytes) * current.block_price - charged, event: task.id + ':bytes:' + charged };
    });
  }
  finishPart(task: MeteredTransfer, part: string) {
    if (this.check(task.id, task.account, task.environment).state !== 'open') return;
    this.db.prepare('INSERT OR IGNORE INTO transfer_billing_finished VALUES(?,?)').run(task.id, part);
    if (Number(this.db.prepare('SELECT count(*) AS total FROM transfer_billing_finished WHERE task=?').get(task.id)?.total) >= task.expected)
      this.finish(task, true);
  }
  finish(task: MeteredTransfer, success = false) {
    if (this.check(task.id, task.account, task.environment).state !== 'open') return;
    this.billing.advanceTraffic(task.account, task.id, () => {
      const current = this.check(task.id, task.account, task.environment);
      const amount = Math.ceil(current.bytes / current.block_bytes) * current.block_price - current.charged;
      this.db.prepare('UPDATE transfer_billing_tasks SET state=?,touched=? WHERE id=?').run(success ? 'success' : 'failed', Date.now(), task.id);
      return { amount, baseFee: success ? current.base_fee : 0, reserve: 0, event: task.id + ':finish', close: true };
    });
  }
  requireOpen(task: MeteredTransfer) {
    if (task.state !== 'open') throw new AppError(409, '该传输任务已结束', 'TRANSFER_CLOSED');
  }
  expire(cutoff: number) {
    for (const row of this.db.prepare("SELECT * FROM transfer_billing_tasks WHERE state='open' AND touched<?").all(cutoff) as unknown as MeteredTransfer[]) {
      try { this.finish(row); } catch { /* The persisted authorization remains available for reconciliation. */ }
    }
  }
}
