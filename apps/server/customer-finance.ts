import type { DatabaseSync } from 'node:sqlite';
import { requireValue } from './common.js';
import { taskRentalPrice } from './milk-billing.js';
import type { RuntimeSlots } from './runtime-slots.js';

const day = 86_400_000, offset = 8 * 3600_000;
const categories = ['充值', '扣费', '退款', '人工调整', '奖励'];
const manualKind = `CASE
      WHEN note IN ('基础月费套餐到账','普通充值到账') THEN '充值'
      WHEN note IN ('运行环境槽位租用','运行环境槽位结算','运行环境槽位租用(多退少补)','运行环境槽位租用(退订)',
        '附加租用任务槽位调整（多退少补）') THEN IIF(delta>0,'退款','扣费')
      WHEN note IN ('客户额外运行环境月费','闲置运行环境存储费','并行任务槽位租用') THEN '扣费'
      WHEN note IN ('每日活跃奖励','时段活跃奖励','首次登录体验奖励') THEN '奖励'
      ELSE '人工调整' END`;
const history = `WITH history AS (
  SELECT 'manual:'||id AS id,id AS sequence,0 AS source,occurred,delta,balance,note AS purpose,
    ${manualKind} AS kind
    FROM milk_entries WHERE account_id=?
  UNION ALL
  SELECT 'billing:'||sequence,sequence,1,occurred,-amount,balance,purpose,'扣费'
    FROM milk_billing_ledger WHERE account_id=?
), entries AS (
  SELECT id,sequence,source,occurred,delta,balance,kind,
    CASE purpose WHEN '运行环境槽位结算' THEN '运行环境槽位租用' ELSE purpose END AS purpose FROM history
)`;
const sortable = 'occurred DESC,source DESC,sequence DESC';
const localDate = (value: number) => new Date(value + offset).toISOString().slice(0, 10);
function dateFilter(value?: string, fallback = 0) {
  if (!value) return fallback;
  requireValue(/^\d{4}-\d\d-\d\d$/.test(value), '日期格式无效');
  const time = Date.parse(value + 'T00:00:00+08:00');
  requireValue(Number.isSafeInteger(time) && localDate(time) === value, '日期无效');
  return time;
}
function filters(account: number, query: Record<string, string>) {
  const start = dateFilter(query.start), end = query.end ? dateFilter(query.end) + day : 253402300799999;
  requireValue(start < end && (!query.kind || categories.includes(query.kind)) && (query.purpose?.length ?? 0) <= 180, '流水筛选无效');
  return { params: [account, account, start, end, query.kind || '', query.kind || '', query.purpose || '', query.purpose || ''] as const,
    range: [account, account, start, end] as const,
    clause: "WHERE occurred>=? AND occurred<? AND (?='' OR kind=?) AND (?='' OR purpose=?)" };
}

export class CustomerFinance {
  constructor(private db: DatabaseSync, private runtime: RuntimeSlots, private taskRate = () => taskRentalPrice) {}
  todaySpend(now = Date.now()) {
    const today = Math.floor((now + offset) / day) * day - offset;
    const next = today + day;
    return new Map(this.db.prepare(`SELECT account_id,sum(amount) AS total FROM (
      SELECT account_id,amount FROM milk_billing_ledger WHERE occurred>=? AND occurred<?
      UNION ALL SELECT account_id,-delta FROM milk_entries WHERE occurred>=? AND occurred<? AND ${manualKind}='扣费'
    ) GROUP BY account_id`).all(today, next, today, next).map(row => [Number(row.account_id), Number(row.total)]));
  }
  private customer(id: number) {
    const account = this.db.prepare('SELECT username,milk,storage_quota FROM accounts WHERE id=? AND admin=0').get(id);
    requireValue(account, '客户账号不存在', 404);
    return account;
  }
  view(account: number, query: Record<string, string>, now = Date.now()) {
    const customer = this.customer(account), { params, range, clause } = filters(account, query);
    const page = Math.max(1, Math.min(1_000_000, Number.parseInt(query.page, 10) || 1)), size = 80;
    const core = this.db.prepare(history + ` SELECT
      COALESCE(sum(IIF(kind='充值',delta,0)),0) AS recharge, COALESCE(sum(IIF(kind='扣费',-delta,0)),0) AS debit,
      COALESCE(sum(IIF(kind='退款',delta,0)),0) AS refund, COALESCE(sum(IIF(kind='人工调整',delta,0)),0) AS adjustments
      FROM entries WHERE occurred>=? AND occurred<?`).get(...range)!;
    const composition = this.db.prepare(history + ` SELECT purpose,sum(-delta) AS net FROM entries
      WHERE occurred>=? AND occurred<? AND kind IN ('扣费','退款') GROUP BY purpose ORDER BY net DESC`).all(...range);
    const local = "(occurred+28800000)/1000,'unixepoch'";
    const periodKey = query.spendPeriod === '周' ? `date(${local},'weekday 0','-6 days')` : query.spendPeriod === '月' ?
      `strftime('%Y-%m',${local})` : `date(${local})`;
    const spend = this.db.prepare(history + ` SELECT ${periodKey} AS period,purpose,sum(-delta) AS amount FROM entries
      WHERE occurred>=? AND occurred<? AND kind IN ('扣费','退款') GROUP BY period,purpose ORDER BY period DESC,purpose`).all(...range);
    const calendar = new Date(now + offset);
    const thisMonth = Date.UTC(calendar.getUTCFullYear(), calendar.getUTCMonth(), 1) - offset;
    const nextMonth = Date.UTC(calendar.getUTCFullYear(), calendar.getUTCMonth() + 1, 1) - offset;
    const nextMonthEnd = Date.UTC(calendar.getUTCFullYear(), calendar.getUTCMonth() + 2, 1) - offset;
    const nextDays = (nextMonthEnd - nextMonth) / day;
    const monthlySpend = this.db.prepare(history + ` SELECT COALESCE(sum(-delta),0) net,
      count(DISTINCT IIF(kind='扣费',date((occurred+28800000)/1000,'unixepoch'),NULL)) AS activeDays
      FROM entries WHERE occurred>=? AND occurred<=? AND kind IN ('扣费','退款')`).get(account, account, thisMonth, now)!;
    const monthNet = Number(monthlySpend.net), activeDays = Number(monthlySpend.activeDays);
    const periods = {
      日: ['%Y-%m-%d', now - 29 * day], 周: ['%Y-W%W', now - 83 * day],
      月: ['%Y-%m', Date.UTC(calendar.getUTCFullYear(), calendar.getUTCMonth() - 5, 1) - offset],
      年: ['%Y', Date.UTC(calendar.getUTCFullYear() - 4, 0, 1) - offset],
    } as const;
    const [format, since] = periods[query.period as keyof typeof periods] ?? periods.月;
    const trend = this.db.prepare(history + ` SELECT strftime(?,(occurred+28800000)/1000,'unixepoch') AS period,
      sum(IIF(kind='充值',delta,0)) AS recharge,sum(IIF(kind IN ('扣费','退款'),-delta,0)) AS net
      FROM entries WHERE occurred>=? GROUP BY period ORDER BY period`).all(account, account, format, since);
    const balance = this.db.prepare(history + `, ranked AS (
      SELECT occurred,balance,date((occurred+28800000)/1000,'unixepoch') AS day,
      row_number() OVER(PARTITION BY date((occurred+28800000)/1000,'unixepoch') ORDER BY ${sortable}) AS order_in_day
      FROM entries WHERE balance IS NOT NULL AND occurred>=?)
      SELECT day,balance FROM ranked WHERE order_in_day=1 ORDER BY day`).all(account, account, now - 29 * day);
    const earlier = this.db.prepare(history + ' SELECT balance FROM entries WHERE occurred<? AND balance IS NOT NULL ORDER BY ' + sortable + ' LIMIT 1')
      .get(account, account, now - 29 * day);
    if (earlier) balance.unshift({ day: localDate(now - 29 * day), balance: earlier.balance });
    const ledger = this.db.prepare(history + ` SELECT * FROM entries ${clause} ORDER BY ${sortable} LIMIT ? OFFSET ?`)
      .all(...params, size, (page - 1) * size);
    const total = this.db.prepare(history + ' SELECT count(*) AS count FROM entries ' + clause).get(...params)!.count;
    const purposes = this.db.prepare(history + ' SELECT DISTINCT purpose FROM entries ORDER BY purpose LIMIT 500').all(account, account).map(row => row.purpose);
    const runtime = this.runtime.view(account, now);
    const idle = runtime.environments.filter(environment => environment.slot === null).length;
    const rentalPeriods = runtime.periods.map(row => {
      const monthEnd = Date.UTC(Math.floor((row.month + 1) / 12), (row.month + 1) % 12, 1) - offset;
      const end = Math.min(monthEnd, row.valid_until ?? monthEnd);
      const status = row.starts > now ? '未来预付' : end <= now ? '本月已到期' : '当月生效';
      return { starts: row.starts, end, slots: row.slots, paid: row.paid, status };
    });
    const rental = {
      periods: rentalPeriods,
      active: rentalPeriods.find(row => row.status === '当月生效')?.paid ?? 0,
      prepaid: rentalPeriods.filter(row => row.status === '未来预付').reduce((total, row) => total + row.paid, 0),
    };
    const prepaid = runtime.periods.find(row => row.starts === nextMonth);
    const runtimeRenewalNeeded = runtime.current > 0 && (!prepaid || prepaid.slots < runtime.current ||
      (prepaid.valid_until ?? nextMonthEnd) < nextMonthEnd);
    // A shorter expiry can leave a coverage gap even when the monthly fee is already paid.
    const runtimeDue = runtimeRenewalNeeded ? Math.max(0, runtime.fees[runtime.current] - (prepaid?.paid ?? 0)) : 0;
    const runtimeUntil = runtime.leases.length ? Math.min(...runtime.leases.map(lease => lease.expires)) : undefined;
    const rented = this.db.prepare('SELECT slot,expires FROM rented_task_slots WHERE account=? AND expires>? ORDER BY slot').all(account, now);
    const rate = this.taskRate();
    const taskDue = rented.filter(slot => Number(slot.expires) < nextMonthEnd).length * rate;
    const plans = `SELECT tier,starts,ends FROM milk_monthly_periods p WHERE account=?
      AND NOT EXISTS (SELECT 1 FROM milk_cash_refunds r WHERE r.reference=p.reference AND r.period=p.period)`;
    const plan = this.db.prepare(plans + ' AND starts<=? AND ends>? ORDER BY starts DESC LIMIT 1').get(account, now, now);
    const nextPlan = this.db.prepare(plans + ' AND starts<? AND ends>? ORDER BY starts LIMIT 1')
      .get(account, nextMonthEnd, nextMonth);
    const planDue = nextPlan ? 0 : null;
    const forecast = { fixed: taskDue + runtimeDue, idle, daily: runtime.idleDaily,
      idleNext: idle * runtime.idleDaily * nextDays, runtimeDue, taskDue, taskRate: rate, planDue, runtimeSlots: runtime.current,
      runtimeRenewalNeeded, runtimeUntil, rented, plan, nextPlan, capacity: customer.storage_quota };
    const net = Number(core.debit) - Number(core.refund);
    const daily = activeDays ? monthNet / activeDays : 0;
    return { customer, core: { recharge: Number(core.recharge), debit: Number(core.debit), refund: Number(core.refund),
      adjustments: Number(core.adjustments), net, monthNet, activeDays, days: daily > 0 ? Math.max(0, Math.floor(Number(customer.milk) / daily)) : null },
      composition, spend, trend, balance, ledger, total, page, size, purposes, forecast, rental };
  }
  csv(account: number, query: Record<string, string>) {
    this.customer(account);
    const { params, clause } = filters(account, query);
    const rows = this.db.prepare(history + ` SELECT * FROM entries ${clause} ORDER BY ${sortable}`).iterate(...params);
    const cell = (value: unknown) => {
      const string = String(value ?? '');
      const safe = typeof value === 'string' && /^[=+\-@\t\r]/.test(string) ? "'" + string : string;
      return '"' + safe.replaceAll('"', '""') + '"';
    };
    return (function* () {
      yield '\uFEFF时间（新加坡）,交易类型,交易项目,变动量(g),余额(g),交易编号\r\n';
      for (const row of rows) {
        const date = new Date(Number(row.occurred) + offset).toISOString().replace('T', ' ').slice(0, 19);
        yield [date, row.kind, row.purpose, row.delta, row.balance, row.id].map(cell).join(',') + '\r\n';
      }
    })();
  }
}
