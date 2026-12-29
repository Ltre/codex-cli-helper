import type { DatabaseSync } from 'node:sqlite';
import { AppError, requireValue } from './common.js';

const dayMs = 86_400_000, singaporeOffset = 8 * 3_600_000;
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

type Reading = { plan?: string; windows: { minutes: number; remaining: number; resetsAt: number | null }[] };
type Day = { account: string; day: number; midnight: number | null; baseline: number; remaining: number;
  boundary: number; reset: number | null; sampled: number };
const validAccount = /^[a-f0-9]{64}$/;
const points = (n: number) => Math.round(n * 1000) / 1000;
const unavailable = () => new AppError(503, '暂时无法核对该 Codex 账号的官方周额度，请稍后再发送', 'PRO_QUOTA_UNVERIFIED');

export class ProQuota {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS pro_quota_config(id INTEGER PRIMARY KEY CHECK(id=1),limit_points REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS pro_quota_days(account TEXT,day INTEGER,midnight REAL,baseline REAL NOT NULL,
        remaining REAL NOT NULL,boundary INTEGER NOT NULL,reset INTEGER,sampled INTEGER NOT NULL,PRIMARY KEY(account,day));
      CREATE TABLE IF NOT EXISTS pro_quota_observation(account TEXT PRIMARY KEY,sampled INTEGER NOT NULL,kind TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pro_quota_resets(account TEXT PRIMARY KEY,at INTEGER NOT NULL);`);
  }
  limit() { return Number(this.db.prepare('SELECT limit_points FROM pro_quota_config WHERE id=1').get()?.limit_points ?? 16); }
  setLimit(limit: unknown) {
    requireValue(typeof limit === 'number' && Number.isFinite(limit) && limit >= 0 && limit <= 100, '每日额度上限须在 0～100% 之间');
    const value = points(limit);
    this.db.prepare('INSERT OR REPLACE INTO pro_quota_config VALUES(1,?)').run(value);
    return value;
  }
  noteReset(account: string, at: number) {
    if (validAccount.test(account)) this.db.prepare('INSERT OR REPLACE INTO pro_quota_resets VALUES(?,?)').run(account, at);
  }
  private latest(account: string) {
    return this.db.prepare('SELECT * FROM pro_quota_days WHERE account=? ORDER BY day DESC LIMIT 1').get(account) as Day | undefined;
  }
  lastAttempt(account: string) {
    return Number(this.db.prepare('SELECT sampled FROM pro_quota_observation WHERE account=?').get(account)?.sampled ?? 0);
  }
  due(account: string, now: number, active: boolean) {
    const last = this.db.prepare('SELECT sampled,kind FROM pro_quota_observation WHERE account=?').get(account);
    if (!last) return true;
    const sampled = Number(last.sampled), boundary = this.latest(account)?.boundary;
    if (quotaDay(sampled) !== quotaDay(now)) return true;
    const interval = last.kind === 'failed' ? 60_000 : active ? 120_000 : 3_600_000;
    return now - sampled >= interval || last.kind === 'eligible' && !!boundary && sampled < boundary && boundary <= now;
  }
  fail(account: string, at = Date.now()) { this.observation(account, at, 'failed'); }
  private observation(account: string, at: number, kind: 'eligible' | 'exempt' | 'failed') {
    this.db.prepare(`INSERT INTO pro_quota_observation VALUES(?,?,?) ON CONFLICT(account) DO UPDATE SET
      sampled=excluded.sampled,kind=excluded.kind WHERE excluded.sampled>=pro_quota_observation.sampled`).run(account, at, kind);
  }
  view(account: string, now = Date.now()) {
    const row = this.latest(account), last = this.db.prepare('SELECT kind FROM pro_quota_observation WHERE account=?').get(account)?.kind;
    if (last === 'exempt') return undefined;
    if (!row || row.day !== quotaDay(now)) return { verified: false, limited: false, remaining: null, midnight: null, available: null, resetAt: null };
    const limit = this.limit(), consumed = points(row.baseline - row.remaining);
    return { verified: last === 'eligible', limited: consumed >= limit, remaining: row.remaining,
      midnight: row.midnight, available: Math.max(0, points(limit - consumed)), resetAt: row.reset };
  }
  sample(account: string, reading: Reading, started: number, now = Date.now()) {
    requireValue(validAccount.test(account), '缺少可核对的 OpenAI 账号标识', 503);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.saveSample(account, reading, started, now);
      this.db.exec('COMMIT');
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private saveSample(account: string, reading: Reading, started: number, now: number) {
    const previous = this.latest(account);
    if (started < this.lastAttempt(account) || previous && started < previous.sampled) return this.view(account, now);
    const weekly = reading.windows.filter(window => window.minutes === 10080);
    if (reading.plan?.toLowerCase() === 'free' || !previous && isDailyQuotaPlan(reading.plan) &&
        weekly.length === 0 && reading.windows.some(window => Number.isFinite(window.remaining) && window.remaining >= 0 && window.remaining <= 100)) {
      this.observation(account, started, 'exempt');
      return;
    }
    const remaining = weekly[0]?.remaining, boundary = (weekly[0]?.resetsAt ?? 0) * 1000;
    if (!isDailyQuotaPlan(reading.plan) || weekly.length !== 1 || !Number.isFinite(remaining) || remaining < 0 || remaining > 100 ||
      !Number.isSafeInteger(boundary) || boundary <= now || quotaDay(started) !== quotaDay(now)) {
      this.fail(account, started);
      return this.view(account, now);
    }
    const day = quotaDay(now), sameDay = previous?.day === day;
    const midnight = day * dayMs - singaporeOffset;
    const appliedCredit = Number(this.db.prepare('SELECT at FROM pro_quota_resets WHERE account=?').get(account)?.at ?? 0);
    const credit = appliedCredit > (previous?.reset ?? previous?.sampled ?? 0) && appliedCredit <= started &&
      (previous ? remaining > previous.remaining || boundary > previous.boundary : remaining === 100) ? appliedCredit : 0;
    const scheduled = previous && boundary > previous.boundary && previous.boundary <= started ? previous.boundary : 0;
    const reset = credit || scheduled;
    if (previous && !reset && (remaining > previous.remaining || boundary < previous.boundary)) {
      this.fail(account, started);
      return this.view(account, now);
    }
    const initial = sameDay ? previous!.midnight : started - midnight < 60_000 ? remaining : null;
    const baseline = reset >= midnight ? 100 : sameDay ? previous!.baseline :
      !previous || initial !== null || reset ? remaining : Math.max(previous.remaining, remaining);
    this.db.prepare('INSERT OR REPLACE INTO pro_quota_days VALUES(?,?,?,?,?,?,?,?)')
      .run(account, day, initial, baseline, remaining, boundary, reset >= midnight ? reset : sameDay ? previous!.reset : null, started);
    if (credit) this.db.prepare('DELETE FROM pro_quota_resets WHERE account=? AND at=?').run(account, credit);
    this.observation(account, started, 'eligible');
    return this.view(account, now);
  }
  requireSend(account: string) {
    const state = this.view(account);
    if (state?.limited) throw new AppError(403, '该 Codex 账号已达到本系统今日额度上限', 'PRO_QUOTA_LIMIT');
    if (state && !state.verified) throw unavailable();
  }
}
