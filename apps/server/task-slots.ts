import type { DatabaseSync } from 'node:sqlite';
import { requireValue } from './common.js';

export class TaskSlots {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS account_base_task_slots(account INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, slots INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rented_task_slots(
        account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, slot INTEGER NOT NULL, expires INTEGER NOT NULL,
        operation TEXT UNIQUE, environment TEXT, PRIMARY KEY(account,slot));`);
  }

  base(account: number) {
    return Number(this.db.prepare('SELECT slots FROM account_base_task_slots WHERE account=?').get(account)?.slots ?? 2);
  }

  view(account: number) {
    const base = this.base(account), now = Date.now();
    const environments = this.db.prepare(`SELECT b.id,l.label FROM environment_bindings b LEFT JOIN environment_labels l USING(uid)
      WHERE b.account_id=? ORDER BY b.rowid`).all(account).map((environment, index) => ({
      id: environment.id, label: environment.label || '运行环境 ' + (index + 1), slots: base,
    }));
    const rentals = this.db.prepare(`SELECT slot,expires,environment FROM rented_task_slots
      WHERE account=? AND (expires>? OR operation IS NOT NULL) ORDER BY slot`).all(account, now);
    return { base, environments, rentals, total: environments.length * base + rentals.filter(row => Number(row.expires) > now).length };
  }

  configure(account: number, base: unknown, expiries: unknown) {
    requireValue(this.db.prepare('SELECT 1 FROM accounts WHERE id=? AND admin=0').get(account), '客户账号不存在', 404);
    requireValue(typeof base === 'number' && Number.isInteger(base) && base >= 1 && base <= 16, '基础任务槽位须为 1～16');
    requireValue(Array.isArray(expiries) && expiries.length <= 16 && expiries.every(value => value === null ||
      Number.isSafeInteger(value) && value >= 0 && value <= 253402300799999), '附加租用槽位有效期无效');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO account_base_task_slots VALUES(?,?) ON CONFLICT(account) DO UPDATE SET slots=excluded.slots').run(account, base);
      const save = this.db.prepare(`INSERT INTO rented_task_slots(account,slot,expires) VALUES(?,?,?)
        ON CONFLICT(account,slot) DO UPDATE SET expires=excluded.expires`);
      const remove = this.db.prepare('DELETE FROM rented_task_slots WHERE account=? AND slot>? AND operation IS NULL');
      remove.run(account, expiries.length);
      this.db.prepare('UPDATE rented_task_slots SET expires=0 WHERE account=? AND slot>?').run(account, expiries.length);
      expiries.forEach((expiry, index) => save.run(account, index + 1, expiry ?? 0));
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return this.view(account);
  }

  claim(account: number, environment: string, operation: string) {
    const existing = this.db.prepare('SELECT account,environment FROM rented_task_slots WHERE operation=?').get(operation);
    if (existing) return existing.account === account && existing.environment === environment;
    return this.db.prepare(`UPDATE rented_task_slots SET operation=?,environment=?
      WHERE account=? AND slot=(SELECT slot FROM rented_task_slots WHERE account=? AND expires>? AND operation IS NULL ORDER BY slot LIMIT 1)`)
      .run(operation, environment, account, account, Date.now()).changes === 1;
  }

  release(account: number, environment: string, operation: string) {
    this.db.prepare('UPDATE rented_task_slots SET operation=NULL,environment=NULL WHERE account=? AND environment=? AND operation=?')
      .run(account, environment, operation);
  }
}
