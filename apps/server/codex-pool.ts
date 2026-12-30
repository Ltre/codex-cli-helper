import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AppError, privateDirectory, requireValue } from './common.js';
import { Codex, quotaPlan, quotaView } from './codex.js';
import { identity, type BoundCodexAccount } from './codex-credentials.js';

export type PoolEnvironment = { id: string; uid: number; username: string; customer: string; label: string };
type Snapshot = { generation: string; current: string | null; records: { account: BoundCodexAccount; fingerprint?: string }[] };
type Stored = { id: string; metadata: string; sealed: Uint8Array | null; fingerprint: string | null; checked: number; status: string; due: number };
type Link = { environment: string; id: string; fingerprint: string | null; current: number; generation: string };
type WorkerCall = (environment: PoolEnvironment, route: string, data?: unknown) => Promise<any>;
const accountId = /^[a-f0-9]{64}$/;
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const retry = 15 * 60_000;
const recheck = 6 * 3600_000;

// The scheduler only needs the official account methods. Its private HOME has no customer
// files, configuration or tools, even when the last environment has been unbound.
async function verifyPoolIsolation(home: string) {
  requireValue(process.platform === 'linux' && userInfo().username === 'codex-web-gateway' && process.getuid?.() !== 0 &&
    process.getuid?.() === process.geteuid?.(), '账号池校验仅限受保护的 Gateway 服务', 503);
  const [status, mounts, info] = await Promise.all([readFile('/proc/self/status', 'utf8'), readFile('/proc/self/mountinfo', 'utf8'), lstat(home)]);
  requireValue(/^NoNewPrivs:\s+1$/m.test(status) && /^CapEff:\s+0+$/m.test(status) &&
    mounts.split('\n').some(line => line.split(' ')[4] === '/' && line.split(' ')[5].split(',').includes('ro')) &&
    mounts.split('\n').some(line => line.split(' ')[4] === '/home' && line.split(' ')[5].split(',').includes('ro')) &&
    info.uid === process.getuid?.() && !(info.mode & 0o077) && info.isDirectory(), '账号池校验环境隔离不完整', 503);
}

type Check = (id: string, bytes: Buffer, refresh: boolean) => Promise<{ account: BoundCodexAccount; bytes: Buffer; windows?: ReturnType<typeof quotaView>['windows'] }>;
async function checkAccount(id: string, bytes: Buffer, refresh: boolean) {
  const home = await mkdtemp(path.join('/tmp', 'codex-pool-'));
  const file = path.join(home, 'auth.json');
  let cli: Codex | undefined;
  try {
    await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
    cli = new Codex(home, home, undefined, verifyPoolIsolation, home, true);
    await cli.ready;
    const native = await cli.request('account/read', { refreshToken: false });
    requireValue(native?.account, '账号登录已失效', 401);
    const account = identity(native, bytes);
    requireValue(account.id === id, '凭据身份不匹配', 409);
    if (account.type === 'chatgpt') {
      const result = refresh ? await cli.request('account/read', { refreshToken: true }) : native;
      requireValue(result?.account, '账号登录已失效', 401);
      const updated = await readFile(file);
      const checked = identity(result, updated);
      requireValue(checked.id === id, '认证刷新后的身份不匹配', 409);
      const quota = await cli.request('account/rateLimits/read');
      const workspace = result.workspaceRouting?.chatgptAccountId ?? JSON.parse(updated.toString()).tokens.account_id;
      requireValue(!quota.accountId || quota.accountId === workspace, '账号工作区不匹配', 409);
      const final = await readFile(file);
      requireValue(identity(result, final).id === id, '账号身份不匹配', 409);
      return { account: { ...checked, plan: quotaPlan(quota, checked.plan) }, bytes: final, windows: quotaView(quota).windows };
    }
    const response = await fetch('https://api.openai.com/v1/models?limit=1', {
      headers: { Authorization: 'Bearer ' + JSON.parse(bytes.toString()).OPENAI_API_KEY },
      redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    requireValue(response.ok, 'API Key 无法核验', response.status === 401 ? 401 : 503);
    return { account, bytes };
  } finally {
    await cli?.waitForClose();
    await rm(home, { recursive: true, force: true });
  }
}

async function loadKey(directory: string) {
  const file = path.join(directory, 'key');
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) {
    requireValue(!await lstat(path.join(directory, 'pool.sqlite')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    }), '账号池密钥缺失', 503);
    await writeFile(file, randomBytes(32), { mode: 0o600, flag: 'wx' });
  }
  const stat = await lstat(file);
  requireValue(stat.isFile() && stat.nlink === 1 && stat.size === 32 &&
    (!process.getuid || stat.uid === process.getuid() && !(stat.mode & 0o077)), '账号池密钥权限异常', 503);
  return readFile(file);
}

export class CodexPool {
  private readonly offline = new Set<string>();
  private readonly scans = new Map<string, Promise<Snapshot>>();
  private readonly working = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private closed = false;
  private constructor(private db: DatabaseSync, private key: Buffer, private environments: () => Promise<PoolEnvironment[]>,
    private call: WorkerCall, private check: Check) {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS pool_accounts(id TEXT PRIMARY KEY, metadata TEXT NOT NULL, sealed BLOB,
        fingerprint TEXT, checked INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', due INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS pool_links(environment TEXT, id TEXT, fingerprint TEXT, current INTEGER, generation TEXT,
        PRIMARY KEY(environment,id));`);
  }
  static async create(state: string, environments: () => Promise<PoolEnvironment[]>, call: WorkerCall, check: Check = checkAccount) {
    const directory = path.join(state, 'codex-pool');
    await privateDirectory(directory);
    requireValue(!process.getuid || !((await lstat(directory)).mode & 0o077), '账号池目录权限异常', 503);
    const key = await loadKey(directory);
    return new CodexPool(new DatabaseSync(path.join(directory, 'pool.sqlite')), key, environments, call, check);
  }
  private seal(id: string, bytes: Buffer) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(id));
    return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
  }
  private open(row: Stored) {
    requireValue(row.sealed, '该账号没有可用凭据，请重新登录', 409);
    const value = Buffer.from(row.sealed);
    const cipher = createDecipheriv('aes-256-gcm', this.key, value.subarray(0, 12));
    cipher.setAAD(Buffer.from(row.id));
    cipher.setAuthTag(value.subarray(-16));
    return Buffer.concat([cipher.update(value.subarray(12, -16)), cipher.final()]);
  }
  private account(id: string) {
    return this.db.prepare('SELECT * FROM pool_accounts WHERE id=?').get(id) as Stored | undefined;
  }
  private links(id: string) {
    return this.db.prepare('SELECT * FROM pool_links WHERE id=?').all(id) as Link[];
  }
  private save(account: BoundCodexAccount, bytes: Buffer, status: string, now: number) {
    const id = account.id;
    this.db.prepare(`UPDATE pool_accounts SET metadata=?, sealed=?, fingerprint=?, status=?, checked=?, due=? WHERE id=?`)
      .run(JSON.stringify(account), this.seal(id, bytes), digest(bytes), status, now, now + recheck, id);
  }
  private async read(environment: PoolEnvironment) {
    const result = await this.call(environment, '');
    requireValue(Array.isArray(result?.records) && typeof result.generation === 'string' &&
      result.records.every((row: any) => accountId.test(row?.account?.id) && ['apiKey', 'chatgpt'].includes(row.account.type) &&
        (!row.fingerprint || accountId.test(row.fingerprint))), '账号池响应无效', 502);
    return result as Snapshot;
  }
  private async sync(environment: PoolEnvironment) {
    const result = await this.read(environment);
    const previous = this.db.prepare('SELECT * FROM pool_links WHERE environment=?').all(environment.id) as Link[];
    const observed: Link[] = [];
    for (const { account, fingerprint } of result.records) {
      const { id, type } = account;
      const metadata = { id, type, email: account.email, name: account.name, plan: account.plan };
      const old = previous.find(link => link.id === id);
      this.db.prepare('INSERT OR IGNORE INTO pool_accounts(id,metadata) VALUES(?,?)').run(id, JSON.stringify(metadata));
      const row = this.account(id)!;
      if (fingerprint && row.fingerprint !== fingerprint && (old?.fingerprint !== fingerprint || !row.sealed)) {
        const exported = await this.call(environment, '/export', { id, fingerprint, generation: result.generation });
        const bytes = Buffer.from(exported.data, 'base64');
        requireValue(digest(bytes) === fingerprint && bytes.length < 512_000, '凭据已变化', 409);
        // A later, unchanged snapshot from a second environment cannot roll back a refresh.
        if (this.account(id)?.fingerprint === row.fingerprint) {
          this.db.prepare("UPDATE pool_accounts SET sealed=?,fingerprint=?,metadata=?,status='pending',due=0 WHERE id=?")
            .run(this.seal(id, bytes), fingerprint, JSON.stringify(metadata), id);
        }
      }
      observed.push({ id, environment: environment.id, fingerprint: fingerprint ?? null, generation: result.generation, current: Number(result.current === id) });
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM pool_links WHERE environment=?').run(environment.id);
      const insert = this.db.prepare('INSERT INTO pool_links VALUES(?,?,?,?,?)');
      for (const link of observed) insert.run(link.environment, link.id, link.fingerprint, link.current, link.generation);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    this.offline.delete(environment.id);
    return result;
  }
  async observe(environment: PoolEnvironment) {
    const pending = this.scans.get(environment.id);
    if (pending) return pending;
    const scan = this.sync(environment).catch(error => { this.offline.add(environment.id); throw error; })
      .finally(() => this.scans.delete(environment.id));
    this.scans.set(environment.id, scan);
    return scan;
  }
  private async verify(id: string, refresh: boolean) {
    const row = this.account(id);
    requireValue(row?.sealed, '缺少可用凭据，请重新登录', 409);
    try {
      const result = await this.check(id, this.open(row), refresh);
      requireValue(result.account.id === id && row.fingerprint === this.account(id)?.fingerprint, '账号状态已变化，请重试', 409);
      this.save(result.account, result.bytes, 'valid', Date.now());
      return result.bytes;
    } catch (error) {
      const status = error instanceof AppError && error.statusCode === 401 ? 'expired' : 'unverified';
      this.db.prepare('UPDATE pool_accounts SET status=?, checked=?,due=? WHERE id=? AND fingerprint=?')
        .run(status, Date.now(), Date.now() + retry, id, row.fingerprint);
      throw new AppError(409, status === 'expired' ? '账号登录已失效，请重新登录' : '账号暂时无法核验，请稍后重试');
    }
  }
  private async maintain(environment: Map<string, PoolEnvironment>, id: string) {
    if (this.working.has(id)) return;
    this.working.add(id);
    try {
      const row = this.account(id)!;
      if (!row.sealed) return;
      const links = this.links(id);
      if (row.due <= Date.now()) {
        // A forced refresh of an active account must run under its Worker's idle lock.
        const current = links.filter(link => link.current);
        if (row.checked && current.length === 1 && !links.some(link => this.offline.has(link.environment)) &&
            JSON.parse(row.metadata).type === 'chatgpt') {
          const link = current[0], env = environment.get(link.environment);
          if (env && link.fingerprint === row.fingerprint) {
            try {
              await this.call(env, '/refresh', { id, generation: link.generation, expected: link.fingerprint });
              await this.observe(env);
            } catch {
              // A busy environment can still be checked without changing its active login.
              await this.verify(id, false);
              this.db.prepare('UPDATE pool_accounts SET due=? WHERE id=?').run(Date.now() + retry, id);
              return;
            }
          }
        }
        await this.verify(id, !current.length && !links.some(link => this.offline.has(link.environment)));
      }
      const latest = this.account(id)!;
      if (latest.status !== 'valid') return;
      for (const link of this.links(id)) {
        const env = environment.get(link.environment);
        if (!env || !link.fingerprint || link.fingerprint === latest.fingerprint || this.offline.has(env.id)) continue;
        try {
          await this.call(env, '/install', { id, expected: link.fingerprint, generation: link.generation, data: this.open(latest).toString('base64') });
          await this.observe(env);
        } catch { /* The Worker is busy or the fingerprint changed. Retry from a new snapshot. */ }
      }
    } finally { this.working.delete(id); }
  }
  async collect() {
    const environments = await this.environments();
    const active = new Map(environments.map(env => [env.id, env]));
    for (const env of environments) {
      if (this.closed) return;
      await this.observe(env).catch(() => {});
    }
    for (const link of this.db.prepare('SELECT DISTINCT environment FROM pool_links').all()) {
      if (!active.has(String(link.environment))) this.db.prepare('DELETE FROM pool_links WHERE environment=?').run(link.environment);
    }
    for (const row of this.db.prepare('SELECT id FROM pool_accounts ORDER BY due').all()) {
      if (this.closed) return;
      await this.maintain(active, String(row.id)).catch(() => {});
    }
  }
  start() {
    const run = () => { this.running ??= this.collect().catch(() => {}).finally(() => { this.running = undefined; }); };
    this.timer = setInterval(run, 60_000).unref();
    run();
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await this.running;
    await Promise.allSettled(this.scans.values());
    this.db.close();
    this.key.fill(0);
  }
  async list() {
    const environments = await this.environments();
    const byId = new Map(environments.map(env => [env.id, env]));
    const accounts = (this.db.prepare('SELECT id,metadata,checked,status FROM pool_accounts ORDER BY id').all() as Stored[])
      .map(row => {
        const { id, type, name, email, plan } = JSON.parse(row.metadata);
        const bindings = this.links(id).flatMap(link => {
          const env = byId.get(link.environment);
          return env ? [{ ...env, current: !!link.current, offline: this.offline.has(env.id) }] : [];
        });
        return { id, type, name, email, plan, status: row.status, checked: row.checked, bindings };
      });
    return { accounts, environments: environments.map(env => ({ ...env, offline: this.offline.has(env.id) })) };
  }
  async quotaReading(id: string) {
    const row = this.account(id);
    requireValue(row?.sealed && !this.working.has(id), '账号池正在核验或缺少有效凭据', 409);
    this.working.add(id);
    try {
      const sampledAt = Date.now();
      const { account, windows } = await this.check(id, this.open(row), false);
      requireValue(account.id === id && windows, '无法核对账号的官方额度', 503);
      return { plan: account.plan, windows, sampledAt };
    } finally { this.working.delete(id); }
  }
  async bind(env: PoolEnvironment, id: string) {
    requireValue(accountId.test(id) && !this.working.has(id), '账号正在核验，请稍后重试', 409);
    this.working.add(id);
    try {
      const state = await this.observe(env);
      if (state.records.some(row => row.account.id === id)) return 'existing';
      const bytes = await this.verify(id, false);
      await this.call(env, '/install', { id, generation: state.generation, data: bytes.toString('base64') });
      requireValue((await this.observe(env)).records.some(item => item.account.id === id), '绑定结果待核对，请刷新', 409);
      return 'bound';
    } finally { this.working.delete(id); }
  }
  async unbind(env: PoolEnvironment, id: string, remove: (generation: string, active: boolean) => Promise<unknown>) {
    requireValue(accountId.test(id) && !this.working.has(id), '账号正在核验，请稍后重试', 409);
    this.working.add(id);
    try {
      const state = await this.observe(env);
      requireValue(state.records.some(row => row.account.id === id), '该环境未绑定此账号', 409);
      // observe() persists the account and, when available, seals its credentials before removing the last link.
      requireValue(this.account(id), '账号尚未保存到账号池，暂不能解绑', 409);
      await remove(state.generation, state.current === id);
      requireValue(!(await this.observe(env)).records.some(item => item.account.id === id), '解绑结果待核对，请刷新', 409);
    } finally { this.working.delete(id); }
  }
}
