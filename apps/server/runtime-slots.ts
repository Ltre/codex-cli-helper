import type { DatabaseSync } from 'node:sqlite';
import { requireValue } from './common.js';
import type { MilkBilling } from './milk-billing.js';

export const runtimeSlotFees = [0, 1200, 2000, 2800, 3600, 4400, 5200, 6000, 6800, 7600, 8400, 9200];
const fees = runtimeSlotFees;
const offset = 8 * 60 * 60_000;
const dayMs = 86_400_000;
const dayAt = (date: number) => Math.floor((date + offset) / dayMs);
function monthAt(date: number) {
  const singapore = new Date(date + offset);
  return singapore.getUTCFullYear() * 12 + singapore.getUTCMonth();
}
const monthStart = (month: number) => Date.UTC(Math.floor(month / 12), month % 12, 1) - offset;
type Period = { month: number; slots: number; paid: number; valid_until?: number | null };

export class RuntimeSlots {
  constructor(private db: DatabaseSync, private billing: MilkBilling) {
    db.exec(`CREATE TABLE IF NOT EXISTS runtime_slot_months(
      account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, month INTEGER NOT NULL,
      slots INTEGER NOT NULL, paid INTEGER NOT NULL, valid_until INTEGER, PRIMARY KEY(account,month));
      CREATE TABLE IF NOT EXISTS runtime_slot_assignments(
      account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, slot INTEGER NOT NULL,
      environment TEXT NOT NULL UNIQUE REFERENCES environment_bindings(id) ON DELETE CASCADE, PRIMARY KEY(account,slot));
      CREATE TABLE IF NOT EXISTS runtime_slot_transactions(
      operation TEXT PRIMARY KEY, account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, slots INTEGER NOT NULL,
      months INTEGER NOT NULL, details TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS runtime_slot_transactions_account ON runtime_slot_transactions(account);
      CREATE TABLE IF NOT EXISTS runtime_slot_ledger_entries(
      operation TEXT PRIMARY KEY REFERENCES runtime_slot_transactions(operation) ON DELETE CASCADE,
      entry INTEGER NOT NULL UNIQUE REFERENCES milk_entries(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS runtime_slot_idle(environment TEXT PRIMARY KEY REFERENCES environment_bindings(id) ON DELETE CASCADE, charged_through INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS runtime_slot_migration(singleton INTEGER PRIMARY KEY CHECK(singleton=1));`);
    this.transaction(() => {
      if (!db.prepare('INSERT OR IGNORE INTO runtime_slot_migration VALUES(1)').run().changes) return;
      const now = Date.now(), month = monthAt(now);
      for (const a of db.prepare(`SELECT a.id,a.expires_at,e.slots FROM accounts a
        LEFT JOIN milk_environment_entitlements e ON e.account=a.id WHERE a.admin=0`).all()) {
        const account = Number(a.id), legacySlots = Math.max(0, Math.min(3, Number(a.slots ?? 1) - 1));
        if (legacySlots && Number(a.expires_at) > now) {
          for (let period = month; period <= monthAt(Number(a.expires_at) - 1); period++)
            db.prepare('INSERT INTO runtime_slot_months VALUES(?,?,?,?,?)').run(account, period, legacySlots, fees[legacySlots], Number(a.expires_at));
        }
        const environments = db.prepare('SELECT id FROM environment_bindings WHERE account_id=? ORDER BY rowid').all(account);
        for (const environment of environments) this.assignFree(account, String(environment.id), false);
      }
    });
  }

  private transaction<T>(work: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = work(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private account(account: number) {
    const owner = this.db.prepare('SELECT username FROM accounts WHERE id=? AND admin=0').get(account);
    requireValue(owner, '客户账号不存在', 404);
    return String(owner.username);
  }
  private count(account: number, month = monthAt(Date.now()), at = Date.now()) {
    return Number(this.db.prepare('SELECT slots FROM runtime_slot_months WHERE account=? AND month=? AND (valid_until IS NULL OR valid_until>?)')
      .get(account, month, at)?.slots ?? 0);
  }
  active(account: number) {
    return new Set(this.db.prepare('SELECT environment FROM runtime_slot_assignments WHERE account=? AND slot<=?')
      .all(account, this.count(account)).map(row => String(row.environment)));
  }
  checkSpace(account: number) {
    requireValue(this.active(account).size <= this.count(account), '当前运行环境槽位已满，请先租用或腾出槽位', 409);
  }
  expire(account: number, now = Date.now()) {
    const month = monthAt(now), currentCount = this.count(account, month);
    const ended = this.db.prepare(`SELECT x.environment,x.slot FROM runtime_slot_assignments x
      WHERE x.account=? AND x.slot>?`).all(account, currentCount);
    for (const row of ended) {
      const valid = this.db.prepare('SELECT month,valid_until FROM runtime_slot_months WHERE account=? AND month<=? AND slots>=? ORDER BY month DESC LIMIT 1')
        .get(account, month, row.slot);
      const since = typeof valid?.valid_until === 'number' ? Math.min(now, monthStart(Number(valid.month) + 1), valid.valid_until)
        : typeof valid?.month === 'number' ? Math.min(now, monthStart(valid.month + 1)) : now;
      this.db.prepare('INSERT OR IGNORE INTO runtime_slot_idle VALUES(?,?)').run(row.environment, dayAt(since));
    }
    this.db.prepare('DELETE FROM runtime_slot_assignments WHERE account=? AND slot>?').run(account, currentCount);
  }
  assignFree(account: number, environment: string, required = true) {
    this.expire(account);
    if (this.active(account).has(environment)) return;
    const allocated = new Set(this.db.prepare('SELECT slot FROM runtime_slot_assignments WHERE account=?').all(account).map(row => Number(row.slot)));
    const slot = Array.from({ length: this.count(account) + 1 }, (_, index) => index).find(index => !allocated.has(index));
    if (required) requireValue(slot !== undefined, '当前运行环境槽位已满，请先租用或腾出槽位', 409);
    if (slot === undefined) return;
    this.db.prepare('INSERT INTO runtime_slot_assignments VALUES(?,?,?)').run(account, slot, environment);
    this.db.prepare('DELETE FROM runtime_slot_idle WHERE environment=?').run(environment);
  }
  assign(account: number, environment: string, slot: unknown) {
    requireValue(slot === null || Number.isInteger(slot) && Number(slot) >= 0 && Number(slot) < fees.length, '运行环境槽位无效');
    return this.transaction(() => {
      this.account(account);
      this.collectIdle(account);
      requireValue(this.db.prepare('SELECT 1 FROM environment_bindings WHERE account_id=? AND id=?').get(account, environment), '运行环境未绑定', 404);
      requireValue(slot === null || Number(slot) <= this.count(account), '该租用槽位尚未购买或已到期', 409);
      const occupied = slot === null ? undefined : this.db.prepare('SELECT environment FROM runtime_slot_assignments WHERE account=? AND slot=?').get(account, Number(slot));
      requireValue(!occupied || occupied.environment === environment, '槽位已被占用，请先将原环境设为闲置', 409);
      this.db.prepare('DELETE FROM runtime_slot_assignments WHERE account=? AND environment=?').run(account, environment);
      if (slot === null) this.db.prepare('INSERT OR IGNORE INTO runtime_slot_idle VALUES(?,?)').run(environment, dayAt(Date.now()));
      else {
        this.db.prepare('INSERT INTO runtime_slot_assignments VALUES(?,?,?)').run(account, Number(slot), environment);
        this.db.prepare('DELETE FROM runtime_slot_idle WHERE environment=?').run(environment);
      }
      return this.view(account);
    });
  }
  view(account: number, at = Date.now()) {
    this.account(account);
    const now = monthAt(at), current = this.count(account, now, at);
    const slots = this.db.prepare('SELECT slot,environment FROM runtime_slot_assignments WHERE account=? AND slot<=?').all(account, current);
    const environments = this.db.prepare(`SELECT b.id,l.label FROM environment_bindings b LEFT JOIN environment_labels l USING(uid)
      WHERE b.account_id=? ORDER BY b.rowid`).all(account).map((env, index) => ({
      id: env.id, label: env.label || '运行环境 ' + (index + 1), slot: slots.find(row => row.environment === env.id)?.slot ?? null,
    }));
    const periods = this.db.prepare('SELECT month,slots,paid,valid_until FROM runtime_slot_months WHERE account=? AND month>=? ORDER BY month').all(account, now) as unknown as Period[];
    const leases = Array.from({ length: current }, (_, index) => {
      const slot = index + 1;
      let expires = monthStart(now);
      for (const row of periods) {
        if (row.slots < slot || monthStart(row.month) !== expires) break;
        expires = Math.min(monthStart(row.month + 1), row.valid_until ?? Infinity);
      }
      return { slot, expires };
    });
    return { environments, current, leases, periods: periods.map(row => ({ ...row, starts: monthStart(row.month) })), fees, idleDaily: 20, cancellableFrom: now + 1 };
  }
  quote(account: number, slotValue: unknown, monthValue: unknown, now = Date.now(), cancelFrom?: unknown) {
    this.account(account);
    requireValue(typeof slotValue === 'number' && Number.isInteger(slotValue) && slotValue >= 1 && slotValue < fees.length &&
      typeof monthValue === 'number' && Number.isInteger(monthValue) && monthValue >= 0 && monthValue <= 1200, '请选择 1～11 个附加槽位及有效租用月数');
    const month = monthAt(now);
    const existing = this.db.prepare('SELECT month,slots,paid,valid_until FROM runtime_slot_months WHERE account=? AND month>=? ORDER BY month')
      .all(account, month) as unknown as Period[];
    const currentPeriod = existing.find(row => row.month === month);
    const currentSlots = currentPeriod?.slots ?? 0;
    const activeSlots = currentPeriod?.valid_until != null && currentPeriod.valid_until <= now ? 0 : currentSlots;
    if (cancelFrom !== undefined) {
      requireValue(typeof cancelFrom === 'number' && Number.isSafeInteger(cancelFrom) && cancelFrom >= month + 1 &&
        existing.some(row => row.month === cancelFrom) && monthValue === 0, '只能从次月起撤销已购买的租期', 409);
      const details = existing.map(row => {
        const cancel = row.month >= cancelFrom;
        return { month: row.month, starts: monthStart(row.month), before: row.slots, slots: cancel ? 0 : row.slots,
          amount: cancel ? -row.paid : 0, paid: cancel ? 0 : row.paid, cancelled: cancel };
      });
      return { currentSlots: activeSlots, details, total: details.reduce((sum, row) => sum + row.amount, 0), cancelFrom };
    }
    const assigned = Number(this.db.prepare('SELECT count(*) AS total FROM runtime_slot_assignments WHERE account=? AND slot BETWEEN 1 AND ?')
      .get(account, activeSlots)?.total ?? 0);
    requireValue(assigned <= slotValue, '请先腾出足够的附加租用槽位', 409);
    const periodCount = (existing.at(-1)?.month ?? month - 1) - month + 1 + monthValue;
    requireValue(periodCount > 0, '首次购买至少租用 1 个月');
    const byMonth = new Map(existing.map(period => [period.month, period]));
    const details = Array.from({ length: periodCount }, (_, index) => {
      const monthId = month + index, previous = byMonth.get(monthId), price = fees[slotValue];
      const amount = !previous ? price : index === 0 ? Math.max(0, price - previous.paid) : price - previous.paid;
      return { month: monthId, starts: monthStart(monthId), before: previous?.slots ?? 0, slots: slotValue, amount, paid: index === 0 ? Math.max(price, previous?.paid ?? 0) : price };
    });
    return { currentSlots: activeSlots, details, total: details.reduce((sum, row) => sum + row.amount, 0) };
  }
  purchase(account: number, input: { operation?: unknown; slots?: unknown; months?: unknown; expected?: unknown; expectedDetails?: unknown; cancelFrom?: unknown },
    receipt?: { reference: string; yuan: number; milkPerYuan: number }, after?: () => void) {
    const { operation, slots, months, expected, cancelFrom } = input;
    requireValue(cancelFrom === undefined || !receipt && input.expectedDetails !== undefined, '请确认逐月退订明细');
    requireValue(typeof operation === 'string' && /^[a-f0-9-]{36}$/.test(operation) && Number.isSafeInteger(expected), '结算确认无效');
    return this.transaction(() => {
      const username = this.account(account);
      const previous = this.db.prepare('SELECT account,slots,months,details FROM runtime_slot_transactions WHERE operation=?').get(operation);
      if (previous) {
        requireValue(previous.account === account && previous.slots === slots && previous.months === months, '结算标识已被使用', 409);
        const confirmed = JSON.parse(String(previous.details));
        requireValue(confirmed.total === expected && confirmed.cancelFrom === cancelFrom &&
          (receipt ? confirmed.reference === receipt.reference : !confirmed.reference), '结算确认与原记录不一致', 409);
        after?.();
        return { ...confirmed, ...this.billing.wallet(account) };
      }
      this.collectIdle(account);
      const quote = this.quote(account, slots, months, Date.now(), cancelFrom);
      requireValue(quote.total === expected, '结算金额已变化，请重新核对', 409);
      requireValue(input.expectedDetails === undefined || JSON.stringify(input.expectedDetails) === JSON.stringify(quote.details),
        '逐月结算明细已变化，请重新核对', 409);
      if (receipt) {
        requireValue(/^[a-zA-Z0-9_.:-]{3,100}$/.test(receipt.reference), '转账参考号格式无效');
        requireValue(quote.total > 0 && receipt.yuan === quote.total / receipt.milkPerYuan, '实收金额与槽位报价不一致', 409);
        requireValue(!this.db.prepare('SELECT 1 FROM milk_payment_receipts WHERE reference=?').get(receipt.reference), '该转账参考号已登记', 409);
        this.db.prepare('INSERT INTO milk_payment_receipts VALUES(?,?,?,?,?,?,?,?)')
          .run(receipt.reference, account, 'runtime', receipt.yuan, 0, quote.total, null, Date.now());
      } else {
        const wallet = this.billing.wallet(account);
        requireValue(quote.total <= 0 || wallet.available >= quote.total, '可用奶粉不足', 409);
        requireValue(wallet.balance - quote.total <= 1_000_000_000, '退还后奶粉余额超过上限', 409);
      }
      const save = this.db.prepare(`INSERT INTO runtime_slot_months VALUES(?,?,?,?,NULL)
        ON CONFLICT(account,month) DO UPDATE SET slots=excluded.slots,paid=excluded.paid,valid_until=NULL`);
      if (typeof cancelFrom === 'number') this.db.prepare('DELETE FROM runtime_slot_months WHERE account=? AND month>=?').run(account, cancelFrom);
      else {
        const occupied = this.db.prepare('SELECT slot FROM runtime_slot_assignments WHERE account=? AND slot>0 ORDER BY slot')
          .all(account).map(row => Number(row.slot));
        const move = this.db.prepare('UPDATE runtime_slot_assignments SET slot=? WHERE account=? AND slot=?');
        const gaps = Array.from({ length: Number(slots) }, (_, index) => index + 1).filter(slot => !occupied.includes(slot));
        occupied.filter(slot => slot > Number(slots)).forEach((slot, index) => move.run(gaps[index], account, slot));
        for (const row of quote.details) save.run(account, row.month, row.slots, row.paid);
      }
      const details = { ...quote, ...(receipt ? { reference: receipt.reference } : {}) };
      this.db.prepare('INSERT INTO runtime_slot_transactions VALUES(?,?,?,?,?)').run(operation, account, Number(slots), Number(months), JSON.stringify(details));
      if (!receipt && quote.total) {
        const balance = this.db.prepare('UPDATE accounts SET milk=milk-? WHERE id=? RETURNING milk').get(quote.total, account)!;
        const purpose = typeof cancelFrom === 'number' ? '运行环境槽位租用(退订)' :
          quote.details.some(row => row.amount < 0) ? '运行环境槽位租用(多退少补)' : '运行环境槽位租用';
        const entry = this.billing.recordAdjustment(account, username, -quote.total, purpose, Number(balance.milk));
        this.db.prepare('INSERT INTO runtime_slot_ledger_entries(operation,entry) VALUES(?,?)').run(operation, entry);
      }
      after?.();
      return { ...quote, ...this.billing.wallet(account) };
    });
  }
  ledgerSettlement(account: number, entry: number) {
    const ledger = this.db.prepare(`SELECT delta FROM milk_entries WHERE account_id=? AND id=?
      AND note IN ('运行环境槽位租用','运行环境槽位结算','运行环境槽位租用(多退少补)','运行环境槽位租用(退订)')`).get(account, entry);
    requireValue(ledger, '运行环境槽位流水不存在', 404);
    const direct = this.db.prepare(`SELECT t.details FROM runtime_slot_ledger_entries l
      JOIN runtime_slot_transactions t ON t.operation=l.operation WHERE t.account=? AND l.entry=?`).get(account, entry);
    // Historical purchases wrote the quote and its signed ledger delta in the same immediate transaction.
    // Daily idle charges, cash receipts and zero-delta settlements never enter this sequence.
    const historical = direct ?? this.db.prepare(`WITH settlements AS (
      SELECT t.details,l.entry AS linked,json_extract(t.details,'$.total') AS total,
        date((json_extract(t.details,'$.details[0].starts')+28800000)/1000,'unixepoch','start of month') AS month,
        row_number() OVER (ORDER BY t.rowid) AS position
      FROM runtime_slot_transactions t LEFT JOIN runtime_slot_ledger_entries l ON l.operation=t.operation
      WHERE t.account=? AND json_type(t.details,'$.reference') IS NULL AND json_extract(t.details,'$.total')<>0
    ), ledger AS (
      SELECT id,delta,date((occurred+28800000)/1000,'unixepoch','start of month') AS month,
        row_number() OVER (ORDER BY id) AS position FROM milk_entries
      WHERE account_id=? AND note IN ('运行环境槽位租用','运行环境槽位结算','运行环境槽位租用(多退少补)','运行环境槽位租用(退订)')
    ) SELECT s.details FROM settlements s JOIN ledger l USING(position) WHERE l.id=?
      AND (SELECT count(*) FROM settlements)=(SELECT count(*) FROM ledger)
      AND NOT EXISTS (SELECT 1 FROM settlements x JOIN ledger y USING(position)
        WHERE x.total IS NOT -y.delta OR x.month IS NOT y.month OR (x.linked IS NOT NULL AND x.linked<>y.id))`)
      .get(account, account, entry);
    if (!historical) return null;
    const quote = JSON.parse(String(historical.details)) as ReturnType<RuntimeSlots['quote']>;
    if (quote.total !== -Number(ledger.delta)) return null;
    return { source: direct ? 'recorded' : 'reconciled', periods: quote.details.filter(row => row.amount !== 0)
      .map(({ starts, before, slots, amount }) => ({ starts, before, slots, amount })) };
  }
  private collectIdle(account: number, now = Date.now()) {
    this.expire(account, now);
    const day = dayAt(now);
    this.db.prepare(`INSERT OR IGNORE INTO runtime_slot_idle SELECT b.id,? FROM environment_bindings b
      WHERE b.account_id=? AND NOT EXISTS (SELECT 1 FROM runtime_slot_assignments a WHERE a.environment=b.id)`).run(day, account);
    const rows = this.db.prepare(`SELECT i.environment,i.charged_through FROM runtime_slot_idle i JOIN environment_bindings b ON i.environment=b.id
      WHERE b.account_id=? AND i.charged_through<?`).all(account, day);
    for (const row of rows) {
      const amount = 20 * (day - Number(row.charged_through));
      const owner = this.db.prepare('UPDATE accounts SET milk=milk-? WHERE id=? RETURNING username,milk').get(amount, account)!;
      this.billing.recordAdjustment(account, String(owner.username), -amount, '闲置运行环境存储费', Number(owner.milk));
      this.db.prepare('UPDATE runtime_slot_idle SET charged_through=? WHERE environment=?').run(day, row.environment);
    }
  }
  tick() {
    for (const row of this.db.prepare('SELECT DISTINCT account_id FROM environment_bindings').all())
      this.transaction(() => this.collectIdle(Number(row.account_id)));
  }
}
