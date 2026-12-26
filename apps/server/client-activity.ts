import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type ActivityKind = 'question' | 'upload' | 'download' | 'codex_login' | 'web_login' | 'create_session' |
  'desktop_login' | 'support_login' | 'restricted_login' |
  'create_folder' | 'rename_file' | 'trash_file' | 'restore_file' | 'rename_session' | 'delete_session' | 'change_password' | 'consume_reset_card';
export type Activity = { id: string; kind: ActivityKind; occurred: number; environment: string; ip: string | null };
export type ActivityCursor = { occurred: number; id: string };

export class ClientActivity {
  constructor(private db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS client_last_access(subject TEXT PRIMARY KEY, occurred INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS client_activity(
        id TEXT PRIMARY KEY, subject TEXT NOT NULL, kind TEXT NOT NULL,
        occurred INTEGER NOT NULL, environment TEXT NOT NULL, ip TEXT
      );
      CREATE INDEX IF NOT EXISTS client_activity_subject_time ON client_activity(subject, occurred DESC, id DESC);
      CREATE INDEX IF NOT EXISTS client_activity_time ON client_activity(occurred DESC, id DESC)
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('client_activity') WHERE name='ip'").get())
      db.exec('ALTER TABLE client_activity ADD COLUMN ip TEXT');
  }
  touch(subject: string, occurred = Date.now()) {
    this.db.prepare('INSERT INTO client_last_access VALUES(?,?) ON CONFLICT(subject) DO UPDATE SET occurred=MAX(occurred,excluded.occurred)').run(subject, occurred);
  }
  last(subject: string) {
    return this.db.prepare('SELECT occurred FROM client_last_access WHERE subject=?').get(subject)?.occurred ?? null;
  }
  forget(subject: string) {
    this.db.prepare('DELETE FROM client_activity WHERE subject=?').run(subject);
    this.db.prepare('DELETE FROM client_last_access WHERE subject=?').run(subject);
  }
  record(subject: string, kind: ActivityKind, environment: string, occurred = Date.now(), id = randomUUID().replaceAll('-', ''), ip: string | null = null) {
    this.db.prepare('INSERT OR IGNORE INTO client_activity(id,subject,kind,occurred,environment,ip) VALUES(?,?,?,?,?,?)').run(id, subject, kind, occurred, environment, ip);
    this.touch(subject, occurred);
  }
  list(subject: string, before?: ActivityCursor) {
    const cursor = before ?? { occurred: Number.MAX_SAFE_INTEGER, id: '' };
    return this.db.prepare('SELECT id,kind,occurred,environment,ip FROM client_activity WHERE subject=? AND (occurred,id)<(?,?) ORDER BY occurred DESC,id DESC LIMIT 101')
      .all(subject, cursor.occurred, cursor.id) as Activity[];
  }
  page(page: number, size: number) {
    const total = this.db.prepare('SELECT count(*) AS n FROM client_activity').get()!.n;
    const records = this.db.prepare(`SELECT c.id,c.kind,c.occurred,c.ip,a.username,
      CASE WHEN c.environment='' THEN NULL ELSE COALESCE(l.label,'运行环境 ' || substr(c.environment,1,8)) END AS label
      FROM client_activity c LEFT JOIN accounts a ON a.id=CAST(c.subject AS INTEGER)
      LEFT JOIN environment_bindings b ON b.id=c.environment AND b.account_id=a.id
      LEFT JOIN environment_labels l ON l.uid=b.uid
      ORDER BY c.occurred DESC,c.id DESC LIMIT ? OFFSET ?`).all(size, (page - 1) * size);
    return { total, records };
  }
}
