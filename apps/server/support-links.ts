import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { requireValue } from './common.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export class SupportLinks {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS customer_support_links(
      token TEXT PRIMARY KEY, admin_session TEXT NOT NULL, account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL, grant TEXT UNIQUE, grant_expires INTEGER);`);
  }
  create(account: number, adminSession: string, now = Date.now()) {
    const token = randomBytes(32).toString('base64url');
    this.db.prepare('DELETE FROM customer_support_links WHERE COALESCE(grant_expires,expires)<=?').run(now);
    this.db.prepare('INSERT INTO customer_support_links(token,admin_session,account,expires) VALUES(?,?,?,?)')
      .run(hash(token), hash(adminSession), account, now + 120_000);
    return { path: '/support/' + token, expires: now + 120_000 };
  }
  redeem(adminSession: string, token: unknown, now = Date.now()) {
    requireValue(typeof token === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(token), '支持链接无效或已失效', 404);
    const grant = randomUUID();
    const row = this.db.prepare(`UPDATE customer_support_links SET grant=?,grant_expires=?
      WHERE token=? AND admin_session=? AND expires>? AND grant IS NULL RETURNING account`)
      .get(hash(grant), now + 10 * 60_000, hash(token), hash(adminSession), now);
    requireValue(row, '支持链接无效、已使用或已过期', 404);
    return { grant, account: Number(row.account) };
  }
  read(adminSession: string, grant: unknown, now = Date.now()) {
    requireValue(typeof grant === 'string' && /^[a-f0-9-]{36}$/.test(grant), '支持会话已失效', 404);
    const row = this.db.prepare('SELECT account FROM customer_support_links WHERE grant=? AND admin_session=? AND grant_expires>?')
      .get(hash(grant), hash(adminSession), now);
    requireValue(row, '支持会话已失效', 404);
    return Number(row.account);
  }
}
