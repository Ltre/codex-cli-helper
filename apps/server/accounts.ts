import { DatabaseSync } from 'node:sqlite';
import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { requireValue, secret } from './common.js';
const derive = promisify(scrypt);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export interface Account { id: number; username: string; admin: number; enabled: number; worker_uid: number | null; hash: string }
export class Accounts {
  db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.db.exec('CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY,username TEXT UNIQUE NOT NULL,hash TEXT NOT NULL,admin INTEGER NOT NULL DEFAULT 0,enabled INTEGER NOT NULL DEFAULT 1,worker_uid INTEGER UNIQUE); CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,csrf TEXT NOT NULL,expires INTEGER NOT NULL);');
  }
  count() { return Number((this.db.prepare('SELECT count(*) AS n FROM accounts').get() as any).n); }
  list() { return this.db.prepare('SELECT id,username,admin,enabled,worker_uid FROM accounts ORDER BY id').all(); }
  get(id: number) { return this.db.prepare('SELECT * FROM accounts WHERE id=?').get(id) as unknown as Account | undefined; }
  async create(username: string, password: string, admin = false) {
    requireValue(/^[a-zA-Z0-9_.-]{3,48}$/.test(username), '账号名为3～48个字母、数字或_.-');
    const hash = await this.hash(password);
    try { return Number(this.db.prepare('INSERT INTO accounts(username,hash,admin) VALUES(?,?,?)').run(username, hash, admin ? 1 : 0).lastInsertRowid); }
    catch { throw new Error('账号已存在或不能创建'); }
  }
  async bootstrap(username: string, password: string) {
    requireValue(typeof username === 'string' && /^[a-zA-Z0-9_.-]{3,48}$/.test(username), '账号名无效');
    const hash = await this.hash(password);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      requireValue(this.count() === 0, '管理员已初始化', 409);
      const id = Number(this.db.prepare('INSERT INTO accounts(username,hash,admin) VALUES(?,?,1)').run(username, hash).lastInsertRowid);
      this.db.exec('COMMIT'); return id;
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
    const [salt, expected] = (a?.hash ?? '00000000000000000000000000000000:' + '0'.repeat(128)).split(':');
    const actual = await derive(password, salt, 64) as Buffer;
    requireValue(a && a.enabled && timingSafeEqual(actual, Buffer.from(expected, 'hex')), '账号或密码错误', 401);
    const token = secret(), csrf = secret();
    this.db.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(digest(token), a.id, csrf, Date.now() + 8 * 3600_000);
    return { token, csrf, account: a };
  }
  session(token?: string) {
    if (!token || token.length > 128) return;
    return this.db.prepare('SELECT a.*,s.csrf FROM sessions s JOIN accounts a ON a.id=s.account_id WHERE s.token=? AND s.expires>? AND a.enabled=1').get(digest(token), Date.now()) as unknown as (Account & { csrf: string }) | undefined;
  }
  logout(token: string) { this.db.prepare('DELETE FROM sessions WHERE token=?').run(digest(token)); }
  revoke(id: number) { this.db.prepare('DELETE FROM sessions WHERE account_id=?').run(id); }
  async update(id: number, enabled?: boolean, password?: string) {
    const a = this.get(id); requireValue(a, '账号不存在', 404);
    requireValue(!a.admin || enabled !== false, '不能停用管理员');
    if (password !== undefined) this.db.prepare('UPDATE accounts SET hash=? WHERE id=?').run(await this.hash(password), id);
    if (enabled !== undefined) this.db.prepare('UPDATE accounts SET enabled=? WHERE id=?').run(enabled ? 1 : 0, id);
    this.revoke(id);
  }
  bind(id: number, uid: number | null) {
    const a = this.get(id); requireValue(a && !a.admin, '只给普通Web账号设置Worker');
    try { this.db.prepare('UPDATE accounts SET worker_uid=? WHERE id=?').run(uid, id); }
    catch { throw new Error('Worker已经绑定其他账号'); }
    this.revoke(id);
  }
  close() { this.db.close(); }
}
