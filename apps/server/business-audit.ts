import type { DatabaseSync } from 'node:sqlite';

type Outcome = 'running' | 'succeeded' | 'failed' | 'skipped' | 'unconfirmed';
type Step = { action: string; outcome: Outcome };
type Target = { accountId?: number; username?: string; linuxUser?: string; uid?: number };

export class BusinessAudit {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS admin_business_audit (
      id INTEGER PRIMARY KEY, started TEXT NOT NULL, actorId INTEGER NOT NULL,
      groupName TEXT NOT NULL, target TEXT NOT NULL, steps TEXT NOT NULL, ip TEXT
    )`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('admin_business_audit') WHERE name='ip'").get())
      db.exec('ALTER TABLE admin_business_audit ADD COLUMN ip TEXT');
  }

  start(actorId: number, groupName: string, target: Target, ip: string | null = null) {
    const id = Number(this.db.prepare('INSERT INTO admin_business_audit(started,actorId,groupName,target,steps,ip) VALUES(?,?,?,?,?,?)')
      .run(new Date().toISOString(), actorId, groupName, JSON.stringify(target), '[]', ip).lastInsertRowid);
    const steps: Step[] = [];
    const persist = () => this.db.prepare('UPDATE admin_business_audit SET steps=?,target=? WHERE id=?')
      .run(JSON.stringify(steps), JSON.stringify(target), id);

    const record = (action: string, outcome: Outcome) => { steps.push({ action, outcome }); persist(); };
    const run = async <T>(action: string, work: () => T | Promise<T>, onError: 'failed' | 'unconfirmed' = 'failed') => {
      const step: Step = { action, outcome: 'running' };
      steps.push(step);
      persist();
      let result: T;
      try { result = await work(); }
      catch (error) { step.outcome = onError; persist(); throw error; }
      step.outcome = 'succeeded';
      persist();
      return result;
    };
    return { record, run, identify: (fields: Target) => { Object.assign(target, fields); persist(); } };
  }

  list(before: number) {
    const rows = this.db.prepare('SELECT * FROM admin_business_audit WHERE id<? ORDER BY id DESC LIMIT 51').all(before);
    return {
      records: rows.slice(0, 50).map(row => ({ ...row, target: JSON.parse(String(row.target)), steps: JSON.parse(String(row.steps)) })),
      nextBefore: rows.length > 50 ? Number(rows[49].id) : null,
    };
  }
  page(page: number) {
    const size = 150;
    const total = Number(this.db.prepare('SELECT count(*) AS total FROM admin_business_audit').get()?.total ?? 0);
    const current = Math.min(page, Math.max(1, Math.ceil(total / size)));
    const rows = this.db.prepare('SELECT * FROM admin_business_audit ORDER BY id DESC LIMIT ? OFFSET ?').all(size, (current - 1) * size);
    return { page: current, size, total, records: rows.map(row => ({ ...row, target: JSON.parse(String(row.target)), steps: JSON.parse(String(row.steps)) })) };
  }
}
