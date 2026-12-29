import path from 'node:path';
import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { FileGuard } from './guard.js';
import { requireValue, type WorkerConfig } from './common.js';

const hash = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const label = (value: unknown, size = 150) => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, size) : '';
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const fields = ['input', 'cached', 'output', 'reasoning'] as const;
export type UsageTokens = Record<typeof fields[number], number> & { cacheWrite?: number };
export type UsageIdentity = { account: string; workspace: string; plan: string; accountLabel?: string };
export type ReadContext = UsageIdentity & { owner: string; requested: string; modelLabel?: string; effort: string; speed: string; rerouted: boolean };
type Cursor = { thread?: string; parent?: string; rootTurn?: string; turn?: string; model?: string; effort?: string; speed?: string;
  account?: string; workspace?: string; scoped?: boolean; cli?: string; total?: UsageTokens; skipping?: boolean };
export type UsageEvent = { key: string; at: number; thread: string; parent: string; turn: string; rootTurn: string; owner: string;
  account: string; workspace: string; plan: string; model: string; requested: string; effort: string; speed: string;
  source: string; kind: 'usage' | 'status' | 'quota' | 'deleted'; status?: string; modelLabel?: string; accountLabel?: string; tokens?: UsageTokens; quota?: { pool: string; window: number; used: number; resets: number; balance?: string }[]; partial?: boolean };

export function usageIdentity(value: any): UsageIdentity {
  const account = value?.account ?? value;
  const user = label(value?.userId ?? account?.userId ?? account?.chatgptUserId);
  const workspace = label(value?.workspaceRouting?.chatgptAccountId ?? account?.workspaceId ?? account?.accountId ?? account?.chatgptAccountId);
  const email = label(account?.email).toLowerCase();
  return { account: user ? 'user:' + hash(user) : email && !account?.workspaceName && (!workspace || account?.workspaceType === 'personal') ? 'email:' + hash(email) : '',
    workspace: workspace ? 'workspace:' + hash(workspace) : '', plan: label(account?.planType, 40),
    ...(email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? { accountLabel: email } : {}) };
}
export function usageSpeed(value: unknown): string {
  const valueText = label(value, 30).toLowerCase();
  if (['standard', 'default', 'auto'].includes(valueText)) return valueText === 'auto' ? '' : 'standard';
  if (['priority', 'fast'].includes(valueText)) return 'fast';
  return valueText === 'ultrafast' ? valueText : '';
}
function tokenSet(value: any): UsageTokens | undefined {
  if (!value || typeof value !== 'object') return;
  const input = count(value.input_tokens ?? value.inputTokens), cached = count(value.cached_input_tokens ?? value.cachedInputTokens);
  const output = count(value.output_tokens ?? value.outputTokens), reasoning = count(value.reasoning_output_tokens ?? value.reasoningOutputTokens);
  const cacheWrite = count(value.cache_write_input_tokens ?? value.cacheWriteInputTokens);
  if (input === undefined || output === undefined || cached === undefined || reasoning === undefined ||
      cached > input || reasoning > output || cacheWrite !== undefined && cacheWrite > input - cached ||
      count(value.total_tokens ?? value.totalTokens) !== input + output) return;
  return { input, cached, output, reasoning, ...(cacheWrite !== undefined && { cacheWrite }) };
}
function sameCounts(left: UsageTokens, right: UsageTokens) {
  return fields.every(key => left[key] === right[key]) &&
    (left.cacheWrite === undefined || right.cacheWrite === undefined || left.cacheWrite === right.cacheWrite);
}
function delta(next: UsageTokens, previous: UsageTokens): UsageTokens | undefined {
  const value = { input: next.input - previous.input, cached: next.cached - previous.cached,
    output: next.output - previous.output, reasoning: next.reasoning - previous.reasoning,
    ...(next.cacheWrite !== undefined && previous.cacheWrite !== undefined && { cacheWrite: next.cacheWrite - previous.cacheWrite }) };
  return fields.every(key => value[key] >= 0) && value.cached <= value.input && value.reasoning <= value.output &&
    (value.cacheWrite === undefined || value.cacheWrite >= 0 && value.cacheWrite <= value.input - value.cached) ? value : undefined;
}
function quotaWindows(raw: any) {
  const pools = raw?.rateLimitsByLimitId ? Object.values(raw.rateLimitsByLimitId) : [raw?.rateLimits ?? raw];
  return pools.flatMap((pool: any) => {
    const name = label(pool?.limitId ?? pool?.limit_id) || 'codex';
    return [pool?.primary, pool?.secondary, pool?.individualLimit ?? pool?.individual_limit].flatMap(window => {
      const used = window?.usedPercent ?? window?.used_percent, minutes = count(window?.windowDurationMins ?? window?.window_minutes);
      const resets = count(window?.resetsAt ?? window?.resets_at);
      return typeof used === 'number' && Number.isFinite(used) && used >= 0 && minutes && resets ?
        [{ pool: name, window: minutes, used, resets: resets < 100000000000 ? resets * 1000 : resets,
          ...(typeof pool?.credits?.balance === 'string' && { balance: label(pool.credits.balance, 60) }) }] : [];
    });
  });
}
export function readUsageRow(row: any, cursor: Cursor, meta: (turn: string) => ReadContext | undefined): UsageEvent | undefined {
  const p = row?.payload;
  if (!p || typeof p !== 'object') return;
  const at = Date.parse(row.timestamp);
  if (row.type === 'session_meta') {
    const thread = label(p.id), rawParent = p.source?.subagent?.thread_spawn ?? p.source?.subAgent?.threadSpawn;
    if (!/^[\w-]{1,128}$/.test(thread)) return;
    cursor.thread = thread;
    cursor.parent = label(rawParent?.parent_thread_id ?? rawParent?.parentThreadId);
    cursor.cli = label(p.cli_version, 30);
    cursor.scoped = p.account_scoped === true && !p.forked_from_id && !p.forkedFromId;
    cursor.account = cursor.scoped && label(p.creator_user_id) ? 'user:' + hash(label(p.creator_user_id)) : '';
    cursor.workspace = cursor.scoped && label(p.creator_account_id) ? 'workspace:' + hash(label(p.creator_account_id)) : '';
    return;
  }
  if (!Number.isSafeInteger(at) || !cursor.thread) return;
  if (row.type === 'turn_context' || p.type === 'task_started' || p.type === 'turn_started') {
    const turn = label(p.turn_id ?? p.turnId);
    if (turn && cursor.turn !== turn) {
      cursor.turn = turn; cursor.rootTurn = ''; cursor.model = ''; cursor.speed = ''; cursor.effort = '';
    }
    cursor.rootTurn = label(p.root_turn_id ?? p.rootTurnId) || cursor.rootTurn;
    if (row.type === 'turn_context') {
      cursor.model = label(p.model);
      cursor.effort = label(p.effort ?? p.reasoning_effort);
      cursor.speed = usageSpeed(p.service_tier ?? p.speed);
      return;
    }
  }
  if (!cursor.turn) return;
  const context = meta(cursor.rootTurn || cursor.turn) ?? meta(cursor.turn);
  const rollupQuota = p.rate_limits;
  const base = {
    key: '', at, thread: cursor.thread, parent: cursor.parent ?? '', turn: cursor.turn, rootTurn: cursor.rootTurn || cursor.turn,
    owner: context?.owner ?? '', account: context?.account || cursor.account || '', workspace: context?.workspace || cursor.workspace || '',
    accountLabel: context?.accountLabel,
    plan: context?.plan || label(rollupQuota?.plan_type), model: context?.rerouted ? '' : cursor.model ?? '',
    modelLabel: !context?.rerouted && context?.requested === cursor.model ? context?.modelLabel : undefined,
    requested: context?.requested ?? '', effort: cursor.effort || context?.effort || '', speed: cursor.speed || context?.speed || '',
    source: 'rollout' + (cursor.cli ? ':' + cursor.cli : ''),
  };
  if (p.type === 'task_complete' || p.type === 'turn_aborted' || p.type === 'task_started' || p.type === 'turn_started' || p.type === 'error') {
    const status = p.type === 'task_complete' ? 'completed' : p.type === 'turn_aborted' ? 'interrupted' : p.type === 'error' ? 'failed' : 'started';
    return { ...base, key: hash(base.thread, base.turn, status, String(at)), kind: 'status', status };
  }
  if (row.type !== 'event_msg' || p.type !== 'token_count') return;
  const quota = quotaWindows(rollupQuota), last = tokenSet(p.info?.last_token_usage), next = tokenSet(p.info?.total_token_usage);
  if (!next || !last || cursor.total && sameCounts(next, cursor.total)) {
    return quota.length ? { ...base, key: hash(base.thread, base.turn, String(at), 'quota', JSON.stringify(quota)), kind: 'quota', quota } : undefined;
  }
  const increment = cursor.total ? delta(next, cursor.total) ?? (sameCounts(next, last) ? last : undefined) : last;
  const partial = !increment || !sameCounts(increment, last) || !cursor.total && !sameCounts(last, next);
  cursor.total = next;
  if (!increment || !increment.input && !increment.output) return;
  return { ...base, key: hash(base.thread, base.turn, String(at), JSON.stringify(next)), kind: 'usage', tokens: increment, partial,
    ...(partial && { model: '', modelLabel: undefined, speed: '' }), ...(quota.length && { quota }) };
}

export class WorkerCodexUsage {
  private roots: string[];
  private collecting?: Promise<void>;
  private stopped = false;
  private lastList = 0;
  private paths: [number, string, number][] = [];
  constructor(private config: WorkerConfig, private db: DatabaseSync, private historicalOwner: (turn: string) => string | undefined) {
    this.roots = [...new Set([config.sessionsDir, path.join(config.homeDir, '.codex', 'archived_sessions')])];
    db.exec(`CREATE TABLE IF NOT EXISTS codex_usage_source(key TEXT UNIQUE NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS codex_usage_readers(path TEXT PRIMARY KEY, generation TEXT NOT NULL, offset INTEGER NOT NULL, context TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS codex_usage_turns(turn TEXT PRIMARY KEY, context TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS codex_usage_live(turn TEXT PRIMARY KEY, updated INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS codex_usage_rollout_turns(turn TEXT PRIMARY KEY);`);
    if (!this.db.prepare('PRAGMA table_info(codex_usage_live)').all().some(column => column.name === 'finished')) {
      this.db.exec('ALTER TABLE codex_usage_live ADD COLUMN finished INTEGER NOT NULL DEFAULT 0');
    }
    // Earlier Worker instances no longer receive notifications for these turns.
    this.db.exec('UPDATE codex_usage_live SET finished=1 WHERE finished=0');
  }
  remember(turn: string, context: ReadContext) {
    if (turn) {
      this.db.prepare('INSERT OR REPLACE INTO codex_usage_turns VALUES(?,?)').run(turn, JSON.stringify(context));
      this.lastList = 0;
    }
  }
  observe(thread: string, turn: string, context: ReadContext, usage: any) {
    const last = tokenSet(usage?.last), running = tokenSet(usage?.total);
    if (!thread || !turn || !last || !running) return;
    const existing = this.db.prepare('SELECT body FROM codex_usage_live WHERE turn=?').get(turn);
    const previous = existing ? JSON.parse(String(existing.body)) as { running: UsageTokens; event: UsageEvent } : undefined;
    if (previous && sameCounts(previous.running, running)) return;
    const current = previous ? delta(running, previous.running) ?? (sameCounts(last, running) ? last : undefined) : last;
    if (!current) return;
    const stored = previous?.event.tokens;
    const tokens = !stored ? current : { input: stored.input + current.input, cached: stored.cached + current.cached,
      output: stored.output + current.output, reasoning: stored.reasoning + current.reasoning,
      ...(stored.cacheWrite !== undefined && current.cacheWrite !== undefined && { cacheWrite: stored.cacheWrite + current.cacheWrite }) };
    const at = Date.now(), event: UsageEvent = { ...context, key: hash(thread, turn, 'app-server-fallback'),
      at, thread, turn, rootTurn: turn, parent: '', model: '', speed: '', source: 'app-server:turn-fallback',
      kind: 'usage', partial: true, tokens };
    this.db.prepare(`INSERT INTO codex_usage_live(turn,updated,body) VALUES(?,?,?)
      ON CONFLICT(turn) DO UPDATE SET updated=excluded.updated,body=excluded.body`).run(turn, at, JSON.stringify({ running, event }));
  }
  finish(turn: string) {
    this.db.prepare('UPDATE codex_usage_live SET finished=1 WHERE turn=?').run(turn);
    this.publishFallbacks(turn);
  }
  snapshot(owner: string, identity: UsageIdentity, result: unknown) {
    if (!identity.account && !identity.workspace) return;
    const quota = quotaWindows(result);
    if (!quota.length) return;
    const at = Date.now(), key = hash(identity.account, identity.workspace, 'official', JSON.stringify(quota), String(Math.floor(at / 60000)));
    const value: UsageEvent = { ...identity, owner, at, key, quota, kind: 'quota', source: 'app-server',
      thread: '', parent: '', turn: '', rootTurn: '', model: '', requested: '', effort: '', speed: '' };
    this.db.prepare('INSERT OR IGNORE INTO codex_usage_source VALUES(?,?)').run(key, JSON.stringify(value));
  }
  async pull(after: number) {
    requireValue(Number.isSafeInteger(after) && after >= 0, '用量游标无效');
    if (!this.stopped && !this.collecting) {
      this.collecting = this.collect().catch(() => {}).finally(() => { this.collecting = undefined; });
    }
    // Return already committed rows after a bounded wait for the in-flight scan.
    if (this.collecting) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([this.collecting, new Promise<void>(resolve => { timeout = setTimeout(resolve, 1200); })]); }
      finally { clearTimeout(timeout); }
    }
    return this.db.prepare('SELECT rowid AS cursor,body FROM codex_usage_source WHERE rowid>? ORDER BY rowid LIMIT 300').all(after)
      .map(row => ({ cursor: Number(row.cursor), event: JSON.parse(String(row.body)) as UsageEvent }));
  }
  async close() { this.stopped = true; await this.collecting; }
  markDeleted(thread: string, owner: string) {
    const key = hash('deleted-thread', thread.toLowerCase());
    const event: UsageEvent = { key, kind: 'deleted', thread, owner, at: Date.now(), parent: '', turn: '', rootTurn: '',
      account: '', workspace: '', plan: '', model: '', requested: '', effort: '', speed: '', source: 'web' };
    this.db.prepare('INSERT OR IGNORE INTO codex_usage_source VALUES(?,?)').run(key, JSON.stringify(event));
  }
  async retainBeforeDelete(files: string[]) {
    if (!files.length) return;
    const capture = (this.collecting ?? Promise.resolve()).catch(() => {}).then(async () => {
      const guard = await new FileGuard(this.roots[0]).init();
      try {
        for (const file of files) {
          while (await this.file(guard, '0:' + file, file)) { /* Drain the selected file before its native deletion. */ }
        }
      } finally { await guard.close(); }
    });
    const pending = capture.finally(() => { if (this.collecting === pending) this.collecting = undefined; });
    this.collecting = pending;
    await pending;
  }
  private async collect() {
    this.publishFallbacks();
    const budget = Date.now() + 6000;
    for (const [index, root] of this.roots.entries()) {
      const guard = await new FileGuard(root).init().catch(() => undefined);
      if (!guard) continue;
      try {
        if (Date.now() - this.lastList > 30_000) {
          this.paths = this.paths.filter(row => row[0] !== index);
          const walk = async (dir: string, depth: number) => {
            if (depth > 8 || this.stopped) return;
            await guard.directory(dir, async absolute => {
              for (const entry of await readdir(absolute, { withFileTypes: true })) {
                const relative = dir ? dir + '/' + entry.name : entry.name;
                if (entry.isDirectory()) await walk(relative, depth + 1);
                if (entry.isFile() && entry.name.endsWith('.jsonl')) {
                  const info = await lstat(path.join(absolute, entry.name)).catch(() => undefined);
                  if (info?.isFile()) this.paths.push([index, relative, info.mtimeMs]);
                }
              }
            }).catch(() => {});
          };
          await walk('', 0);
        }
        const bases = this.paths.filter(row => row[0] === index).sort((a, b) => b[2] - a[2]);
        for (const [, file] of bases) {
          if (this.stopped || Date.now() > budget) break;
          await this.file(guard, index + ':' + file, file).catch(() => {});
        }
      } finally { await guard.close(); }
    }
    if (Date.now() - this.lastList > 30_000) this.lastList = Date.now();
  }
  private publishFallbacks(turn?: string) {
    const candidates = this.db.prepare(`SELECT turn,body FROM codex_usage_live l WHERE finished=1 AND (? IS NULL OR turn=?)
      AND NOT EXISTS(SELECT 1 FROM codex_usage_rollout_turns r WHERE r.turn=l.turn)
      ORDER BY updated LIMIT 100`).all(turn ?? null, turn ?? null);
    for (const row of candidates) {
      const event = JSON.parse(String(row.body)).event as UsageEvent;
      this.db.exec('BEGIN');
      try {
        this.db.prepare('INSERT OR IGNORE INTO codex_usage_source VALUES(?,?)').run(event.key, JSON.stringify(event));
        this.db.prepare('DELETE FROM codex_usage_live WHERE turn=?').run(event.turn);
        this.db.exec('COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
  }
  private async file(guard: FileGuard, key: string, file: string) {
    const handle = await guard.read(file);
    try {
      const info = await handle.stat(), identity = info.dev + ':' + info.ino + ':' + info.birthtimeMs;
      const saved = this.db.prepare('SELECT generation,offset,context FROM codex_usage_readers WHERE path=?').get(key);
      const previous = saved?.generation === identity && Number(saved.offset) <= info.size ? saved : undefined;
      const offset = Number(previous?.offset ?? 0);
      if (offset === info.size) return;
      const cursor: Cursor = previous ? JSON.parse(String(previous.context)) : {};
      const buf = Buffer.alloc(Math.min(2 * 1024 ** 2, info.size - offset));
      const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
      const bytes = buf.subarray(0, bytesRead);
      let end = 0, recorded: UsageEvent[] = [];
      const context = (turn: string) => {
        const saved = this.db.prepare('SELECT context FROM codex_usage_turns WHERE turn=?').get(turn);
        if (saved) return JSON.parse(String(saved.context)) as ReadContext;
        const owner = this.historicalOwner(turn);
        if (owner) return { owner, account: '', workspace: '', plan: '', requested: '', effort: '', speed: '', rerouted: false };
      };
      for (let from = 0; from < bytes.length;) {
        const next = bytes.indexOf(10, from);
        if (next < 0) break;
        if (!cursor.skipping) {
          const line = bytes.toString('utf8', from, next);
          if (/(?:session_meta|turn_context|token_count|task_started|turn_started|task_complete|turn_aborted|"error")/.test(line)) {
            try {
              const event = readUsageRow(JSON.parse(line), cursor, context);
              if (event) recorded.push(event);
            } catch { /* Oversized or malformed native records are not reconstructed. */ }
          }
        }
        cursor.skipping = false;
        from = end = next + 1;
      }
      if (!end && bytes.length === 2 * 1024 ** 2) { end = bytes.length; cursor.skipping = true; }
      if (!end) return;
      this.db.exec('BEGIN');
      try {
        const add = this.db.prepare('INSERT OR IGNORE INTO codex_usage_source VALUES(?,?)');
        const covered = this.db.prepare('INSERT OR IGNORE INTO codex_usage_rollout_turns VALUES(?)');
        const removeLive = this.db.prepare('DELETE FROM codex_usage_live WHERE turn=?');
        for (const event of recorded) {
          add.run(event.key, JSON.stringify(event));
          if (event.kind === 'usage') { covered.run(event.turn); removeLive.run(event.turn); }
        }
        this.db.prepare('INSERT OR REPLACE INTO codex_usage_readers VALUES(?,?,?,?)').run(key, identity, offset + end, JSON.stringify(cursor));
        this.db.exec('COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
      return true;
    } finally { await handle.close(); }
  }
}
