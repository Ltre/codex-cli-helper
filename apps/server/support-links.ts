import { createHash, randomBytes } from 'node:crypto';
import { unavailableReason, type Account, type Accounts } from './accounts.js';
import { requireValue } from './common.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const version = (account: Account) => hash(JSON.stringify([account.username, account.hash, account.totp_secret, account.totp_bound_at]));

export class SupportLinks {
  constructor(private accounts: Accounts) {
    const { db } = accounts;
    db.exec(`CREATE TABLE IF NOT EXISTS customer_support_logins(
      token TEXT PRIMARY KEY, admin_session TEXT NOT NULL, account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL, target_version TEXT NOT NULL);`);
  }

  create(account: number, adminToken: string, now = Date.now()) {
    const admin = this.accounts.session(adminToken), target = this.accounts.get(account);
    requireValue(admin?.admin && admin.audience === 'admin' && admin.mfa, '需要已完成 TOTP 验证的管理员登录态', 403);
    requireValue(target && !target.admin, '客户账号不存在', 404);
    requireValue(!unavailableReason(target), '客户账号不可用', 403);
    const token = randomBytes(32).toString('base64url'), expires = now + 120_000;
    const { db } = this.accounts;
    db.prepare('DELETE FROM customer_support_logins WHERE expires<=?').run(now);
    db.prepare('INSERT INTO customer_support_logins VALUES(?,?,?,?,?)')
      .run(hash(token), hash(adminToken), account, expires, version(target));
    // Keep the one-time credential out of HTTP request URLs, access logs and referrers.
    return { path: '/support/#' + token, expires };
  }

  redeem(token: unknown, audit: (actor: number, customer: number) => void, now = Date.now()) {
    requireValue(typeof token === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(token), '支持链接无效、已使用或已过期', 404);
    const key = hash(token), { db } = this.accounts;
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare(`SELECT link.account,link.target_version,s.account_id AS actor
        FROM customer_support_logins link JOIN sessions s ON s.token=link.admin_session
        JOIN accounts a ON a.id=s.account_id WHERE link.token=? AND link.expires>? AND s.expires>?
        AND s.audience='admin' AND s.mfa=1 AND a.admin=1 AND a.enabled=1`).get(key, now, now);
      const target = row && this.accounts.get(Number(row.account));
      requireValue(row && target && !target.admin && !unavailableReason(target) && row.target_version === version(target),
        '支持链接无效、已使用或已过期', 404);
      const login = this.accounts.issueSupportLogin(target);
      audit(Number(row.actor), target.id);
      db.prepare('DELETE FROM customer_support_logins WHERE token=?').run(key);
      db.exec('COMMIT');
      return login;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
}
