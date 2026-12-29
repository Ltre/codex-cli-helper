import type { DatabaseSync } from 'node:sqlite';
import { AppError, requireValue } from './common.js';
import { defaultStorageQuota } from './storage-quota.js';
import { gibibyte, mebibyte } from '../../packages/storage-units.js';
import { defaultPrices, priceKeys, rechargeTiers, type BillingPrices } from '../../packages/billing-prices.js';

export const trafficBlockBytes = 10 * mebibyte;
export const messagePrice = 1;
export const storagePrices = new Map([0, 1800, 3200, 4500, 5700, 6800, 7800, 8700, 9500, 10200, 10800]
  .map((price, index) => [defaultStorageQuota + index * gibibyte / 2, price]));
export const storagePriceVersion = 4;
const rechargeRates = new Map([[10, 1000], [20, 2050], [50, 5200], [100, 10500], [200, 21200], [300, 31850], [500, 53200]]);
const monthlyRates = new Map([[30, 3000], [50, 5100], [80, 8500]]);
export const monthlyTaskSlots = new Map([[30, 1], [50, 2], [80, 3]]);
export { taskRentalPrice } from '../../packages/task-rental.js';
export const rechargeCatalog = { recharge: [...rechargeRates], monthly: [...monthlyRates] };
const singaporeOffset = 8 * 3600_000;
const hour = 3600_000, day = 24 * hour;
export const activityIntervals = [4, 6, 8, 12];
const defaultActivityPolicy = { hours: 8, amount: 15 };
const activityDay = (at: number) => Math.floor((at + singaporeOffset) / day) * day;
export function addSingaporeMonths(timestamp: number, months: number) {
  const date = new Date(timestamp + singaporeOffset), day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date.getTime() - singaporeOffset;
}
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
      CREATE TABLE IF NOT EXISTS milk_price_policy(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,prices TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS milk_turn_prices(id TEXT PRIMARY KEY REFERENCES milk_holds(id) ON DELETE CASCADE,
        sent INTEGER NOT NULL,commentary INTEGER NOT NULL,final INTEGER NOT NULL,debt INTEGER NOT NULL);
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
      CREATE TABLE IF NOT EXISTS milk_monthly_periods(
        reference TEXT NOT NULL, period INTEGER NOT NULL, account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        tier INTEGER NOT NULL, starts INTEGER NOT NULL, ends INTEGER NOT NULL, milk INTEGER NOT NULL, released INTEGER,
        PRIMARY KEY(reference,period));
      CREATE INDEX IF NOT EXISTS milk_monthly_due ON milk_monthly_periods(released,starts);
      CREATE INDEX IF NOT EXISTS milk_monthly_customer ON milk_monthly_periods(account,starts);
      CREATE TABLE IF NOT EXISTS milk_cash_refunds(
        reference TEXT NOT NULL REFERENCES milk_payment_receipts(reference), period INTEGER NOT NULL,
        account INTEGER NOT NULL, grams INTEGER NOT NULL, cents INTEGER NOT NULL, occurred INTEGER NOT NULL,
        ledger_entry INTEGER REFERENCES milk_entries(id), PRIMARY KEY(reference,period));
      CREATE TABLE IF NOT EXISTS milk_refund_verifications(
        reference TEXT NOT NULL, period INTEGER NOT NULL, verified INTEGER NOT NULL, admin INTEGER NOT NULL,
        PRIMARY KEY(reference,period), FOREIGN KEY(reference,period) REFERENCES milk_cash_refunds(reference,period));
      CREATE TABLE IF NOT EXISTS milk_activity_rewards(
        account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, starts INTEGER NOT NULL, PRIMARY KEY(account,starts));
      CREATE TABLE IF NOT EXISTS milk_first_web_login_rewards(
        account INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, occurred INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS milk_activity_award_amounts(
        account INTEGER NOT NULL, starts INTEGER NOT NULL, amount INTEGER NOT NULL CHECK(amount>0), PRIMARY KEY(account,starts),
        FOREIGN KEY(account,starts) REFERENCES milk_activity_rewards(account,starts) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS milk_activity_policies(
        starts INTEGER PRIMARY KEY, hours INTEGER NOT NULL CHECK(hours IN (4,6,8,12)), amount INTEGER NOT NULL CHECK(amount>0));
    `);
    for (const [table, changes] of Object.entries({
      milk_entries: { account_id: 'INTEGER', balance: 'INTEGER' },
      milk_billing_ledger: { username: 'TEXT' },
    })) {
      const columns = new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(column => column.name));
      for (const [column, type] of Object.entries(changes)) if (!columns.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS milk_entries_customer ON milk_entries(account_id, occurred);
      CREATE INDEX IF NOT EXISTS milk_billing_customer ON milk_billing_ledger(account_id, occurred);
      CREATE INDEX IF NOT EXISTS milk_entries_timeline ON milk_entries(occurred DESC, id DESC);
      CREATE INDEX IF NOT EXISTS milk_billing_timeline ON milk_billing_ledger(occurred DESC, sequence DESC);`);
    this.migrateStorage();
  }
  private migrateStorage() {
    this.atomically(() => {
      if (!this.db.prepare("INSERT OR IGNORE INTO milk_billing_settings VALUES('storage_binary_migration',1)").run().changes) return;
      const defaults = [512_000_000, 1_000_000_000];
      this.db.prepare(`UPDATE accounts SET storage_quota=? WHERE admin=0 AND storage_quota IN (?,?)
        AND NOT EXISTS(SELECT 1 FROM milk_storage_entitlements WHERE account_id=accounts.id)`).run(defaultStorageQuota, ...defaults);
      for (const [oldQuota, quota] of [[1_000_000_000, gibibyte], [1_500_000_000, 1.5 * gibibyte], [2_000_000_000, 2 * gibibyte]]) {
        const customers = this.db.prepare('SELECT account_id FROM milk_storage_entitlements WHERE quota=?').all(oldQuota);
        for (const row of customers) {
          this.db.prepare('UPDATE accounts SET storage_quota=? WHERE id=? AND storage_quota=?').run(quota, row.account_id, oldQuota);
          this.db.prepare('UPDATE milk_storage_entitlements SET quota=? WHERE account_id=?').run(quota, row.account_id);
        }
      }
    });
  }
  paymentOptions(account: number) {
    const owner = this.db.prepare('SELECT expires_at FROM accounts WHERE id=? AND admin=0').get(account);
    requireValue(owner, '客户账号不存在', 404);
    return { ...rechargeCatalog, recharge: this.rechargePrices(), expiresAt: owner.expires_at };
  }
  monthlyPeriods(account: number) {
    return this.db.prepare(`SELECT tier,starts,ends,milk,released FROM milk_monthly_periods p WHERE account=? AND ends>?
      AND NOT EXISTS (SELECT 1 FROM milk_cash_refunds r WHERE r.reference=p.reference AND r.period=p.period) ORDER BY starts`)
      .all(account, Date.now());
  }
  refundRecords(account: number, now = Date.now()) {
    this.wallet(account);
    const monthly = this.db.prepare(`SELECT p.reference,p.period,p.tier,p.starts,p.ends,p.milk,p.released,r.cents,r.grams,r.occurred AS requested,v.verified
      FROM milk_monthly_periods p LEFT JOIN milk_cash_refunds r ON r.reference=p.reference AND r.period=p.period
      LEFT JOIN milk_refund_verifications v ON v.reference=r.reference AND v.period=r.period
      WHERE p.account=? AND (p.ends>? OR r.reference IS NOT NULL) ORDER BY p.starts DESC`).all(account, now);
    const recharge = this.db.prepare(`SELECT m.reference,m.yuan,m.issued,m.occurred,r.cents,r.grams,r.occurred AS requested,v.verified FROM milk_payment_receipts m
      LEFT JOIN milk_cash_refunds r ON r.reference=m.reference AND r.period=-1
      LEFT JOIN milk_refund_verifications v ON v.reference=r.reference AND v.period=r.period WHERE m.account=? AND m.kind='recharge'
      ORDER BY m.occurred DESC`).all(account);
    return { monthly, recharge };
  }
  refundQuote(account: number, reference: unknown, period: unknown, now = Date.now()) {
    requireValue(typeof reference === 'string' && /^[a-zA-Z0-9_.:-]{3,100}$/.test(reference) &&
      typeof period === 'number' && Number.isInteger(period) && period >= -1 && period < 1200, '请选择有效的原收款记录');
    const balance = this.wallet(account);
    if (this.db.prepare('SELECT 1 FROM milk_cash_refunds WHERE account=? AND reference=? AND period=?').get(account, reference, period))
      throw new AppError(409, '这笔收款或套餐周期已经登记退款');
    if (period === -1) {
      const receipt = this.db.prepare("SELECT yuan,issued FROM milk_payment_receipts WHERE reference=? AND account=? AND kind='recharge'")
        .get(reference, account);
      requireValue(receipt && Number(receipt.issued) > 0, '原充值记录不存在', 404);
      const grams = Math.min(Math.max(0, balance.balance), Number(receipt.issued));
      return { reference, period, grams, cents: 100 * Math.ceil(Number(receipt.yuan) * grams / Number(receipt.issued)), frozen: balance.frozen };
    }
    const row = this.db.prepare(`SELECT p.tier,p.milk,p.starts,p.released FROM milk_monthly_periods p JOIN milk_payment_receipts m ON m.reference=p.reference
      WHERE p.reference=? AND p.period=? AND p.account=? AND m.account=p.account AND m.kind='monthly' AND p.ends>?`)
      .get(reference, period, account, now);
    requireValue(row, '未查到仍可取消的套餐月份', 404);
    if (Number(row.starts) > now) return { reference, period, grams: 0, cents: 100 * Number(row.tier), frozen: balance.frozen };
    requireValue(row.released !== null, '套餐奶粉正在发放，请稍后重新核对退款', 409);
    const grams = Math.min(Math.max(0, balance.balance), Number(row.milk));
    return { reference, period, grams, cents: Math.ceil(100 * Number(row.tier) * grams / Number(row.milk)), frozen: balance.frozen };
  }
  refund(account: number, input: { reference?: unknown; period?: unknown; grams?: unknown; cents?: unknown }) {
    return this.atomically(() => {
      const now = Date.now(), quote = this.refundQuote(account, input.reference, input.period, now);
      requireValue(input.grams === quote.grams && input.cents === quote.cents, '退款金额已变化，请重新核对', 409);
      let entry: number | bigint | null = null;
      if (quote.grams) {
        requireValue(this.wallet(account).available >= quote.grams, '余额有未结算冻结，请待释放后重新核对退款', 409);
        const row = this.db.prepare('UPDATE accounts SET milk=milk-? WHERE id=? RETURNING username,milk').get(quote.grams, account)!;
        entry = this.recordAdjustment(account, String(row.username), -quote.grams,
          quote.period === -1 ? '充值退款奶粉收回' : '月费取消奶粉收回', Number(row.milk));
      }
      this.db.prepare('INSERT INTO milk_cash_refunds VALUES(?,?,?,?,?,?,?)')
        .run(quote.reference, quote.period, account, quote.grams, quote.cents, now, entry);
      return { ...quote, ...this.wallet(account), occurred: now, status: 'pending' };
    });
  }
  verifyRefund(account: number, input: { reference?: unknown; period?: unknown; cents?: unknown }, admin: number) {
    const { reference, period, cents } = input;
    requireValue(typeof reference === 'string' && typeof period === 'number' && Number.isInteger(period) &&
      typeof cents === 'number' && Number.isSafeInteger(cents), '请核对退款单及实退金额');
    const refund = this.db.prepare('SELECT cents FROM milk_cash_refunds WHERE account=? AND reference=? AND period=?').get(account, reference, period);
    requireValue(refund, '退款单不存在', 404);
    requireValue(refund.cents === cents, '退款金额已变化，请重新核对', 409);
    this.db.prepare('INSERT OR IGNORE INTO milk_refund_verifications VALUES(?,?,?,?)').run(reference, period, Date.now(), admin);
    return this.db.prepare('SELECT verified FROM milk_refund_verifications WHERE reference=? AND period=?').get(reference, period);
  }
  private monthlyStart(account: number, now: number) {
    const paid = this.db.prepare(`SELECT max(expiry) AS expiry FROM (
      SELECT p.ends AS expiry FROM milk_monthly_periods p WHERE p.account=? AND p.ends>?
        AND NOT EXISTS (SELECT 1 FROM milk_cash_refunds r WHERE r.reference=p.reference AND r.period=p.period)
      UNION ALL
      SELECT m.end_at FROM milk_payment_receipts m WHERE m.account=? AND m.kind='monthly' AND m.end_at>?
        AND NOT EXISTS (SELECT 1 FROM milk_monthly_periods p WHERE p.reference=m.reference)
    )`).get(account, now, account, now);
    return Math.max(now, Number(paid?.expiry ?? 0));
  }
  monthlyQuote(account: number, yuan: number, months: number, now = Date.now()) {
    requireValue(monthlyRates.has(yuan) && Number.isInteger(months) && months >= 1 && months <= 1200, '请选择有效月费档位及月数');
    this.paymentOptions(account);
    const starts = this.monthlyStart(account, now);
    return { starts, ends: addSingaporeMonths(starts, months), yuan: yuan * months, milk: monthlyRates.get(yuan)! * months };
  }
  private credit(account: number, amount: number, note: string) {
    const customer = this.db.prepare('UPDATE accounts SET milk=milk+? WHERE id=? AND milk+?<=1000000000 RETURNING username,milk')
      .get(amount, account, amount);
    if (!customer) return false;
    this.recordAdjustment(account, String(customer.username), amount, note, Number(customer.milk));
    return true;
  }
  rewardFirstWebLogin(account: number) {
    return this.atomically(() => {
      const claim = this.db.prepare(`INSERT INTO milk_first_web_login_rewards(account,occurred)
        SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM client_activity WHERE subject=? AND kind='web_login')
        ON CONFLICT(account) DO NOTHING`).run(account, Date.now(), String(account));
      if (!claim.changes) return false;
      return this.credit(account, 200, '首次登录体验奖励');
    });
  }
  private releaseDuePeriods(now: number, account?: number) {
    const due = account === undefined
      ? this.db.prepare(`SELECT * FROM milk_monthly_periods p WHERE released IS NULL AND starts<=?
        AND NOT EXISTS (SELECT 1 FROM milk_cash_refunds r WHERE r.reference=p.reference AND r.period=p.period) ORDER BY starts LIMIT 100`).all(now)
      : this.db.prepare(`SELECT * FROM milk_monthly_periods p WHERE account=? AND released IS NULL AND starts<=?
        AND NOT EXISTS (SELECT 1 FROM milk_cash_refunds r WHERE r.reference=p.reference AND r.period=p.period) ORDER BY starts`).all(account, now);
    for (const row of due) {
      if (!this.credit(Number(row.account), Number(row.milk), '基础月费套餐到账')) continue;
      this.db.prepare('UPDATE milk_monthly_periods SET released=? WHERE reference=? AND period=?').run(now, row.reference, row.period);
    }
  }
  releaseMonthly() { this.atomically(() => this.releaseDuePeriods(Date.now())); }
  private activityPolicyAt(at: number) {
    const policy = this.db.prepare('SELECT hours,amount FROM milk_activity_policies WHERE starts<=? ORDER BY starts DESC LIMIT 1').get(at);
    return policy ? { hours: Number(policy.hours), amount: Number(policy.amount) } : defaultActivityPolicy;
  }
  activityPolicy(now = Date.now()) {
    const next = this.db.prepare('SELECT starts,hours,amount FROM milk_activity_policies WHERE starts>? ORDER BY starts LIMIT 1').get(now);
    return { options: activityIntervals, current: this.activityPolicyAt(now),
      next: next ? { starts: Number(next.starts), hours: Number(next.hours), amount: Number(next.amount) } : null };
  }
  setActivityPolicy(hours: unknown, amount: unknown, now = Date.now()) {
    requireValue(typeof hours === 'number' && activityIntervals.includes(hours), '请选择 4、6、8 或 12 小时');
    requireValue(typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 1 && amount <= 1_000_000_000,
      '每次发放数量须为 1～1,000,000,000 的整数克数');
    const starts = activityDay(now) + day - singaporeOffset, current = this.activityPolicyAt(now);
    if (hours === current.hours && amount === current.amount) this.db.prepare('DELETE FROM milk_activity_policies WHERE starts=?').run(starts);
    else this.db.prepare(`INSERT INTO milk_activity_policies VALUES(?,?,?)
      ON CONFLICT(starts) DO UPDATE SET hours=excluded.hours,amount=excluded.amount`).run(starts, hours, amount);
    return this.activityPolicy(now);
  }
  activity(account: number, at = Date.now()) {
    const start = activityDay(at), { hours, amount } = this.activityPolicyAt(at);
    const awards = new Map(this.db.prepare(`SELECT r.starts,a.amount FROM milk_activity_rewards r
      LEFT JOIN milk_activity_award_amounts a USING(account,starts) WHERE r.account=? AND r.starts>=? AND r.starts<?`)
      .all(account, start, start + day).map(row => [Number(row.starts), Number(row.amount ?? defaultActivityPolicy.amount)]));
    return Array.from({ length: 24 / hours }, (_, index) => {
      const received = awards.get(start + index * hours * hour);
      return { startHour: index * hours, endHour: (index + 1) * hours, earned: received !== undefined, amount: received ?? amount };
    });
  }
  rewardActivity(account: number, at = Date.now()) {
    const { hours, amount } = this.activityPolicyAt(at), interval = hours * hour;
    const starts = Math.floor((at + singaporeOffset) / interval) * interval;
    this.atomically(() => {
      const eligible = this.db.prepare('SELECT 1 FROM accounts WHERE id=? AND admin=0 AND milk+?<=1000000000').get(account, amount);
      if (eligible && this.db.prepare('INSERT OR IGNORE INTO milk_activity_rewards VALUES(?,?)').run(account, starts).changes) {
        this.db.prepare('INSERT INTO milk_activity_award_amounts VALUES(?,?,?)').run(account, starts, amount);
        this.credit(account, amount, '每日活跃奖励');
      }
    });
  }
  prices() {
    const row = this.db.prepare('SELECT version,prices FROM milk_price_policy WHERE id=1').get();
    return { version: Number(row?.version ?? 1), prices: row
      ? { ...defaultPrices, ...JSON.parse(String(row.prices)) } as BillingPrices : { ...defaultPrices } };
  }
  setPrices(input: any) {
    return this.atomically(() => {
      const policy = this.prices();
      requireValue(input?.version === policy.version, '计费配置已变化，请刷新后重新核对', 409);
      requireValue(input.prices && priceKeys.every(key => Number.isSafeInteger(input.prices[key]) &&
        input.prices[key] >= (key === 'debt' ? 0 : 1) && input.prices[key] <= 1_000_000), '请填写有效的整数计费参数');
      const prices = Object.fromEntries(priceKeys.map(key => [key, input.prices[key]])) as BillingPrices;
      const version = policy.version + 1;
      this.db.prepare('INSERT INTO milk_price_policy VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,prices=excluded.prices')
        .run(version, JSON.stringify(prices));
      return { version, prices };
    });
  }
  rechargePrices(prices = this.prices().prices) {
    return rechargeTiers.map(yuan => [yuan, prices[`recharge${yuan}`]] as [number, number]);
  }
  receivePayment(account: number, input: { kind?: unknown; yuan?: unknown; reference?: unknown; endAt?: unknown; months?: number;
    issued?: number; expectedMilk?: unknown }, after?: () => void) {
    const { kind, yuan, reference, endAt, months } = input;
    requireValue((kind === 'recharge' || kind === 'monthly') && typeof yuan === 'number', '请选择收款用途和档位');
    requireValue(typeof reference === 'string' && /^[a-zA-Z0-9_.:-]{3,100}$/.test(reference),
      '转账参考号须为 3～100 位英文字母、数字或 _.:-，不能含空格');
    const amount = kind === 'monthly' ? monthlyRates.get(yuan) : input.issued ?? new Map(this.rechargePrices()).get(yuan);
    requireValue(amount !== undefined && (kind === 'recharge' || months !== undefined || typeof endAt === 'number' && Number.isSafeInteger(endAt)),
      '未确认的收款档位或有效期');
    return this.atomically(() => {
      const previous = this.db.prepare('SELECT * FROM milk_payment_receipts WHERE reference=?').get(reference);
      if (previous) {
        requireValue(previous.account === account && previous.kind === kind && previous.yuan === yuan * (months ?? 1) &&
          (months !== undefined || previous.end_at === (kind === 'monthly' ? endAt : null)),
          '该转账参考号已登记', 409);
        after?.();
        return { ...this.wallet(account), issued: previous.issued, fee: previous.fee, expiresAt: previous.end_at, repeated: true };
      }
      requireValue(kind !== 'recharge' || input.expectedMilk === undefined || input.expectedMilk === amount,
        '充值兑换比例已变化，请重新打开收款表单核对', 409);
      const fee = 0, now = Date.now();
      const quote = kind === 'monthly' && months !== undefined ? this.monthlyQuote(account, yuan, months, now) : undefined;
      if (!quote) this.paymentOptions(account);
      const starts = quote?.starts ?? (kind === 'monthly' ? this.monthlyStart(account, now) : now);
      const expiry = kind === 'monthly' ? quote?.ends ?? Number(endAt) : null;
      requireValue(expiry === null || expiry > starts,
        '请确认套餐续费后的实际到期时间，已登记周期不能重复续费', 409);
      this.db.prepare('INSERT INTO milk_payment_receipts VALUES(?,?,?,?,?,?,?,?)')
        .run(reference, account, kind, quote?.yuan ?? yuan, quote?.milk ?? amount, fee, expiry, now);
      if (expiry !== null) {
        const insert = this.db.prepare('INSERT INTO milk_monthly_periods VALUES(?,?,?,?,?,?,?,NULL)');
        for (let period = 0; period < (months ?? 1); period++) {
          insert.run(reference, period, account, yuan, addSingaporeMonths(starts, period),
            quote ? addSingaporeMonths(starts, period + 1) : expiry, amount);
        }
        this.db.prepare('UPDATE accounts SET expires_at=max(?,COALESCE(expires_at,0)) WHERE id=?').run(expiry, account);
        this.releaseDuePeriods(now, account);
      } else requireValue(this.credit(account, amount, '普通充值到账'), '收款后账面余额超出上限', 409);
      after?.();
      return { ...this.wallet(account), issued: quote?.milk ?? amount, fee, expiresAt: expiry, repeated: false };
    });
  }
  private atomically<T>(operation: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  advanceTraffic(account: number, id: string, update: () => { amount: number; baseFee?: number; reserve: number; event: string; close?: boolean }) {
    return this.atomically(() => {
      const hold = this.getHold(id);
      requireValue(hold?.account_id === account && hold.state === 'open' && /^transfer_(up|down)$/.test(hold.purpose),
        '传输计费授权已结束', 409);
      const next = update();
      const baseFee = next.baseFee ?? 0, total = next.amount + baseFee;
      const additional = next.reserve + total - (hold.amount - hold.amount_settled);
      if (additional > 0 && this.spendable(account) < additional)
        throw new AppError(409, '可用奶粉不足，已暂停传输', 'MILK_INSUFFICIENT');
      const charge = (amount: number, purpose: string, event: string) => {
        if (!amount) return;
        this.db.prepare('UPDATE accounts SET milk=milk-? WHERE id=?').run(amount, account);
        this.db.prepare(`INSERT INTO milk_billing_ledger(account_id,username,operation_id,purpose,amount,balance,occurred)
          SELECT id,username,?,?,?,milk,? FROM accounts WHERE id=?`).run(event, purpose, amount, Date.now(), account);
      };
      charge(baseFee, hold.purpose + '_base', next.event + ':base');
      charge(next.amount, next.close ? hold.purpose + '_tail' : hold.purpose, next.event);
      const captured = hold.amount_settled + total;
      this.db.prepare('UPDATE milk_holds SET amount=?,amount_settled=?,state=?,updated=? WHERE id=?')
        .run(Math.max(1, captured + next.reserve), captured, next.close ? 'settled' : 'open', Date.now(), id);
    });
  }
  storageOptions(account: number) {
    const row = this.db.prepare(`SELECT a.storage_quota AS quota, e.quota AS purchased
      FROM accounts a LEFT JOIN milk_storage_entitlements e ON a.id=e.account_id
      WHERE a.id=? AND a.admin=0`).get(account);
    requireValue(row && typeof row.quota === 'number', '客户账号不存在', 404);
    const quota = row.quota;
    return { quota, version: storagePriceVersion, options: quota === defaultStorageQuota || quota === row.purchased
      ? Array.from(storagePrices.keys()).filter(bytes => bytes > quota).map(bytes => ({
        bytes, amount: storageQuote(quota, bytes),
      })) : [] };
  }
  purchaseStorage(account: number, id: string, current: number, target: number, version: number) {
    requireValue(typeof id === 'string' && operationKey.test(id) && version === storagePriceVersion, '扩容价格已变化，请刷新后重试', 409);
    return this.atomically(() => {
      const previous = this.getHold(id);
      const purpose = 'storage_' + target;
      if (previous) {
        requireValue(previous.account_id === account && previous.purpose === purpose && previous.state === 'settled',
          '扩容请求已被使用', 409);
        return { ...this.storageOptions(account), ...this.wallet(account) };
      }
      const price = this.storageOptions(account);
      const option = price.options.find(option => option.bytes === target);
      requireValue(price.quota === current && option,
        '扩容档位或差价已变化，赠送及非标准容量请联系管理员', 409);
      const amount = option.amount;
      if (this.spendable(account) < amount) throw new AppError(409, '可用奶粉余额不足', 'MILK_INSUFFICIENT');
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
  temporaryCredit(account: number): { key: string; limit: number; expires: number } | null {
    const row = this.db.prepare('SELECT value FROM milk_billing_settings WHERE key=?').get('temporary_credit:' + account);
    if (!row) return null;
    const credit = JSON.parse(String(row.value)) as { key: string; limit: number; expires: number };
    return credit.expires > Date.now() ? credit : null;
  }
  setTemporaryCredit(account: number, key: string, limit: number | null) {
    return this.atomically(() => {
      this.wallet(account);
      const current = this.temporaryCredit(account), setting = 'temporary_credit:' + account;
      requireValue(!current || current.key === key, '账号已有其他临时信用额度生效', 409);
      if (limit === null) {
        this.db.prepare('DELETE FROM milk_billing_settings WHERE key=?').run(setting);
        return null;
      }
      const next = { key, limit, expires: Date.now() + 5 * 60_000 };
      this.db.prepare('INSERT INTO milk_billing_settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(setting, JSON.stringify(next));
      return next;
    });
  }
  spendable(account: number) {
    return this.wallet(account).available + (this.temporaryCredit(account)?.limit ?? 0);
  }
  chargeMessage(account: number, hold: string, event: string, kind: 'sent' | 'commentary' | 'final', at: number) {
    return this.atomically(() => {
      const purpose = 'codex_' + kind;
      if (this.db.prepare('SELECT 1 FROM milk_billing_ledger WHERE operation_id=? UNION ALL SELECT 1 FROM milk_charge_exceptions WHERE event=?').get(event, event)) return;
      const reservation = this.getHold(hold);
      if (!reservation || reservation.account_id !== account || reservation.state !== 'open' || reservation.purpose !== 'codex_turn') return;
      const price = this.db.prepare('SELECT sent,commentary,final,debt FROM milk_turn_prices WHERE id=?').get(hold) as
        Pick<BillingPrices, 'sent' | 'commentary' | 'final' | 'debt'> | undefined ?? defaultPrices;
      const remaining = reservation.amount - reservation.amount_settled, amount = price[kind];
      const floor = kind === 'final' ? -price.debt : Math.min(0, price.final + 1 - price.debt);
      if (this.wallet(account).available + remaining - amount < floor) {
        this.db.prepare('INSERT INTO milk_charge_exceptions VALUES(?,?,?,?,?,?)').run(event, account, purpose, amount, at, '欠费上限，未扣款');
        return;
      }
      this.db.prepare('UPDATE accounts SET milk=milk-? WHERE id=?').run(amount, account);
      const capture = Math.min(amount, kind === 'commentary' ? Math.max(remaining - price.final, 0) : remaining);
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
      this.openMessageHold(account, message);
    });
  }
  holdMessage(account: number, id: string) {
    return this.atomically(() => this.openMessageHold(account, id));
  }
  private openMessageHold(account: number, id: string) {
    const previous = this.getHold(id);
    const { sent, commentary, final, debt } = this.prices().prices;
    const limit = this.temporaryCredit(account)?.limit ?? debt;
    return this.openHold(account, id, 'codex_turn', previous?.amount ?? Math.max(15, sent + final), () =>
      this.db.prepare('INSERT INTO milk_turn_prices VALUES(?,?,?,?,?)').run(id, sent, commentary, final, limit));
  }
  holdAmount(id: string) { return this.getHold(id)?.amount; }
  private openHold(account: number, id: string, purpose: string, amount: number, apply?: () => void) {
    requireValue(operationKey.test(id) && /^[a-z_]{1,32}$/.test(purpose) && Number.isSafeInteger(amount) && amount > 0, '计费授权参数无效');
      const prior = this.getHold(id);
      if (prior) {
        requireValue(prior.account_id === account && prior.purpose === purpose && prior.amount === amount, '计费授权标识冲突', 409);
        return prior.state;
      }
      if (this.spendable(account) < amount) throw new AppError(409, '可用奶粉余额不足', 'MILK_INSUFFICIENT');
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
      const credit = this.temporaryCredit(account);
      const changed = this.db.prepare('UPDATE accounts SET milk=milk-? WHERE id=? AND (milk>=? OR (? IS NULL AND ?=\'image_compression\'))')
        .run(amount, account, amount - (credit?.limit ?? 0), credit?.limit ?? null, row.purpose);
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
    return this.db.prepare('INSERT INTO milk_entries(account_id,username,delta,note,balance,occurred) VALUES(?,?,?,?,?,?)')
      .run(account, username, delta, note, balance, Date.now()).lastInsertRowid;
  }
  statement(account: number, limit = 100, offset = 0) {
    return this.db.prepare(`
      SELECT id,purpose,delta,balance,occurred FROM (
      SELECT 'manual:' || id AS id, 0 AS source, id AS sequence, CASE
        WHEN note = '运行环境槽位结算' THEN '运行环境槽位租用'
        WHEN note IN ('运行环境槽位租用','闲置运行环境存储费','基础月费套餐到账','普通充值到账','并行任务槽位租用',
          '附加租用任务槽位调整（多退少补）','运行环境槽位租用(多退少补)','运行环境槽位租用(退订)',
          '客户额外运行环境月费','充值退款奶粉收回','月费取消奶粉收回','每日活跃奖励','首次登录体验奖励') THEN note
        ELSE '人工调整' END AS purpose, delta, balance, occurred FROM milk_entries WHERE account_id=?
      UNION ALL
      SELECT 'billing:' || sequence, 1, sequence, purpose, -amount, balance, occurred FROM milk_billing_ledger WHERE account_id=? AND username IS NOT NULL
      ) ORDER BY occurred DESC, source DESC, sequence DESC LIMIT ? OFFSET ?`).all(account, account, limit, offset);
  }
  statementPage(account: number, requested: number) {
    const size = 50;
    const total = Number(this.db.prepare(`SELECT (SELECT count(*) FROM milk_entries WHERE account_id=?) +
      (SELECT count(*) FROM milk_billing_ledger WHERE account_id=? AND username IS NOT NULL) AS total`).get(account, account)!.total);
    const page = Math.min(Math.max(1, Math.ceil(total / size)), Number.isSafeInteger(requested) && requested > 0 ? requested : 1);
    return { ...this.wallet(account), entries: this.statement(account, size, (page - 1) * size), page, size, total };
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
