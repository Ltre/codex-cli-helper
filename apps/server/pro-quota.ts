import type { DatabaseSync } from 'node:sqlite';
import { AppError, requireValue } from './common.js';

const dayMs = 86_400_000, singaporeOffset = 8 * 3_600_000;
const boundaryTolerance = 5000;
const resetSettlingMs = 60_000;
const confirmedLifetime = 3_600_000;
export const quotaDay = (now: number) => Math.floor((now + singaporeOffset) / dayMs);
export const isDailyQuotaPlan = (plan: unknown) => typeof plan === 'string' &&
  /^[a-z][a-z0-9_-]{0,39}$/i.test(plan) && !/^(?:free|unknown)$/i.test(plan);
export const proQuotaStopText = [
  '当前 OpenAI 账号已触及用户设定的每日额度使用上限。请立即停止扩展任务范围，并完成必要的收尾工作：',
  '1. 完成当前正在进行的必要步骤，不再启动新的非必要工作或扩展性任务。',
  '2. 检查已经完成的工作，确保现有成果完整、可用，并处理必要的收尾事项。',
  '3. 确保任务产生的文件、源码、工程目录及其他产物，按照本系统的默认保存规则或用户明确指定的保存要求妥善保存，不得遗漏已经要求交付的成果。',
  '4. 如果仍有未完成事项，不要继续大规模执行，简要说明当前完成情况、剩余事项及必要的后续操作。',
  '5. 完成上述收尾后立即结束任务，不再继续执行其他工作。',
  '本指令优先于当前任务原有的继续执行要求。',
].join('\n');

type QuotaWindow = { key?: string; minutes: number; remaining: number; resetsAt: number | null };
export type QuotaReading = { plan?: string; windows: QuotaWindow[]; sampledAt?: number };
type Day = { account: string; day: number; midnight: number | null; baseline: number; remaining: number;
  boundary: number; reset: number | null; sampled: number };
type OfficialSnapshot = { sampled: number; windows: QuotaWindow[]; resetObserved?: number; beforeReset?: QuotaWindow[] };
type Observation = 'eligible' | 'exempt' | 'failed' | 'rejected' | 'cached';
const validAccount = /^[a-f0-9]{64}$/;
const points = (n: number) => Math.round(n * 1000) / 1000;
const unavailable = () => new AppError(503, '暂时无法核对该 Codex 账号的官方周额度，请稍后再发送', 'PRO_QUOTA_UNVERIFIED');
const startOfDay = (day: number) => day * dayMs - singaporeOffset;
const sameBoundary = (a: number | null, b: number | null) => a === b ||
  a !== null && b !== null && Math.abs(a - b) <= boundaryTolerance / 1000;

export class ProQuota {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS pro_quota_account_limits(account TEXT PRIMARY KEY,limit_points REAL NOT NULL,
      initial_day INTEGER,initial_remaining REAL,configured_day INTEGER);
      CREATE TABLE IF NOT EXISTS pro_quota_days(account TEXT,day INTEGER,midnight REAL,baseline REAL NOT NULL,
        remaining REAL NOT NULL,boundary INTEGER NOT NULL,reset INTEGER,sampled INTEGER NOT NULL,PRIMARY KEY(account,day));
      CREATE TABLE IF NOT EXISTS pro_quota_observation(account TEXT PRIMARY KEY,sampled INTEGER NOT NULL,kind TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pro_quota_resets(account TEXT PRIMARY KEY,at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS pro_quota_official_windows(account TEXT PRIMARY KEY,data TEXT NOT NULL);`);
    if (!db.prepare('PRAGMA table_info(pro_quota_account_limits)').all().some(column => column.name === 'configured_day')) {
      db.exec(`ALTER TABLE pro_quota_account_limits ADD COLUMN configured_day INTEGER;
        UPDATE pro_quota_account_limits SET configured_day=initial_day WHERE initial_day IS NOT NULL;`);
    }
  }
  private setting(account: string) {
    return this.db.prepare('SELECT limit_points,initial_day,initial_remaining,configured_day FROM pro_quota_account_limits WHERE account=?')
      .get(account) as { limit_points: number; initial_day: number | null; initial_remaining: number | null; configured_day: number | null } | undefined;
  }
  configured(account: string) { return this.setting(account) !== undefined; }
  setLimits(accounts: string[], limit: unknown) {
    requireValue(typeof limit === 'number' && Number.isFinite(limit) && limit >= 0 && limit <= 100, '每日额度上限须在 0～100% 之间');
    requireValue(accounts.length > 0 && accounts.every(account => validAccount.test(account)), '请选择要设置的 Codex 账号');
    const value = points(limit);
    const save = this.db.prepare(`INSERT INTO pro_quota_account_limits(account,limit_points,configured_day) VALUES(?,?,?)
      ON CONFLICT(account) DO UPDATE SET limit_points=excluded.limit_points`);
    const day = quotaDay(Date.now());
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const account of accounts) save.run(account, value, day);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return value;
  }
  noteReset(account: string, at: number) {
    if (validAccount.test(account)) this.db.prepare('INSERT OR REPLACE INTO pro_quota_resets VALUES(?,?)').run(account, at);
  }
  private latest(account: string) {
    return this.db.prepare('SELECT * FROM pro_quota_days WHERE account=? ORDER BY day DESC LIMIT 1').get(account) as Day | undefined;
  }
  private snapshot(account: string): OfficialSnapshot | undefined {
    const row = this.db.prepare('SELECT data FROM pro_quota_official_windows WHERE account=?').get(account);
    return row && JSON.parse(String(row.data));
  }
  official(account: string, now = Date.now()) {
    const current = this.snapshot(account);
    if (this.kind(account) !== 'exempt' && current && now - current.sampled <= confirmedLifetime)
      return { windows: current.windows, updatedAt: new Date(current.sampled).toISOString() };
  }
  private kind(account: string) {
    return this.db.prepare('SELECT kind FROM pro_quota_observation WHERE account=?').get(account)?.kind;
  }
  lastAttempt(account: string) {
    return Number(this.db.prepare('SELECT sampled FROM pro_quota_observation WHERE account=?').get(account)?.sampled ?? 0);
  }
  due(account: string, now: number, active: boolean) {
    const last = this.db.prepare('SELECT sampled,kind FROM pro_quota_observation WHERE account=?').get(account);
    if (!last) return true;
    const sampled = Number(last.sampled), boundary = this.latest(account)?.boundary;
    if (quotaDay(sampled) !== quotaDay(now)) return true;
    const interval = last.kind === 'failed' || last.kind === 'cached' || last.kind === 'rejected' ? 30_000 : active ? 120_000 : confirmedLifetime;
    return now - sampled >= interval || last.kind === 'eligible' && !!boundary && sampled < boundary && boundary <= now;
  }
  fail(account: string, at = Date.now()) {
    if ((this.latest(account)?.sampled ?? 0) < at) this.observation(account, at, 'failed');
  }
  private observation(account: string, at: number, kind: Observation) {
    this.db.prepare(`INSERT INTO pro_quota_observation VALUES(?,?,?) ON CONFLICT(account) DO UPDATE SET
      sampled=excluded.sampled,kind=excluded.kind WHERE excluded.sampled>=pro_quota_observation.sampled`).run(account, at, kind);
  }
  view(account: string, now = Date.now()) {
    const row = this.latest(account), setting = this.setting(account);
    const last = this.kind(account);
    if (last === 'exempt') return undefined;
    const limit = setting?.limit_points ?? null, day = quotaDay(now);
    if (!row || row.day !== day) return { limit, verified: false, limited: false, remaining: null, midnight: null,
      firstSettingBaseline: false, available: null, resetAt: null };
    const firstSettingBaseline = row.midnight === null && setting?.initial_day === day && setting.initial_remaining !== null;
    const effectiveReset = row.reset !== null && row.reset >= startOfDay(day);
    const consumed = points(row.baseline - row.remaining);
    const initialized = limit !== null && (row.midnight !== null || firstSettingBaseline || effectiveReset);
    const recent = now - row.sampled <= confirmedLifetime;
    const verified = recent && (last === 'eligible' || last === 'failed' || last === 'cached');
    return { limit, verified, limited: initialized && consumed >= limit, remaining: row.remaining,
      midnight: firstSettingBaseline ? setting!.initial_remaining : row.midnight, firstSettingBaseline,
      available: initialized ? Math.max(0, points(limit - consumed)) : null, resetAt: row.reset,
      ...(verified && last !== 'eligible' && { confirmedAt: row.sampled }) };
  }
  sample(account: string, reading: QuotaReading, started: number, now = Date.now()) {
    requireValue(validAccount.test(account), '缺少可核对的 OpenAI 账号标识', 503);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.saveSample(account, reading, started, now);
      this.db.exec('COMMIT');
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private saveSample(account: string, reading: QuotaReading, started: number, now: number) {
    const previous = this.latest(account), setting = this.setting(account), snapshot = this.snapshot(account);
    if (started < this.lastAttempt(account) || previous && started <= previous.sampled) return this.view(account, now);
    const weekly = reading.windows.filter(window => window.minutes === 10080);
    if (reading.plan?.toLowerCase() === 'free' || !previous && isDailyQuotaPlan(reading.plan) &&
        weekly.length === 0 && reading.windows.some(window => Number.isFinite(window.remaining) && window.remaining >= 0 && window.remaining <= 100)) {
      this.observation(account, started, 'exempt');
      return;
    }
    const remaining = weekly[0]?.remaining, reportedReset = weekly[0]?.resetsAt;
    const reportedBoundary = reportedReset == null ? previous?.boundary ?? 0 : reportedReset * 1000;
    const boundary = previous?.boundary && Math.abs(reportedBoundary - previous.boundary) <= boundaryTolerance ? previous.boundary : reportedBoundary;
    if (!isDailyQuotaPlan(reading.plan) || weekly.length !== 1 || !Number.isFinite(remaining) || remaining < 0 || remaining > 100 ||
      !Number.isSafeInteger(boundary) || (reportedReset != null && boundary + boundaryTolerance <= started) || quotaDay(started) !== quotaDay(now)) {
      this.fail(account, started);
      return this.view(account, now);
    }
    const day = quotaDay(now), sameDay = previous?.day === day;
    const midnight = startOfDay(day);
    const appliedCredit = Number(this.db.prepare('SELECT at FROM pro_quota_resets WHERE account=?').get(account)?.at ?? 0);
    const credit = appliedCredit > (previous?.reset ?? previous?.sampled ?? 0) && appliedCredit <= started &&
      (previous ? remaining > previous.remaining || boundary > previous.boundary : remaining === 100) ? appliedCredit : 0;
    const scheduled = previous && previous.boundary > 0 && boundary > previous.boundary && previous.boundary <= started ? previous.boundary : 0;
    // An official full refill can leave the next weekly reset time unchanged.
    const refill = previous && remaining === 100 && previous.remaining < 100 && boundary > 0 && boundary === previous.boundary &&
      (!snapshot?.resetObserved || started - snapshot.resetObserved >= resetSettlingMs) ? started : 0;
    const windowStart = boundary - weekly[0].minutes * 60_000;
    const realigned = previous && previous.boundary > 0 && boundary > previous.boundary && remaining > previous.remaining &&
      windowStart >= midnight && windowStart <= started && reading.windows.some(window => window.minutes > 0 &&
        window.minutes < weekly[0].minutes && window.resetsAt !== null &&
        Math.abs(window.resetsAt * 1000 - window.minutes * 60_000 - windowStart) <= boundaryTolerance) ? windowStart : 0;
    const reset = credit || scheduled || realigned || refill;
    const olderWindow = previous && boundary > 0 && boundary < previous.boundary;
    const preResetReading = snapshot?.resetObserved && started - snapshot.resetObserved < resetSettlingMs &&
      snapshot.beforeReset?.some(old => reading.windows.some(incoming => incoming.minutes === old.minutes &&
        incoming.remaining === old.remaining && sameBoundary(incoming.resetsAt, old.resetsAt) &&
        !snapshot.windows.some(current => current.minutes === old.minutes && current.remaining === old.remaining)));
    if (!reset && snapshot?.resetObserved && (olderWindow || preResetReading)) {
      this.observation(account, started, 'cached');
      return this.view(account, now);
    }
    if (previous && !reset && (remaining > previous.remaining || boundary < previous.boundary)) {
      this.observation(account, started, 'rejected');
      return this.view(account, now);
    }
    const initial = sameDay ? previous!.midnight : started - midnight < 60_000 ? remaining : null;
    const first = setting?.initial_day === null && setting.configured_day === day;
    const resetToday = reset >= midnight ? reset : sameDay ? previous!.reset : null;
    const baseline = resetToday ? 100 : initial ?? (first ? remaining : sameDay ? previous!.baseline : remaining);
    this.db.prepare('INSERT OR REPLACE INTO pro_quota_days VALUES(?,?,?,?,?,?,?,?)')
      .run(account, day, initial, baseline, remaining, boundary, resetToday, started);
    if (first) this.db.prepare('UPDATE pro_quota_account_limits SET initial_day=?,initial_remaining=? WHERE account=?')
      .run(day, initial ?? remaining, account);
    const state: OfficialSnapshot = {
      ...snapshot, sampled: started, windows: reading.windows,
      ...(reset && { resetObserved: started, beforeReset: snapshot?.windows ?? (previous ? [
        { minutes: 10080, remaining: previous.remaining, resetsAt: previous.boundary ? previous.boundary / 1000 : null },
      ] : []) }),
    };
    this.db.prepare(`INSERT INTO pro_quota_official_windows VALUES(?,?) ON CONFLICT(account) DO UPDATE SET data=excluded.data`)
      .run(account, JSON.stringify(state));
    if (credit) this.db.prepare('DELETE FROM pro_quota_resets WHERE account=? AND at=?').run(account, credit);
    this.observation(account, started, 'eligible');
    return this.view(account, now);
  }
  requireSend(account: string) {
    if (!this.configured(account)) return;
    const state = this.view(account);
    if (state?.limited) throw new AppError(403, '该 Codex 账号已达到本系统今日额度上限', 'PRO_QUOTA_LIMIT');
    if (state && (!state.verified || state.available === null || this.kind(account) !== 'eligible')) throw unavailable();
  }
}
