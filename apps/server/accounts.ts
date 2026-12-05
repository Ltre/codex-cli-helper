import { DatabaseSync } from 'node:sqlite';
import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { AppError, requireValue, secret } from './common.js';
import { matchTotp, newTotpSecret } from './totp.js';
const derive = promisify(scrypt);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export interface Account { id: number; username: string; admin: number; enabled: number; worker_uid: number | null; hash: string; totp_secret: string | null; totp_last_step: number }
export class Accounts {
  db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.db.exec('CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY,username TEXT UNIQUE NOT NULL,hash TEXT NOT NULL,admin INTEGER NOT NULL DEFAULT 0,enabled INTEGER NOT NULL DEFAULT 1,worker_uid INTEGER UNIQUE); CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,csrf TEXT NOT NULL,expires INTEGER NOT NULL);');
    this.db.exec("CREATE TABLE IF NOT EXISTS admin_audit(id INTEGER PRIMARY KEY,started TEXT NOT NULL,finished TEXT,method TEXT NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL DEFAULT '未认证',target TEXT NOT NULL DEFAULT '',status INTEGER NOT NULL DEFAULT 0);");
    // Existing databases gain columns without losing accounts; old admin sessions remain MFA-incomplete.
    for (const [table, columns] of Object.entries({ accounts: { totp_secret: 'TEXT', totp_last_step: 'INTEGER NOT NULL DEFAULT -1', totp_pending: 'TEXT', totp_pending_session: 'TEXT', totp_pending_expires: 'INTEGER' }, sessions: { audience: "TEXT NOT NULL DEFAULT 'client'", mfa: 'INTEGER NOT NULL DEFAULT 0' } })) {
      const existing = new Set((this.db.prepare('PRAGMA table_info(' + table + ')').all() as any[]).map(c => c.name));
      for (const [column, definition] of Object.entries(columns)) if (!existing.has(column)) this.db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + definition);
    }
  }
  count() { return Number((this.db.prepare('SELECT count(*) AS n FROM accounts').get() as any).n); }
  list() { return this.db.prepare('SELECT id,username,admin,enabled,worker_uid FROM accounts WHERE admin=0 ORDER BY id').all(); }
  get(id: number) { return this.db.prepare('SELECT * FROM accounts WHERE id=?').get(id) as unknown as Account | undefined; }
  async create(username: string, password: string) {
    requireValue(/^[a-zA-Z0-9_.-]{3,48}$/.test(username), '账号名为3～48个字母、数字或_.-');
    const hash = await this.hash(password);
    try { return Number(this.db.prepare('INSERT INTO accounts(username,hash,admin) VALUES(?,?,0)').run(username, hash).lastInsertRowid); }
    catch (error: any) { if (error.code?.includes('CONSTRAINT') || error.message?.includes('UNIQUE')) throw new AppError(409, '账号名已存在，请更换账号名'); throw error; }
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
        const id = Number(this.db.prepare('INSERT INTO accounts(username,hash,admin) VALUES(?,?,1)').run('__admin_' + secret().slice(0, 16), '').lastInsertRowid);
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
    const salt = randomBytes(16).toString('hex'), result = await derive(password, salt, 64) as Buffer;
    return salt + ':' + result.toString('hex');
  }
  async login(username: string, password: string) {
    requireValue(typeof username === 'string' && typeof password === 'string' && password.length <= 256, '账号或密码错误', 401);
    const a = this.db.prepare('SELECT * FROM accounts WHERE username=?').get(username) as unknown as Account | undefined;
    const [salt, expected] = (a && !a.admin && a.hash ? a.hash : '00000000000000000000000000000000:' + '0'.repeat(128)).split(':');
    const actual = await derive(password, salt, 64) as Buffer;
    requireValue(a && !a.admin && a.enabled && timingSafeEqual(actual, Buffer.from(expected, 'hex')), '账号或密码错误', 401);
    return this.issue(a, 'client', true);
  }
  loginAdmin(code: unknown) {
    const a = this.admin();
    requireValue(a?.enabled && a.totp_secret, '请先通过SSH隧道扫码绑定TOTP', 401);
    const step = matchTotp(a.totp_secret, code);
    requireValue(step >= 0 && step > a.totp_last_step, 'TOTP无效、已使用或已过期', 401);
    requireValue(this.db.prepare('UPDATE accounts SET totp_last_step=? WHERE id=? AND totp_last_step<?').run(step, a.id, step).changes === 1, 'TOTP已使用', 401);
    return this.issue(a, 'admin', true);
  }
  private issue(a: Account, audience: 'client' | 'admin', mfa: boolean) {
    const token = secret(), csrf = secret();
    this.db.prepare('INSERT INTO sessions(token,account_id,csrf,expires,audience,mfa) VALUES(?,?,?,?,?,?)').run(digest(token), a.id, csrf, Date.now() + (mfa ? 8 * 3600_000 : 10 * 60_000), audience, mfa ? 1 : 0);
    return { token, csrf, account: a };
  }
  beginTotp(id: number, token: string) {
    const a = this.get(id); requireValue(a?.admin && !a.totp_secret, 'TOTP已绑定或账号无效', 409);
    const key = newTotpSecret();
    this.db.prepare('UPDATE accounts SET totp_pending=?,totp_pending_session=?,totp_pending_expires=? WHERE id=? AND totp_secret IS NULL').run(key, digest(token), Date.now() + 10 * 60_000, id);
    return { secret: key, uri: 'otpauth://totp/' + encodeURIComponent('Codex Web:管理员') + '?secret=' + key + '&issuer=Codex%20Web&algorithm=SHA1&digits=6&period=30' };
  }
  confirmTotp(id: number, token: string, code: unknown) {
    const a = this.db.prepare('SELECT * FROM accounts WHERE id=?').get(id) as any;
    requireValue(a?.admin && !a.totp_secret && a.totp_pending && a.totp_pending_session === digest(token) && a.totp_pending_expires > Date.now(), '绑定请求无效或已过期', 409);
    const step = matchTotp(a.totp_pending, code); requireValue(step >= 0, 'TOTP验证码无效', 401);
    const result = this.db.prepare('UPDATE accounts SET totp_secret=totp_pending,totp_last_step=?,totp_pending=NULL,totp_pending_session=NULL,totp_pending_expires=NULL WHERE id=? AND totp_secret IS NULL AND totp_pending_session=?').run(step, id, digest(token));
    requireValue(result.changes === 1, '绑定状态已改变', 409);
    this.revoke(id); return this.issue(this.get(id)!, 'admin', true);
  }
  session(token?: string) {
    if (!token || token.length > 128) return;
    return this.db.prepare('SELECT a.*,s.csrf,s.audience,s.mfa FROM sessions s JOIN accounts a ON a.id=s.account_id WHERE s.token=? AND s.expires>? AND a.enabled=1').get(digest(token), Date.now()) as unknown as (Account & { csrf: string; audience: string; mfa: number }) | undefined;
  }
  logout(token: string) { this.db.prepare('DELETE FROM sessions WHERE token=?').run(digest(token)); }
  revoke(id: number) { this.db.prepare('DELETE FROM sessions WHERE account_id=?').run(id); }
  async update(id: number, enabled?: boolean, password?: string) {
    const a = this.get(id); requireValue(a, '账号不存在', 404);
    requireValue(!a.admin, '此接口仅管理客户账号，不修改后台TOTP身份');
    if (password !== undefined) this.db.prepare('UPDATE accounts SET hash=? WHERE id=?').run(await this.hash(password), id);
    if (enabled !== undefined) this.db.prepare('UPDATE accounts SET enabled=? WHERE id=?').run(enabled ? 1 : 0, id);
    this.revoke(id);
  }
  bind(id: number, uid: number | null) {
    const a = this.get(id); requireValue(a && !a.admin, '只给普通Web账号设置Worker');
    try { this.db.prepare('UPDATE accounts SET worker_uid=? WHERE id=?').run(uid, id); }
    catch { throw new AppError(409, '该Linux环境已经绑定其他Web账号，请先解除原绑定'); }
    this.revoke(id);
  }
  remove(id: number) {
    const a = this.get(id); requireValue(a && !a.admin, '客户账号不存在', 404);
    requireValue(a.worker_uid === null, '请先解除Linux环境绑定，再删除Web账号', 409);
    this.db.prepare('DELETE FROM accounts WHERE id=? AND admin=0 AND worker_uid IS NULL').run(id);
  }
  bound(uid: number) { return !!this.db.prepare('SELECT id FROM accounts WHERE worker_uid=?').get(uid); }
  auditStart(method: string, action: string) { return Number(this.db.prepare('INSERT INTO admin_audit(started,method,action) VALUES(?,?,?)').run(new Date().toISOString(), method, action.slice(0, 160)).lastInsertRowid); }
  auditFinish(id: number, status: number, actor: string, target: string) { this.db.prepare('UPDATE admin_audit SET finished=?,status=?,actor=?,target=? WHERE id=?').run(new Date().toISOString(), status, actor, target.slice(0, 160), id); }
  auditList(before = Number.MAX_SAFE_INTEGER) { return this.db.prepare('SELECT * FROM admin_audit WHERE id<? ORDER BY id DESC LIMIT 50').all(before); }
  close() { this.db.close(); }
}
