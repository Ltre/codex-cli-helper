import type { DatabaseSync } from 'node:sqlite';
import { AppError, requireValue } from './common.js';
import { defaultStorageQuota } from './storage-quota.js';

export const trafficBlockBytes = 5 * 1024 ** 2;
export const messagePrice = 1;
export const storagePrices = new Map([[defaultStorageQuota, 0], [1_000_000_000, 1800], [1_500_000_000, 3000], [2_000_000_000, 4500]]);
export const storagePriceVersion = 1;
const rechargeRates = new Map([[10, 1000], [20, 2050], [50, 5200], [100, 10500], [200, 21200], [300, 31850], [500, 53200]]);
const monthlyRates = new Map([[30, 3000], [50, 5100], [80, 8500]]);
const environmentFees = [0, 1200, 2000, 2800];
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
      CREATE TABLE IF NOT EXISTS milk_storage_entitlements(
        account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        quota INTEGER NOT NULL, operation_id TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS milk_charge_exceptions(
        event TEXT PRIMARY KEY, account_id INTEGER NOT NULL, purpose TEXT NOT NULL, amount INTEGER NOT NULL,
        occurred INTEGER NOT NULL, reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS milk_payment_receipts(
        reference TEXT PRIMARY KEY,account INTEGER NOT NULL,kind TEXT NOT NULL,yuan INTEGER NOT NULL,
        issued INTEGER NOT NULL,fee INTEGER NOT NULL,end_at INTEGER,occurred INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS milk_payment_period ON milk_payment_receipts(account,end_at) WHERE kind='monthly';
      CREATE TABLE IF NOT EXISTS milk_environment_entitlements(
        account INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,slots INTEGER NOT NULL);
    `);
    for (const [table, changes] of Object.entries({
      milk_entries: { account_id: 'INTEGER', balance: 'INTEGER' },
      milk_billing_ledger: { username: 'TEXT' },
    })) {
      const columns = new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(column => column.name));
      for (const [column, type] of Object.entries(changes)) if (!columns.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    db.exec('CREATE INDEX IF NOT EXISTS milk_entries_customer ON milk_entries(account_id, occurred); CREATE INDEX IF NOT EXISTS milk_billing_customer ON milk_billing_ledger(account_id, occurred)');
  }
  paymentOptions(account: number) {
    const owner = this.db.prepare('SELECT expires_at FROM accounts WHERE id=? AND admin=0').get(account);
    requireValue(owner, '客户账号不存在', 404);
    const existing = this.db.prepare('SELECT slots FROM milk_environment_entitlements WHERE account=?').get(account);
    const bound = Number(this.db.prepare('SELECT count(*) AS total FROM environment_bindings WHERE account_id=?').get(account)?.total ?? 0);
    const slots = Number(existing?.slots ?? (bound > 1 ? 0 : 1));
    return { recharge: [...rechargeRates.entries()], monthly: [...monthlyRates.entries()], slots, bound,
      fee: slots ? environmentFees[slots - 1] : undefined, expiresAt: owner.expires_at };
  }
  setEnvironmentEntitlement(account: number, slots: unknown) {
    const options = this.paymentOptions(account);
    requireValue(typeof slots === 'number' && Number.isInteger(slots) && slots >= Math.max(1, options.bound) && slots <= environmentFees.length,
      '持有的槽位须覆盖现有绑定数量，当前已确认的费率适用于 1～4 个槽位');
    this.db.prepare('INSERT INTO milk_environment_entitlements VALUES(?,?) ON CONFLICT(account) DO UPDATE SET slots=excluded.slots').run(account, slots);
    return this.paymentOptions(account);
  }
  receivePayment(account: number, input: { kind?: unknown; yuan?: unknown; reference?: unknown; endAt?: unknown }) {
    const { kind, yuan, reference, endAt } = input;
    requireValue((kind === 'recharge' || kind === 'monthly') && typeof yuan === 'number' && typeof reference === 'string' &&
      /^[a-zA-Z0-9_.:-]{3,100}$/.test(reference), '请选择收款类型、套餐或充值档位，并填写转账参考号');
    const amount = (kind === 'monthly' ? monthlyRates : rechargeRates).get(yuan);
    requireValue(amount !== undefined && (kind === 'recharge' || typeof endAt === 'number' && Number.isSafeInteger(endAt)),
      '未确认的收款档位或有效期');
    const expiry = kind === 'monthly' ? Number(endAt) : null;
    return this.atomically(() => {
      const previous = this.db.prepare('SELECT * FROM milk_payment_receipts WHERE reference=?').get(reference);
      if (previous) {
        requireValue(previous.account === account && previous.kind === kind && previous.yuan === yuan && previous.end_at === expiry,
          '该转账参考号已登记', 409);
        return { ...this.wallet(account), issued: previous.issued, fee: previous.fee, expiresAt: expiry, repeated: true };
      }
      const current = this.paymentOptions(account), fee = kind === 'monthly' ? current.fee : 0;
      requireValue(fee !== undefined, '请先核对该客户持有的运行环境槽位', 409);
      requireValue(expiry === null || expiry > Date.now() && (current.expiresAt == null || expiry > Number(current.expiresAt)),
        '请确认套餐续费后的实际到期时间，已登记周期不能重复续费', 409);
      requireValue(this.wallet(account).balance + amount - fee <= 1_000_000_000, '收款后账面余额超出上限', 409);
      const now = Date.now();
      this.db.prepare('INSERT INTO milk_payment_receipts VALUES(?,?,?,?,?,?,?,?)').run(reference, account, kind, yuan, amount, fee, expiry, now);
      this.db.prepare('UPDATE accounts SET milk=milk+?,expires_at=COALESCE(?,expires_at) WHERE id=?').run(amount - fee, expiry, account);
      const customer = this.db.prepare('SELECT username,milk FROM accounts WHERE id=?').get(account)!;
      this.recordAdjustment(account, String(customer.username), amount, kind === 'monthly' ? '基础月费套餐到账' : '普通充值到账', Number(customer.milk) + fee);
      if (fee > 0) this.recordAdjustment(account, String(customer.username), -fee, '客户额外运行环境月费', Number(customer.milk));
      return { ...this.wallet(account), issued: amount, fee, expiresAt: expiry, repeated: false };
    });
  }
  private atomically<T>(operation: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  advanceTraffic(account: number, id: string, update: () => { amount: number; reserve: number; event: string; close?: boolean }) {
    return this.atomically(() => {
      const hold = this.getHold(id);
      requireValue(hold?.account_id === account && hold.state === 'open' && /^transfer_(up|down)$/.test(hold.purpose),
        '传输计费授权已结束', 409);
      const next = update();
      const additional = next.reserve + next.amount - (hold.amount - hold.amount_settled);
      if (additional > 0 && this.wallet(account).available < additional)
        throw new AppError(409, '可用奶粉不足，已暂停传输', 'MILK_INSUFFICIENT');
      if (next.amount > 0) {
        this.db.prepare('UPDATE accounts SET milk=milk-? WHERE id=?').run(next.amount, account);
        this.db.prepare(`INSERT INTO milk_billing_ledger(account_id,username,operation_id,purpose,amount,balance,occurred)
          SELECT id,username,?,?,?,milk,? FROM accounts WHERE id=?`).run(next.event, hold.purpose, next.amount, Date.now(), account);
      }
      const captured = hold.amount_settled + next.amount;
      this.db.prepare('UPDATE milk_holds SET amount=?,amount_settled=?,state=?,updated=? WHERE id=?')
        .run(Math.max(1, captured + next.reserve), captured, next.close ? 'settled' : 'open', Date.now(), id);
    });
  }
  storageOptions(account: number) {
    const row = this.db.prepare(`SELECT a.storage_quota AS quota, e.quota AS purchased
      FROM accounts a LEFT JOIN milk_storage_entitlements e ON a.id=e.account_id WHERE a.id=? AND a.admin=0`).get(account);
    requireValue(row && typeof row.quota === 'number', '客户账号不存在', 404);
    const quota = row.quota;
    return { quota, version: storagePriceVersion, options: quota === defaultStorageQuota || quota === row.purchased
      ? Array.from(storagePrices.keys()).filter(bytes => bytes > quota).map(bytes => ({ bytes, amount: storageQuote(quota, bytes) })) : [] };
  }
  purchaseStorage(account: number, id: string, current: number, target: number, version: number) {
    requireValue(typeof id === 'string' && operationKey.test(id) && version === storagePriceVersion, '扩容价格已变化，请刷新后重试', 409);
    return this.atomically(() => {
      const previous = this.getHold(id);
      const amount = storageQuote(current, target);
      const purpose = 'storage_' + target;
      if (previous) {
        requireValue(previous.account_id === account && previous.purpose === purpose && previous.amount === amount && previous.state === 'settled',
          '扩容请求已被使用', 409);
        return { ...this.storageOptions(account), ...this.wallet(account) };
      }
      const price = this.storageOptions(account);
      requireValue(price.quota === current && price.options.some(option => option.bytes === target && option.amount === amount),
        '扩容档位或差价已变化，赠送及非标准容量请联系管理员', 409);
      if (this.wallet(account).available < amount) throw new AppError(409, '可用奶粉余额不足', 'MILK_INSUFFICIENT');
      const now = Date.now();
      this.db.prepare('UPDATE accounts SET milk=milk-?,storage_quota=? WHERE id=?').run(amount, target, account);
      this.db.prepare('INSERT INTO milk_storage_entitlements VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET quota=excluded.quota,operation_id=excluded.operation_id').run(account, target, id);
      this.db.prepare("INSERT INTO milk_holds VALUES(?,?,?,?,'settled',?,?,?)").run(id, account, purpose, amount, amount, now, now);
      const wallet = this.wallet(account);
      this.db.prepare(`INSERT INTO milk_billing_ledger(account_id,username,operation_id,purpose,amount,balance,occurred)
        SELECT id,username,?,?,?,?,? FROM accounts WHERE id=?`).run(id, purpose, amount, wallet.balance, now, account);
      return { ...this.storageOptions(account), ...wallet };
    });
  }
  wallet(id: number) {
    const row = this.db.prepare(`SELECT milk AS balance, COALESCE((SELECT SUM(amount-amount_settled) FROM milk_holds WHERE account_id=accounts.id AND state='open'),0) AS frozen
      FROM accounts WHERE id=? AND admin=0`).get(id) as { balance: number; frozen: number } | undefined;
    requireValue(row, '客户账号不存在', 404);
    return { ...row, available: row.balance - row.frozen };
  }
  chargeMessage(account: number, hold: string, event: string, kind: string, amount: number, at: number) {
    return this.atomically(() => {
      const purpose = 'codex_' + kind;
      if (this.db.prepare('SELECT 1 FROM milk_billing_ledger WHERE operation_id=? UNION ALL SELECT 1 FROM milk_charge_exceptions WHERE event=?').get(event, event)) return;
      const reservation = this.getHold(hold);
      if (!reservation || reservation.account_id !== account || reservation.state !== 'open' || reservation.purpose !== 'codex_turn') return;
      const remaining = reservation.amount - reservation.amount_settled;
      const floor = kind === 'final' ? -50 : -45;
      if (this.wallet(account).available + remaining - amount < floor) {
        this.db.prepare('INSERT INTO milk_charge_exceptions VALUES(?,?,?,?,?,?)').run(event, account, purpose, amount, at, '欠费上限，未扣款');
        return;
      }
      this.db.prepare('UPDATE accounts SET milk=milk-? WHERE id=?').run(amount, account);
      const capture = Math.min(amount, kind === 'commentary' ? Math.max(remaining - 5, 0) : remaining);
      this.db.prepare('UPDATE milk_holds SET amount_settled=amount_settled+?,updated=? WHERE id=?').run(capture, Date.now(), hold);
      this.db.prepare(`INSERT INTO milk_billing_ledger(account_id,username,operation_id,purpose,amount,balance,occurred)
        SELECT id,username,?,?,?,milk,? FROM accounts WHERE id=?`).run(event, purpose, amount, at, account);
    });
  }
  reserveSlotCap() {
    const configured = this.db.prepare("SELECT value FROM milk_billing_settings WHERE key='reserve_slots'").get();
    const customers = Number(this.db.prepare('SELECT count(*) AS total FROM accounts WHERE admin=0').get()?.total ?? 0);
    return { override: configured ? Number(configured.value) : null, automatic: Math.min(5, Math.ceil(customers / 10)) };
  }
  setReserveSlotCap(value: unknown) {
    requireValue(value === null || typeof value === 'number' && Number.isSafeInteger(value) && value >= 0, '请填写非负整数，或使用自动计算');
    if (value === null) this.db.prepare("DELETE FROM milk_billing_settings WHERE key='reserve_slots'").run();
    else this.db.prepare("INSERT INTO milk_billing_settings VALUES('reserve_slots',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(value);
    return this.reserveSlotCap();
  }
  hold(account: number, id: string, purpose: string, amount: number, apply?: () => void) {
    return this.atomically(() => this.openHold(account, id, purpose, amount, apply));
  }
  holdPaidTurn(account: number, slot: string, message: string, purpose: string, amount: number, apply: () => void) {
    return this.atomically(() => {
      this.openHold(account, slot, purpose, amount, apply);
      this.openHold(account, message, 'codex_turn', 15);
    });
  }
  private openHold(account: number, id: string, purpose: string, amount: number, apply?: () => void) {
    requireValue(operationKey.test(id) && /^[a-z_]{1,32}$/.test(purpose) && Number.isSafeInteger(amount) && amount > 0, '计费授权参数无效');
      const prior = this.getHold(id);
      if (prior) {
        requireValue(prior.account_id === account && prior.purpose === purpose && prior.amount === amount, '计费授权标识冲突', 409);
        return prior.state;
      }
      if (this.wallet(account).available < amount) throw new AppError(409, '可用奶粉余额不足', 'MILK_INSUFFICIENT');
      const time = Date.now();
      this.db.prepare("INSERT INTO milk_holds VALUES(?,?,?,?,'open',0,?,?)").run(id, account, purpose, amount, time, time);
      apply?.();
      return 'open';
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
      this.db.prepare(`INSERT INTO milk_billing_ledger(account_id,username,operation_id,purpose,amount,balance,occurred)
        SELECT id,username,?,?,?,?,? FROM accounts WHERE id=?`).run(id, row.purpose, amount, balance.balance, now, account);
      return balance;
    });
  }
  release(account: number, id: string, apply?: () => void) {
    return this.atomically(() => {
      const changed = this.db.prepare("UPDATE milk_holds SET state='released',updated=? WHERE id=? AND account_id=? AND state='open'").run(Date.now(), id, account).changes === 1;
      if (changed) apply?.();
      return changed;
    });
  }
  history(account: number, before?: number) {
    return this.db.prepare('SELECT sequence,operation_id,purpose,amount,balance,occurred FROM milk_billing_ledger WHERE account_id=? AND sequence<? ORDER BY sequence DESC LIMIT 100')
      .all(account, before ?? Number.MAX_SAFE_INTEGER);
  }
  recordAdjustment(account: number, username: string, delta: number, note: string, balance: number) {
    this.db.prepare('INSERT INTO milk_entries(account_id,username,delta,note,balance,occurred) VALUES(?,?,?,?,?,?)')
      .run(account, username, delta, note, balance, Date.now());
  }
  statement(account: number) {
    return this.db.prepare(`
      SELECT 'manual:' || id AS id, '人工调整' AS purpose, delta, balance, occurred FROM milk_entries WHERE account_id=?
      UNION ALL
      SELECT 'billing:' || sequence, purpose, -amount, balance, occurred FROM milk_billing_ledger WHERE account_id=? AND username IS NOT NULL
      ORDER BY occurred DESC, id DESC LIMIT 100`).all(account, account);
  }
  adminHistory(page: number, size: number) {
    const total = this.db.prepare('SELECT (SELECT count(*) FROM milk_entries)+(SELECT count(*) FROM milk_billing_ledger) AS total').get()!.total;
    const records = this.db.prepare(`
      SELECT 'manual:' || id AS id, username, delta, note, occurred, balance, id AS record_order FROM milk_entries
      UNION ALL
      SELECT 'billing:' || sequence, COALESCE(username, '客户 #' || account_id), -amount, purpose, occurred, balance, sequence FROM milk_billing_ledger
      ORDER BY occurred DESC, record_order DESC, id DESC LIMIT ? OFFSET ?`).all(size, (page - 1) * size);
    return { total, records };
  }
  private getHold(id: string) { return this.db.prepare('SELECT * FROM milk_holds WHERE id=?').get(id) as Hold | undefined; }
}
