import type { DatabaseSync } from 'node:sqlite';
import { AppError, requireValue } from './common.js';
import { defaultStorageQuota } from './storage-quota.js';

export const trafficBlockBytes = 5 * 1024 ** 2;
export const messagePrice = 1;
export const storagePrices = new Map([[defaultStorageQuota, 0], [1_000_000_000, 1800], [1_500_000_000, 3000], [2_000_000_000, 4500]]);
const operationKey = /^[a-f0-9-]{36}$/i;
type Hold = { account_id: number; purpose: string; amount: number; state: 'open' | 'settled' | 'released'; amount_settled: number };

export function storageQuote(current: number, target: number) {
  const base = storagePrices.get(current), price = storagePrices.get(target);
  requireValue(price !== undefined && target > current, '请选择更高的标准容量');
  requireValue(base !== undefined, '非标准历史档位须由管理员核对差价', 409);
  return price - base;
}

export class MilkBilling {
  constructor(private db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS milk_holds(
        id TEXT PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        purpose TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount>0),
        state TEXT NOT NULL CHECK (state IN ('open','settled','released')),
        amount_settled INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS milk_holds_account ON milk_holds(account_id,state);
      CREATE TABLE IF NOT EXISTS milk_billing_ledger(
        sequence INTEGER PRIMARY KEY, account_id INTEGER NOT NULL, operation_id TEXT NOT NULL UNIQUE,
        purpose TEXT NOT NULL, amount INTEGER NOT NULL, balance INTEGER NOT NULL, occurred INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS milk_billing_settings(key TEXT PRIMARY KEY, value INTEGER NOT NULL);
    `);
  }
  private atomically<T>(operation: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  wallet(id: number) {
    const row = this.db.prepare(`SELECT milk AS balance, COALESCE((SELECT SUM(amount) FROM milk_holds WHERE account_id=accounts.id AND state='open'),0) AS frozen
      FROM accounts WHERE id=? AND admin=0`).get(id) as { balance: number; frozen: number } | undefined;
    requireValue(row, '客户账号不存在', 404);
    return { ...row, available: row.balance - row.frozen };
  }
  reserveSlotCap() {
    const configured = this.db.prepare("SELECT value FROM milk_billing_settings WHERE key='reserve_slots'").get();
    const customers = Number(this.db.prepare('SELECT count(*) AS total FROM accounts WHERE admin=0').get()?.total ?? 0);
    return { override: configured ? Number(configured.value) : null, automatic: Math.min(5, customers % 10 + 1) };
  }
  setReserveSlotCap(value: unknown) {
    requireValue(value === null || typeof value === 'number' && Number.isSafeInteger(value) && value >= 0, '请填写非负整数，或使用自动计算');
    if (value === null) this.db.prepare("DELETE FROM milk_billing_settings WHERE key='reserve_slots'").run();
    else this.db.prepare("INSERT INTO milk_billing_settings VALUES('reserve_slots',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(value);
    return this.reserveSlotCap();
  }
  hold(account: number, id: string, purpose: string, amount: number) {
    requireValue(operationKey.test(id) && /^[a-z_]{1,32}$/.test(purpose) && Number.isSafeInteger(amount) && amount > 0, '计费授权参数无效');
    return this.atomically(() => {
      const prior = this.getHold(id);
      if (prior) {
        requireValue(prior.account_id === account && prior.purpose === purpose && prior.amount === amount, '计费授权标识冲突', 409);
        return prior.state;
      }
      if (this.wallet(account).available < amount) throw new AppError(409, '可用奶粉余额不足', 'MILK_INSUFFICIENT');
      const time = Date.now();
      this.db.prepare("INSERT INTO milk_holds VALUES(?,?,?,?,'open',0,?,?)").run(id, account, purpose, amount, time, time);
      return 'open';
    });
  }
  settle(account: number, id: string, amount: number, apply?: () => void) {
    return this.atomically(() => {
      const row = this.getHold(id);
      requireValue(row?.account_id === account && Number.isSafeInteger(amount) && amount >= 0 && amount <= row.amount, '计费授权或扣款额无效', 409);
      if (row.state === 'settled') {
        requireValue(amount === row.amount_settled, '同一次结算的扣款额已改变', 409);
        return this.wallet(account);
      }
      requireValue(row.state === 'open', '计费授权已经释放', 409);
      apply?.();
      const now = Date.now();
      const changed = this.db.prepare('UPDATE accounts SET milk=milk-? WHERE id=? AND milk>=?').run(amount, account, amount);
      requireValue(changed.changes === 1, '账户余额已变化，待核对', 409);
      this.db.prepare("UPDATE milk_holds SET state='settled',amount_settled=?,updated=? WHERE id=?").run(amount, now, id);
      const balance = this.wallet(account);
      this.db.prepare('INSERT INTO milk_billing_ledger(account_id,operation_id,purpose,amount,balance,occurred) VALUES(?,?,?,?,?,?)')
        .run(account, id, row.purpose, amount, balance.balance, now);
      return balance;
    });
  }
  release(account: number, id: string) {
    return this.db.prepare("UPDATE milk_holds SET state='released',updated=? WHERE id=? AND account_id=? AND state='open'").run(Date.now(), id, account).changes === 1;
  }
  history(account: number, before?: number) {
    return this.db.prepare('SELECT sequence,operation_id,purpose,amount,balance,occurred FROM milk_billing_ledger WHERE account_id=? AND sequence<? ORDER BY sequence DESC LIMIT 100')
      .all(account, before ?? Number.MAX_SAFE_INTEGER);
  }
  private getHold(id: string) { return this.db.prepare('SELECT * FROM milk_holds WHERE id=?').get(id) as Hold | undefined; }
}
