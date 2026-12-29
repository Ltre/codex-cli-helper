import { DatabaseSync } from 'node:sqlite';
import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { AppError, requireValue, secret } from './common.js';
import { matchTotp, newTotpSecret } from './totp.js';
import { defaultStorageQuota } from './storage-quota.js';
import { MilkBilling } from './milk-billing.js';
import { openModelPolicy, readModelPolicy } from './model-policy.js';
import { mebibyte } from '../../packages/storage-units.js';
import { RuntimeSlots } from './runtime-slots.js';
const derive = promisify(scrypt);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const ADMIN_SESSION_SECONDS = 15 * 24 * 60 * 60;
const CLIENT_SESSION_SECONDS = 30 * 24 * 60 * 60;
const ENROLLMENT_SECONDS = 10 * 60;
export interface Account { id: number; username: string; admin: number; enabled: number; worker_uid: number | null; hash: string; totp_secret: string | null; totp_last_step: number; totp_bound_at: number | null; disabled_reason: string; expires_at: number | null; note: string; milk: number; storage_quota: number }
type TotpReminderChoice = { snooze: true } | { later: number };
export const clientDeviceCookie = (username: string) => 'codex_totp_' + digest(username).slice(0, 16);
export function unavailableReason(a: Account) {
  if (a.expires_at !== null && a.expires_at <= Date.now()) return '该账号已到期';
  return a.enabled ? '' : a.disabled_reason || '该账号不可用';
}
export interface Environment { id: string; uid: number; label: string | null }
export class Accounts {
  db: DatabaseSync;
  readonly milkBilling: MilkBilling;
  readonly runtimeSlots: RuntimeSlots;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.db.exec('CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY,username TEXT UNIQUE NOT NULL,hash TEXT NOT NULL,admin INTEGER NOT NULL DEFAULT 0,enabled INTEGER NOT NULL DEFAULT 1,worker_uid INTEGER UNIQUE); CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,csrf TEXT NOT NULL,expires INTEGER NOT NULL);');
    // Existing databases gain columns without losing accounts; old admin sessions remain MFA-incomplete.
    for (const [table, columns] of Object.entries({ accounts: { totp_secret: 'TEXT', totp_last_step: 'INTEGER NOT NULL DEFAULT -1', totp_bound_at: 'INTEGER', totp_pending: 'TEXT', totp_pending_session: 'TEXT', totp_pending_expires: 'INTEGER', disabled_reason: "TEXT NOT NULL DEFAULT ''", expires_at: 'INTEGER', note: "TEXT NOT NULL DEFAULT ''", milk: 'INTEGER NOT NULL DEFAULT 0', storage_quota: 'INTEGER NOT NULL DEFAULT ' + defaultStorageQuota }, sessions: { audience: "TEXT NOT NULL DEFAULT 'client'", mfa: 'INTEGER NOT NULL DEFAULT 0' } })) {
      const existing = new Set((this.db.prepare('PRAGMA table_info(' + table + ')').all() as any[]).map(c => c.name));
      for (const [column, definition] of Object.entries(columns)) if (!existing.has(column)) this.db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + definition);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS login_devices(
        session TEXT PRIMARY KEY REFERENCES sessions(token) ON DELETE CASCADE,
        id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, agent TEXT NOT NULL, ip TEXT NOT NULL,
        first_seen INTEGER, last_seen INTEGER NOT NULL, remembered TEXT
      );
      CREATE TABLE IF NOT EXISTS environment_labels(uid INTEGER PRIMARY KEY, label TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS client_login_challenges(token TEXT PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, password_hash TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS client_totp_devices(token TEXT PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS client_totp_devices_account ON client_totp_devices(account_id);
      CREATE TABLE IF NOT EXISTS additional_totp_keys(account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        secret TEXT NOT NULL,last_step INTEGER NOT NULL,bound_at INTEGER NOT NULL,PRIMARY KEY(account_id,secret));
      CREATE TABLE IF NOT EXISTS client_totp_reminders(account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, next_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS environment_limits(uid INTEGER PRIMARY KEY, task_slots INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS account_model_policy(account INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, policy TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS environment_bindings(
        id TEXT PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        uid INTEGER NOT NULL UNIQUE, usage_bound_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS environment_bindings_account ON environment_bindings(account_id);
      INSERT OR IGNORE INTO environment_bindings(id,account_id,uid)
        SELECT lower(hex(randomblob(16))),id,worker_uid FROM accounts WHERE admin=0 AND worker_uid IS NOT NULL;
      CREATE TABLE IF NOT EXISTS prompt_snippets(
        id TEXT PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS prompt_snippets_account ON prompt_snippets(account_id);
      CREATE TABLE IF NOT EXISTS milk_entries(
        id INTEGER PRIMARY KEY, username TEXT NOT NULL, delta INTEGER NOT NULL, note TEXT NOT NULL, occurred INTEGER NOT NULL
      );
    `);
    if (!this.db.prepare('PRAGMA table_info(environment_bindings)').all().some(column => column.name === 'usage_bound_at'))
      this.db.exec('ALTER TABLE environment_bindings ADD COLUMN usage_bound_at INTEGER');
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_usage_owners(
      environment TEXT PRIMARY KEY,uid INTEGER NOT NULL,customer INTEGER NOT NULL,username TEXT NOT NULL,
      bound_at INTEGER,unbound_at INTEGER);
      INSERT OR IGNORE INTO codex_usage_owners
        SELECT b.id,b.uid,b.account_id,a.username,b.usage_bound_at,NULL FROM environment_bindings b JOIN accounts a ON a.id=b.account_id;
      CREATE TRIGGER IF NOT EXISTS codex_usage_owner_insert AFTER INSERT ON environment_bindings BEGIN
        INSERT OR IGNORE INTO codex_usage_owners
          SELECT NEW.id,NEW.uid,NEW.account_id,username,NEW.usage_bound_at,NULL FROM accounts WHERE id=NEW.account_id;
      END;
      CREATE TRIGGER IF NOT EXISTS codex_usage_owner_delete BEFORE DELETE ON environment_bindings BEGIN
        UPDATE codex_usage_owners SET unbound_at=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE environment=OLD.id;
      END;`);
    this.milkBilling = new MilkBilling(this.db);
    this.runtimeSlots = new RuntimeSlots(this.db, this.milkBilling);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS account_id_sequence(singleton INTEGER PRIMARY KEY CHECK(singleton=1), latest INTEGER NOT NULL);
      INSERT OR IGNORE INTO account_id_sequence VALUES(1, max(
        COALESCE((SELECT max(id) FROM accounts),0), COALESCE((SELECT max(account_id) FROM milk_billing_ledger),0),
        COALESCE((SELECT max(account_id) FROM milk_entries),0)));
    `);
  }
  count() { return Number((this.db.prepare('SELECT count(*) AS n FROM accounts').get() as any).n); }
  list() {
    const rows = this.db.prepare('SELECT id,username,admin,enabled,worker_uid,disabled_reason,expires_at,note,milk,storage_quota FROM accounts WHERE admin=0 ORDER BY id').all();
    return rows as unknown as Omit<Account, 'hash' | 'totp_secret' | 'totp_last_step'>[];
  }
  get(id: number) { return this.db.prepare('SELECT * FROM accounts WHERE id=?').get(id) as unknown as Account | undefined; }
  async create(username: string, password: string) {
    requireValue(/^[a-zA-Z0-9_.-]{3,48}$/.test(username), '账号名为3～48个字母、数字或_.-');
    const hash = await this.hash(password);
    try { return this.insertAccount(username, hash, false); }
    catch (error: any) { if (error.code?.includes('CONSTRAINT') || error.message?.includes('UNIQUE')) throw new AppError(409, '账号名已存在，请更换账号名'); throw error; }
  }
  private insertAccount(username: string, hash: string, admin: boolean) {
    // Old INTEGER PRIMARY KEY databases can reuse a deleted customer's ID, including ownership in retained records.
    const id = Number(this.db.prepare('UPDATE account_id_sequence SET latest=max(latest, COALESCE((SELECT max(id) FROM accounts),0))+1 WHERE singleton=1 RETURNING latest').get()!.latest);
    this.db.prepare('INSERT INTO accounts(id,username,hash,admin,storage_quota) VALUES(?,?,?,?,?)').run(id, username, hash, Number(admin), defaultStorageQuota);
    return id;
  }
  private admin() {
    const rows = this.db.prepare('SELECT * FROM accounts WHERE admin=1 LIMIT 2').all() as unknown as Account[];
    requireValue(rows.length <= 1, '检测到多个旧管理员，请先核对迁移，未选择或重置任何密钥', 409);
    return rows[0];
  }
  adminConfigured() { return !!this.admin()?.totp_secret; }
  startAdminEnrollment() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let a = this.admin();
      requireValue(!a?.totp_secret, 'TOTP已绑定，请使用动态码登录', 409);
      if (!a) {
        // 仅保留会话关联所需的内部身份，不创建可用的账号密码登录凭证。
        const id = this.insertAccount('__admin_' + secret().slice(0, 16), '', true);
        a = this.get(id)!;
      }
      requireValue(a.enabled, '后台身份已停用，未修改原状态', 403);
      this.revoke(a.id);
      const setup = this.issue(a, 'admin', false);
      const enrollment = this.beginTotp(a.id, setup.token);
      this.db.exec('COMMIT'); return { ...setup, ...enrollment };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  async hash(password: string) {
    requireValue(typeof password === 'string' && password.length >= 12 && password.length <= 256, '密码须为12～256个字符');
    return this.deriveHash(password);
  }
  private async deriveHash(password: string) {
    const salt = randomBytes(16).toString('hex'), result = await derive(password, salt, 64) as Buffer;
    return salt + ':' + result.toString('hex');
  }
  private async matches(password: string, stored: string) {
    const [salt, expected] = stored.split(':');
    return timingSafeEqual(await derive(password, salt, 64) as Buffer, Buffer.from(expected, 'hex'));
  }
  async login(username: string, password: string): Promise<ReturnType<Accounts['issue']>>;
  async login(username: string, password: string, allowChallenge: true, device?: string): Promise<ReturnType<Accounts['issue']> | { challenge: string }>;
  async login(username: string, password: string, allowChallenge = false, device?: string) {
    requireValue(typeof username === 'string' && typeof password === 'string' && password.length <= 256, '账号或密码错误', 401);
    const a = this.db.prepare('SELECT * FROM accounts WHERE username=?').get(username) as unknown as Account | undefined;
    const valid = await this.matches(password, a && !a.admin && a.hash ? a.hash : '0'.repeat(32) + ':' + '0'.repeat(128));
    const current = a && this.get(a.id);
    requireValue(valid && current && !current.admin && current.hash === a?.hash && current.username === username, '账号或密码错误', 401);
    if (!current.totp_secret) return this.issue(current, 'client', true);
    if (device && /^[A-Za-z0-9_-]{40,120}$/.test(device) && this.db.prepare('SELECT 1 FROM client_totp_devices WHERE token=? AND account_id=? AND expires>?')
      .get(digest(device), current.id, Date.now())) return this.issue(current, 'client', true);
    requireValue(allowChallenge, '需要 TOTP 两步验证', 401);
    const challenge = secret();
    this.db.prepare('DELETE FROM client_login_challenges WHERE expires<=?').run(Date.now());
    this.db.prepare('INSERT INTO client_login_challenges VALUES(?,?,?,?)').run(digest(challenge), current.id, current.hash, Date.now() + 180_000);
    return { challenge };
  }
  loginClientTotp(challenge: unknown, code: unknown) {
    requireValue(typeof challenge === 'string' && /^[A-Za-z0-9_-]{40,120}$/.test(challenge), '登录验证已失效，请重新输入账号和密码', 401);
    const token = digest(challenge);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const a = this.db.prepare('SELECT a.* FROM client_login_challenges c JOIN accounts a ON c.account_id=a.id WHERE c.token=? AND c.expires>? AND c.password_hash=a.hash AND a.admin=0')
        .get(token, Date.now()) as unknown as Account | undefined;
      requireValue(a?.totp_secret, '登录验证已失效，请重新输入账号和密码', 401);
      this.consumeTotp(a, code, 422);
      this.db.prepare('DELETE FROM client_login_challenges WHERE token=?').run(token);
      const result = this.issueClientDevice(a);
      this.db.exec('COMMIT');
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  loginAdmin(code: unknown) {
    const a = this.admin();
    requireValue(a?.enabled && a.totp_secret, '请先通过SSH隧道扫码绑定TOTP', 401);
    const step = matchTotp(a.totp_secret, code);
    requireValue(step >= 0 && step > a.totp_last_step, 'TOTP无效、已使用或已过期', 401);
    requireValue(this.db.prepare('UPDATE accounts SET totp_last_step=? WHERE id=? AND totp_last_step<?').run(step, a.id, step).changes === 1, 'TOTP已使用', 401);
    return this.issue(a, 'admin', true);
  }
  private totpTransaction<T>(action: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = action(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private totpKeys(a: Account) {
    if (!a.totp_secret) return [];
    const extra = this.db.prepare('SELECT secret,last_step,bound_at FROM additional_totp_keys WHERE account_id=? ORDER BY bound_at,secret')
      .all(a.id) as { secret: string; last_step: number; bound_at: number | null }[];
    return [{ secret: a.totp_secret, last_step: a.totp_last_step, bound_at: a.totp_bound_at }, ...extra];
  }
  totpCount(a: Account) {
    return a.totp_secret ? 1 + Number(this.db.prepare('SELECT count(*) AS n FROM additional_totp_keys WHERE account_id=?').get(a.id)?.n) : 0;
  }
  private totpMatches(a: Account, code: unknown) {
    const now = Date.now();
    return this.totpKeys(a).map(key => ({ ...key, step: matchTotp(key.secret, code, now) })).filter(key => key.step >= 0);
  }
  /** Call under the same write transaction as the protected credential change. */
  private consumeTotp(a: Account, code: unknown, status: number) {
    const matches = this.totpMatches(a, code);
    requireValue(matches.length && matches.every(key => key.step > key.last_step), 'TOTP无效、已使用或已过期', status);
    // Consume every match so a six-digit collision cannot admit a replay through another key.
    for (const key of matches) {
      if (key.secret === a.totp_secret) this.db.prepare('UPDATE accounts SET totp_last_step=? WHERE id=?').run(key.step, a.id);
      else this.db.prepare('UPDATE additional_totp_keys SET last_step=? WHERE account_id=? AND secret=?').run(key.step, a.id, key.secret);
    }
  }
  private issue(a: Account, audience: 'client' | 'admin', mfa: boolean) {
    const token = secret(), csrf = secret();
    const maxAge = !mfa ? ENROLLMENT_SECONDS : (audience === 'admin' ? ADMIN_SESSION_SECONDS : CLIENT_SESSION_SECONDS);
    this.db.prepare('INSERT INTO sessions(token,account_id,csrf,expires,audience,mfa) VALUES(?,?,?,?,?,?)').run(digest(token), a.id, csrf, Date.now() + maxAge * 1000, audience, mfa ? 1 : 0);
    return { token, csrf, account: a, maxAge };
  }
  private issueClientDevice(a: Account) {
    const result = this.issue(a, 'client', true), device = secret(), now = Date.now();
    this.db.prepare('DELETE FROM client_totp_devices WHERE expires<=?').run(now);
    this.db.prepare('INSERT INTO client_totp_devices VALUES(?,?,?)').run(digest(device), a.id, now + result.maxAge * 1000);
    return { ...result, device };
  }
  issueSupportLogin(a: Account) {
    requireValue(!a.admin && !unavailableReason(a), '客户账号不可用', 403);
    return a.totp_secret ? this.issueClientDevice(a) : this.issue(a, 'client', true);
  }
  beginTotp(id: number, token: string, customer = false, additional = false) {
    const a = this.get(id);
    requireValue(a && !!a.admin !== customer && (!additional || customer) && Boolean(a.totp_secret) === additional, 'TOTP绑定状态已变化', 409);
    const key = newTotpSecret();
    const saved = this.db.prepare('UPDATE accounts SET totp_pending=?,totp_pending_session=?,totp_pending_expires=? WHERE id=? AND (totp_secret IS NOT NULL)=?')
      .run(key, digest(token), Date.now() + 10 * 60_000, id, Number(additional));
    requireValue(saved.changes === 1, 'TOTP绑定状态已变化', 409);
    const issuer = customer ? 'Codex托儿索' : 'Codex Web';
    return { secret: key, uri: 'otpauth://totp/' + encodeURIComponent(issuer + ':' + (customer ? a.username : '管理员')) +
      '?secret=' + key + '&issuer=' + encodeURIComponent(issuer) + '&algorithm=SHA1&digits=6&period=30' };
  }
  confirmTotp(id: number, token: string, code: unknown, customer = false, additional = false, existingCode?: unknown) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const a = this.db.prepare('SELECT * FROM accounts WHERE id=?').get(id) as any;
      requireValue(a && !!a.admin !== customer && (!additional || customer) && Boolean(a.totp_secret) === additional && a.totp_pending && a.totp_pending_session === digest(token) && a.totp_pending_expires > Date.now(), '绑定请求无效或已过期', 409);
      const step = matchTotp(a.totp_pending, code); requireValue(step >= 0, 'TOTP验证码无效', customer ? 422 : 401);
      if (additional) {
        this.consumeTotp(a, existingCode, 422);
        this.db.prepare('INSERT INTO additional_totp_keys VALUES(?,?,?,?)').run(id, a.totp_pending, step, Date.now());
        this.db.prepare('UPDATE accounts SET totp_pending=NULL,totp_pending_session=NULL,totp_pending_expires=NULL WHERE id=?').run(id);
        const session = { token, csrf: this.session(token)!.csrf, account: this.get(id)!, maxAge: CLIENT_SESSION_SECONDS };
        this.db.exec('COMMIT');
        return session;
      }
      const result = this.db.prepare('UPDATE accounts SET totp_secret=totp_pending,totp_last_step=?,totp_bound_at=?,totp_pending=NULL,totp_pending_session=NULL,totp_pending_expires=NULL WHERE id=? AND totp_secret IS NULL AND totp_pending_session=?').run(step, Date.now(), id, digest(token));
      requireValue(result.changes === 1, '绑定状态已改变', 409);
      if (!customer) this.revoke(id);
      this.revokeClientDevices(id);
      const session = customer
        ? { token, csrf: this.session(token)!.csrf, account: this.get(id)!, maxAge: CLIENT_SESSION_SECONDS }
        : this.issue(this.get(id)!, 'admin', true);
      this.db.exec('COMMIT');
      return session;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  totpInfo(id: number) {
    const a = this.get(id);
    requireValue(a && !a.admin, '客户账号不存在', 404);
    return { enabled: !!a.totp_secret, boundAt: a.totp_bound_at,
      ...(a.totp_secret ? { keys: this.totpKeys(a).map(key => ({ id: this.totpKeyId(a.id, key.secret), boundAt: key.bound_at })) } : {}) };
  }
  private totpKeyId(id: number, key: string) { return digest('client-totp-key:' + id + ':' + key); }
  verifyCodexUnbind(id: number, code: unknown) {
    return this.verifyClientTotp(id, code, '请先绑定两步验证密钥，再解绑 Codex 账号');
  }
  verifyClientTotp(id: number, code: unknown, missing = '请先绑定 TOTP 两步验证') {
    this.totpTransaction(() => {
      const account = this.get(id);
      requireValue(account && !account.admin && account.totp_secret, missing, 409);
      this.consumeTotp(account, code, 422);
    });
  }
  totpReminder(id: number, choice?: TotpReminderChoice, now = Date.now()) {
    const customer = this.get(id);
    requireValue(customer && !customer.admin && !unavailableReason(customer), '客户账号不可用', 403);
    if (customer.totp_secret) return { due: false, nextAt: null };
    const later = choice && 'later' in choice ? choice.later : undefined;
    const nextAt = now + (later !== undefined ? 3_600_000 : (choice ? 3 : 2) * 86_400_000);
    // A stale prompt in another tab must not shorten a newer snooze decision.
    const updated = later !== undefined
      ? this.db.prepare('UPDATE client_totp_reminders SET next_at=? WHERE account_id=? AND next_at=? RETURNING next_at').get(nextAt, id, later)
      : this.db.prepare(`INSERT INTO client_totp_reminders VALUES(?,?)
          ON CONFLICT(account_id) DO UPDATE SET next_at=excluded.next_at
          WHERE ? OR client_totp_reminders.next_at<=? RETURNING next_at`).get(id, nextAt, Number(Boolean(choice)), now);
    const next = updated ?? this.db.prepare('SELECT next_at FROM client_totp_reminders WHERE account_id=?').get(id);
    return { due: !choice && !!updated, nextAt: Number(next?.next_at ?? nextAt) };
  }
  unbindTotp(id: number, code?: unknown, administrator = false, keyId?: string) {
    this.totpTransaction(() => {
      const a = this.get(id);
      requireValue(a && !a.admin && a.totp_secret, '客户账号未绑定 TOTP', 409);
      if (administrator && keyId === undefined) {
        this.db.prepare('DELETE FROM additional_totp_keys WHERE account_id=?').run(id);
        this.db.prepare('UPDATE accounts SET totp_secret=NULL,totp_last_step=-1,totp_bound_at=NULL WHERE id=?').run(id);
      } else {
        const keys = this.totpKeys(a);
        const removing = administrator ? keys.find(key => this.totpKeyId(id, key.secret) === keyId) : this.keyToUnbind(a, code);
        requireValue(removing, '此 TOTP 密钥已解绑或不属于该客户，请刷新', 409);
        if (removing.secret === a.totp_secret) {
          const replacement = keys[1];
          this.db.prepare('UPDATE accounts SET totp_secret=?,totp_last_step=?,totp_bound_at=? WHERE id=?')
            .run(replacement?.secret ?? null, replacement?.last_step ?? -1, replacement?.bound_at ?? null, id);
          if (replacement) this.db.prepare('DELETE FROM additional_totp_keys WHERE account_id=? AND secret=?').run(id, replacement.secret);
        } else this.db.prepare('DELETE FROM additional_totp_keys WHERE account_id=? AND secret=?').run(id, removing.secret);
      }
      this.db.prepare('UPDATE accounts SET totp_pending=NULL,totp_pending_session=NULL,totp_pending_expires=NULL WHERE id=?').run(id);
      this.revokeClientDevices(id);
    });
  }
  private keyToUnbind(account: Account, code: unknown) {
    const matches = this.totpMatches(account, code);
    requireValue(matches.length <= 1, '此动态码匹配到多把密钥，请等待下一组动态码再解绑', 422);
    const [key] = matches;
    requireValue(key && key.step > key.last_step, 'TOTP无效、已使用或已过期', 422);
    return key;
  }
  private revokeClientDevices(id: number) {
    this.db.prepare('DELETE FROM client_totp_devices WHERE account_id=?').run(id);
    this.db.prepare('DELETE FROM client_login_challenges WHERE account_id=?').run(id);
  }
  session(token?: string) {
    if (!token || token.length > 128) return;
    return this.db.prepare('SELECT a.*,s.csrf,s.audience,s.mfa FROM sessions s JOIN accounts a ON a.id=s.account_id WHERE s.token=? AND s.expires>? AND (a.admin=0 OR a.enabled=1)').get(digest(token), Date.now()) as unknown as (Account & { csrf: string; audience: string; mfa: number }) | undefined;
  }
  trackDevice(token: string, kind: string, agent: string, ip: string, login = false, remembered?: string) {
    const now = Date.now();
    this.db.prepare(`INSERT INTO login_devices(session,id,kind,agent,ip,first_seen,last_seen,remembered)
      VALUES(?,lower(hex(randomblob(16))),?,?,?,?,?,?)
      ON CONFLICT(session) DO UPDATE SET last_seen=excluded.last_seen,ip=excluded.ip,kind=excluded.kind,agent=excluded.agent
      WHERE login_devices.last_seen<=excluded.last_seen-60000`)
      .run(digest(token), kind, agent.slice(0, 300), ip, login ? now : null, now, remembered ? digest(remembered) : null);
  }
  loginDevices(account: number, current?: string) {
    // Legacy sessions can be listed and revoked before they next send a request.
    this.db.prepare(`INSERT OR IGNORE INTO login_devices(session,id,kind,agent,ip,first_seen,last_seen)
      SELECT token,lower(hex(randomblob(16))),'unknown','','',NULL,0 FROM sessions
      WHERE account_id=? AND audience='client' AND expires>?`).run(account, Date.now());
    return this.db.prepare(`SELECT d.id, d.kind, d.agent, d.ip, d.first_seen AS firstSeen,
      NULLIF(d.last_seen,0) AS lastSeen, d.session=? AS current
      FROM login_devices d JOIN sessions s ON s.token=d.session
      WHERE s.account_id=? AND s.audience='client' AND s.expires>? ORDER BY d.last_seen DESC`)
      .all(current ? digest(current) : '', account, Date.now());
  }
  kickDevice(account: number, id: string) {
    requireValue(/^[a-f0-9]{32}$/.test(id), '设备标识无效');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const device = this.db.prepare(`SELECT d.session,d.remembered FROM login_devices d JOIN sessions s ON s.token=d.session
        WHERE d.id=? AND s.account_id=? AND s.audience='client'`).get(id, account);
      requireValue(device, '已登录设备不存在', 404);
      if (device.remembered) this.db.prepare('DELETE FROM client_totp_devices WHERE account_id=? AND token=?').run(account, String(device.remembered));
      this.db.prepare('DELETE FROM sessions WHERE token=?').run(String(device.session));
      this.db.exec('COMMIT');
      return String(device.session);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  logout(token: string) { this.db.prepare('DELETE FROM sessions WHERE token=?').run(digest(token)); }
  revoke(id: number) { this.db.prepare('DELETE FROM sessions WHERE account_id=?').run(id); }
  async update(id: number, enabled?: boolean, password?: string) {
    const a = this.get(id); requireValue(a, '账号不存在', 404);
    requireValue(!a.admin, '此接口仅管理客户账号，不修改后台TOTP身份');
    if (password !== undefined) {
      const hash = await this.hash(password);
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('UPDATE accounts SET hash=? WHERE id=?').run(hash, id);
        this.revokeClientDevices(id);
        this.db.exec('COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
    if (enabled !== undefined) this.configure(id, { enabled });
  }
  configure(id: number, patch: { enabled?: boolean; reason?: string; expiresAt?: number | null; note?: string; storageQuota?: number }) {
    const a = this.get(id);
    requireValue(a && !a.admin, '客户账号不存在', 404);
    requireValue(patch.enabled === undefined || typeof patch.enabled === 'boolean', '账号状态无效');
    requireValue(patch.reason === undefined || typeof patch.reason === 'string' && patch.reason.trim().length <= 250, '理由最多250个字符');
    requireValue(patch.note === undefined || typeof patch.note === 'string' && patch.note.length <= 2000, '备注最多2000个字符');
    requireValue(patch.expiresAt == null || Number.isSafeInteger(patch.expiresAt) && patch.expiresAt > 0 && patch.expiresAt <= 253402300799999, '到期时间无效');
    requireValue(patch.storageQuota === undefined || Number.isSafeInteger(patch.storageQuota) && patch.storageQuota >= mebibyte &&
      patch.storageQuota <= 1_000_000 * mebibyte, '网盘配额须为 1～1,000,000 MB');
    this.db.prepare('UPDATE accounts SET enabled=?,disabled_reason=?,expires_at=?,note=?,storage_quota=? WHERE id=? AND admin=0').run(
      patch.enabled === undefined ? a.enabled : Number(patch.enabled), patch.reason?.trim() ?? a.disabled_reason,
      patch.expiresAt === undefined ? a.expires_at : patch.expiresAt, patch.note ?? a.note, patch.storageQuota ?? a.storage_quota, id);
  }
  taskSlots(uid: number) {
    return Number(this.db.prepare('SELECT task_slots FROM environment_limits WHERE uid=?').get(uid)?.task_slots ?? 2);
  }
  modelPolicy(id: number) {
    const row = this.db.prepare('SELECT policy FROM account_model_policy WHERE account=?').get(id);
    return row ? readModelPolicy(JSON.parse(String(row.policy))) : openModelPolicy;
  }
  setModelPolicy(id: number, value: unknown) {
    const account = this.get(id);
    requireValue(account && !account.admin, '客户账号不存在', 404);
    const policy = readModelPolicy(value);
    this.db.prepare('INSERT INTO account_model_policy VALUES(?,?) ON CONFLICT(account) DO UPDATE SET policy=excluded.policy').run(id, JSON.stringify(policy));
    return policy;
  }
  setTaskSlots(uid: number, slots: number) {
    requireValue(Number.isInteger(slots) && slots >= 1 && slots <= 16, '并行任务槽位须为 1～16');
    this.db.prepare('INSERT INTO environment_limits VALUES(?,?) ON CONFLICT(uid) DO UPDATE SET task_slots=excluded.task_slots').run(uid, slots);
    return { slots };
  }
  clearTaskSlots(uid: number) { this.db.prepare('DELETE FROM environment_limits WHERE uid=?').run(uid); }
  async changePassword(id: number, token: string, oldPassword: unknown, password: unknown) {
    const a = this.get(id);
    requireValue(a && !a.admin && !unavailableReason(a), '账号不可用', 403);
    requireValue(typeof oldPassword === 'string' && oldPassword.length <= 256 && await this.matches(oldPassword, a.hash), '旧密码不正确');
    requireValue(typeof password === 'string' && Array.from(password).length >= 9 && password.length <= 256 && /\p{L}/u.test(password) && /[0-9]/.test(password), '新密码须为9～256个字符，至少含一个字母和一个数字');
    const hash = await this.deriveHash(password);
    const session = this.session(token);
    requireValue(session && session.id === id && session.hash === a.hash && !unavailableReason(session), '登录状态已改变，请重新登录', 409);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      requireValue(this.db.prepare('UPDATE accounts SET hash=? WHERE id=? AND hash=?').run(hash, id, a.hash).changes === 1, '密码已改变，请重新登录', 409);
      this.revokeClientDevices(id);
      const result = { token, csrf: session.csrf, account: this.get(id)!, maxAge: CLIENT_SESSION_SECONDS };
      this.db.exec('COMMIT');
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  adjustMilk(id: number, delta: number, note: string) {
    requireValue(Number.isSafeInteger(delta) && delta !== 0 && Math.abs(delta) <= 1_000_000_000, '请输入有效的整数克数');
    requireValue(typeof note === 'string' && note.length <= 250, '备注最多250个字符');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const a = this.get(id);
      requireValue(a && !a.admin, '客户账号不存在', 404);
      const milk = a.milk + delta;
      requireValue(milk >= -50 && milk <= 1_000_000_000, '调整后余额超出范围');
      requireValue(delta > 0 || milk >= this.milkBilling.wallet(id).frozen, '调整后的余额不得低于冻结奶粉', 409);
      this.db.prepare('UPDATE accounts SET milk=? WHERE id=?').run(milk, id);
      this.milkBilling.recordAdjustment(id, a.username, delta, note.trim(), milk);
      this.db.exec('COMMIT');
      return { milk };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  milkEntries(page: number, size: number) {
    return this.milkBilling.adminHistory(page, size);
  }
  environments(id: number) {
    return this.db.prepare(`SELECT b.id,b.uid,l.label FROM environment_bindings b
      LEFT JOIN environment_labels l USING(uid) WHERE b.account_id=? ORDER BY b.rowid`).all(id) as unknown as Environment[];
  }
  environmentLabel(uid: number) { return (this.db.prepare('SELECT label FROM environment_labels WHERE uid=?').get(uid) as { label: string } | undefined)?.label; }
  setEnvironmentLabel(uid: number, label: unknown) {
    requireValue(typeof label === 'string' && label.trim().length <= 64 && !/[\u0000-\u001f\u007f]/u.test(label), '备注名最多64个字符');
    if (!label.trim()) this.db.prepare('DELETE FROM environment_labels WHERE uid=?').run(uid);
    else this.db.prepare('INSERT INTO environment_labels(uid,label) VALUES(?,?) ON CONFLICT(uid) DO UPDATE SET label=excluded.label').run(uid, label.trim());
  }
  private changeEnvironment(id: number, change: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const a = this.get(id);
      requireValue(a && !a.admin, '只给普通 Web 账号设置运行环境');
      change();
      // Retain the original primary binding for existing API consumers and upgrades from older databases.
      const primary = this.db.prepare('SELECT uid FROM environment_bindings WHERE account_id=? ORDER BY rowid LIMIT 1').get(id);
      this.db.prepare('UPDATE accounts SET worker_uid=? WHERE id=?').run(primary?.uid ?? null, id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private insertEnvironment(id: number, uid: number, requireSlot: boolean) {
    const prior = this.db.prepare('SELECT id,account_id FROM environment_bindings WHERE uid=?').get(uid);
    requireValue(!prior || prior.account_id === id, '该 Linux 环境已经绑定其他 Web 账号，请先解除原绑定', 409);
    if (!prior) {
      const environment = secret().slice(0, 32);
      this.db.prepare('INSERT INTO environment_bindings(id,account_id,uid,usage_bound_at) VALUES(?,?,?,?)').run(environment, id, uid, Date.now());
      this.runtimeSlots.assignFree(id, environment, requireSlot);
    }
  }
  addEnvironment(id: number, uid: number, requireSlot = false) { this.changeEnvironment(id, () => this.insertEnvironment(id, uid, requireSlot)); }
  removeEnvironment(id: number, environmentId: string) {
    this.changeEnvironment(id, () => {
      requireValue(this.db.prepare('DELETE FROM environment_bindings WHERE account_id=? AND id=?').run(id, environmentId).changes === 1, '运行环境未绑定', 404);
    });
  }
  bind(id: number, uid: number | null) {
    this.changeEnvironment(id, () => {
      const bindings = this.environments(id);
      requireValue(bindings.length <= 1, '请选择要更改的运行环境', 409);
      if (!bindings.length || bindings[0].uid !== uid) {
        this.db.prepare('DELETE FROM environment_bindings WHERE account_id=?').run(id);
        if (uid !== null) this.insertEnvironment(id, uid, true);
      }
    });
  }
  remove(id: number) {
    const a = this.get(id); requireValue(a && !a.admin, '客户账号不存在', 404);
    requireValue(a.worker_uid === null, '请先解除Linux环境绑定，再删除Web账号', 409);
    this.db.prepare('DELETE FROM accounts WHERE id=? AND admin=0 AND worker_uid IS NULL').run(id);
  }
  bound(uid: number) { return !!this.db.prepare('SELECT account_id FROM environment_bindings WHERE uid=?').get(uid); }
  snippets(id: number) {
    return this.db.prepare('SELECT id,text FROM prompt_snippets WHERE account_id=? ORDER BY rowid').all(id);
  }
  saveSnippet(accountId: number, text: unknown, id?: string) {
    requireValue(typeof text === 'string' && text.trim().length >= 1 && text.length <= 8000, '提示词须为1～8000个字符');
    if (id) {
      requireValue(this.db.prepare('UPDATE prompt_snippets SET text=? WHERE id=? AND account_id=?').run(text.trim(), id, accountId).changes === 1, '提示词不存在', 404);
    } else {
      id = secret().slice(0, 32);
      this.db.prepare(`INSERT INTO prompt_snippets(id,account_id,text) SELECT ?,?,?
        WHERE (SELECT COUNT(*) FROM prompt_snippets WHERE account_id=?) < 100`).run(id, accountId, text.trim(), accountId);
      requireValue(this.db.prepare('SELECT 1 FROM prompt_snippets WHERE id=?').get(id), '最多保存100条常用提示词', 409);
    }
    return { id, text: text.trim() };
  }
  deleteSnippet(accountId: number, id: string) {
    requireValue(this.db.prepare('DELETE FROM prompt_snippets WHERE id=? AND account_id=?').run(id, accountId).changes === 1, '提示词不存在', 404);
  }
  close() { this.db.close(); }
}
