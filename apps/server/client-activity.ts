import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type ActivityKind = 'question' | 'upload' | 'download' | 'codex_login' | 'web_login' | 'create_session' |
  'create_folder' | 'rename_file' | 'trash_file' | 'restore_file' | 'rename_session' | 'delete_session';
export type Activity = { id: string; kind: ActivityKind; occurred: number; environment: string };
export type ActivityCursor = { occurred: number; id: string };

export class ClientActivity {
  constructor(private db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS client_last_access(subject TEXT PRIMARY KEY, occurred INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS client_activity(
        id TEXT PRIMARY KEY, subject TEXT NOT NULL, kind TEXT NOT NULL,
        occurred INTEGER NOT NULL, environment TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS client_activity_subject_time ON client_activity(subject, occurred DESC, id DESC)
    `);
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
  record(subject: string, kind: ActivityKind, environment: string, occurred = Date.now(), id = randomUUID().replaceAll('-', '')) {
    this.db.prepare('INSERT OR IGNORE INTO client_activity VALUES(?,?,?,?,?)').run(id, subject, kind, occurred, environment);
    this.touch(subject, occurred);
  }
  list(subject: string, before?: ActivityCursor) {
    const cursor = before ?? { occurred: Number.MAX_SAFE_INTEGER, id: '' };
    return this.db.prepare('SELECT id,kind,occurred,environment FROM client_activity WHERE subject=? AND (occurred,id)<(?,?) ORDER BY occurred DESC,id DESC LIMIT 101')
      .all(subject, cursor.occurred, cursor.id) as Activity[];
  }
}
