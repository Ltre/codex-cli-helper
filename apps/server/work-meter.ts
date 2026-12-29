import type { DatabaseSync } from 'node:sqlite';
import type { MilkBilling } from './milk-billing.js';

type EventKind = 'start' | 'queued' | 'sent' | 'commentary' | 'final' | 'finish' | 'release' | 'upload' | 'download';
export type WorkEvent = { seq: number; key: string; owner: string; session: string; turn: string;
  operation: string | null; kind: EventKind; at: number; bytes: number };

export class WorkMeter {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS worker_work_events(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, session TEXT NOT NULL,
      turn TEXT NOT NULL, operation TEXT, kind TEXT NOT NULL, at INTEGER NOT NULL, bytes INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS worker_work_owner ON worker_work_events(owner,seq);
      CREATE INDEX IF NOT EXISTS worker_work_operation ON worker_work_events(owner,operation,kind);`);
  }
  record(owner: string, session: string, turn: string, operation: string | undefined, kind: EventKind, key: string, at = Date.now(), bytes = 0) {
    if (!/^[a-f0-9]{32}$/.test(owner)) return;
    this.db.prepare('INSERT OR IGNORE INTO worker_work_events(key,owner,session,turn,operation,kind,at,bytes) VALUES(?,?,?,?,?,?,?,?)')
      .run(owner + ':' + key, owner, session, turn, operation ?? null, kind, at, bytes);
  }
  didSend(owner: string, operation: string) {
    return this.db.prepare("SELECT turn FROM worker_work_events WHERE owner=? AND operation=? AND kind='sent'").get(owner, operation);
  }
  receipt(owner: string, session: string, operation: string) {
    const sent = this.db.prepare("SELECT turn FROM worker_work_events WHERE owner=? AND session=? AND operation=? AND kind='sent'")
      .get(owner, session, operation);
    if (!sent) return { state: 'missing' };
    const finish = this.db.prepare("SELECT bytes FROM worker_work_events WHERE owner=? AND session=? AND turn=? AND kind='finish'")
      .get(owner, session, sent.turn);
    return { turn: String(sent.turn), state: !finish ? 'running' : finish.bytes === 1 ? 'completed' : 'interrupted' };
  }
  list(owner: string, after: number) {
    return this.db.prepare('SELECT * FROM worker_work_events WHERE owner=? AND seq>? ORDER BY seq LIMIT 300').all(owner, after);
  }
  recover() {
    const abandoned = this.db.prepare(`SELECT q.* FROM worker_work_events q WHERE q.kind='queued' AND NOT EXISTS(
      SELECT 1 FROM worker_work_events r WHERE r.owner=q.owner AND r.operation=q.operation AND r.kind IN ('sent','release'))`).all() as unknown as WorkEvent[];
    for (const row of abandoned) if (row.operation) this.record(row.owner, row.session, '', row.operation, 'release', row.operation + ':release');
    const active = this.db.prepare(`SELECT s.* FROM worker_work_events s WHERE s.kind='start' AND
      NOT EXISTS(SELECT 1 FROM worker_work_events f WHERE f.owner=s.owner AND f.turn=s.turn AND f.kind='finish')`).all() as unknown as WorkEvent[];
    for (const row of active) {
      const at = Number(this.db.prepare('SELECT MAX(at) AS last FROM worker_work_events WHERE owner=? AND turn=?').get(row.owner, row.turn)?.last ?? row.at);
      this.record(row.owner, row.session, row.turn, row.operation ?? undefined, 'finish', row.turn + ':finish', at);
      for (const sent of this.db.prepare("SELECT operation FROM worker_work_events WHERE owner=? AND turn=? AND kind='sent' AND operation IS NOT NULL").all(row.owner, row.turn))
        this.record(row.owner, row.session, row.turn, String(sent.operation), 'release', String(sent.operation) + ':release', at);
    }
  }
}

export class CustomerTasks {
  constructor(private db: DatabaseSync, private billing: MilkBilling) {
    db.exec(`CREATE TABLE IF NOT EXISTS customer_task_events(
      environment TEXT NOT NULL,seq INTEGER NOT NULL,account INTEGER NOT NULL,key TEXT NOT NULL,kind TEXT NOT NULL,
      session TEXT NOT NULL,turn TEXT NOT NULL,at INTEGER NOT NULL,bytes INTEGER NOT NULL,PRIMARY KEY(environment,seq));
      CREATE TABLE IF NOT EXISTS customer_tasks(
      id INTEGER PRIMARY KEY,account INTEGER NOT NULL,environment TEXT NOT NULL,session TEXT NOT NULL,turn TEXT NOT NULL,
      first INTEGER NOT NULL,latest INTEGER,last_finish INTEGER,paid INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS customer_tasks_session ON customer_tasks(environment,session,id);
      CREATE INDEX IF NOT EXISTS customer_tasks_running ON customer_tasks(environment,first) WHERE last_finish IS NULL;
      CREATE INDEX IF NOT EXISTS customer_task_events_stats ON customer_task_events(account,kind,at);
      CREATE TABLE IF NOT EXISTS customer_traffic(
        id TEXT PRIMARY KEY,account INTEGER NOT NULL,environment TEXT NOT NULL,kind TEXT NOT NULL,at INTEGER NOT NULL,bytes INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS customer_traffic_stats ON customer_traffic(account,at);
      CREATE TABLE IF NOT EXISTS web_presence(
        connection TEXT PRIMARY KEY,environment TEXT NOT NULL,uid INTEGER NOT NULL,expires INTEGER NOT NULL,active_until INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS web_presence_uid ON web_presence(uid,expires);
      CREATE TABLE IF NOT EXISTS customer_meter_sources(environment TEXT PRIMARY KEY,account INTEGER NOT NULL,uid INTEGER NOT NULL,since INTEGER NOT NULL);`);
    if (!db.prepare('PRAGMA table_info(customer_meter_sources)').all().some(column => column.name === 'last_seen'))
      db.exec('ALTER TABLE customer_meter_sources ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0');
    if (!db.prepare('PRAGMA table_info(customer_tasks)').all().some(column => column.name === 'slot_source'))
      db.exec('ALTER TABLE customer_tasks ADD COLUMN slot_source TEXT');
  }
  connect(account: number, environment: string, uid: number) {
    const now = Date.now();
    this.db.prepare('INSERT INTO customer_meter_sources VALUES(?,?,?,?,?) ON CONFLICT(environment) DO UPDATE SET last_seen=excluded.last_seen')
      .run(environment, account, uid, now, now);
  }
  sources() {
    return this.db.prepare(`SELECT s.environment,s.account,s.uid,s.since FROM customer_meter_sources s WHERE s.last_seen>=?
      OR EXISTS(SELECT 1 FROM customer_tasks t WHERE t.environment=s.environment AND t.last_finish IS NULL)
      OR EXISTS(SELECT 1 FROM web_presence w WHERE w.environment=s.environment AND w.expires>?)
      OR EXISTS(SELECT 1 FROM paid_slots p WHERE p.environment=s.environment AND p.state IN ('starting','active'))`)
      .all(Date.now() - 120_000, Date.now()) as
      { environment: string; account: number; uid: number; since: number }[];
  }
  presence(connection: string, environment: string, uid: number, active: boolean) {
    const now = Date.now();
    this.db.prepare('DELETE FROM web_presence WHERE expires<=?').run(now);
    this.db.prepare(`INSERT INTO web_presence VALUES(?,?,?,?,?) ON CONFLICT(connection) DO UPDATE SET
      expires=excluded.expires,active_until=max(web_presence.active_until,excluded.active_until)`)
      .run(connection, environment, uid, now + 18_000, active ? now + 6000 : 0);
  }
  removePresence(connection: string) { this.db.prepare('DELETE FROM web_presence WHERE connection=?').run(connection); }
  touch(environment: string) {
    this.db.prepare('UPDATE web_presence SET active_until=? WHERE environment=? AND expires>?').run(Date.now() + 6000, environment, Date.now());
  }
  webStates() {
    const now = Date.now();
    return new Map(this.db.prepare(`SELECT p.uid, MAX(p.active_until>?) OR EXISTS(
      SELECT 1 FROM customer_tasks t WHERE t.environment=p.environment AND t.last_finish IS NULL) AS active
      FROM web_presence p WHERE p.expires>? GROUP BY p.uid`).all(now, now)
      .map(row => [Number(row.uid), row.active ? '运作中' : '闲置中']));
  }
  cursor(environment: string) {
    return Number(this.db.prepare('SELECT max(seq) AS seq FROM customer_task_events WHERE environment=?').get(environment)?.seq ?? 0);
  }
  apply(source: { environment: string; account: number; since: number }, event: WorkEvent, paid: boolean, slotSource?: string) {
    if (event.owner !== source.environment || !Number.isSafeInteger(event.seq) || !Number.isSafeInteger(event.at)) return;
    if (this.db.prepare('SELECT 1 FROM customer_task_events WHERE environment=? AND seq=?').get(source.environment, event.seq)) return;
    if (event.at >= source.since) {
      if (event.operation && (event.kind === 'sent' || event.kind === 'commentary' || event.kind === 'final')) {
        this.billing.chargeMessage(source.account, event.operation, source.environment + ':' + event.key,
          event.kind, event.at);
      } else if (event.kind === 'release' && event.operation) this.billing.release(source.account, event.operation);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare('INSERT OR IGNORE INTO customer_task_events VALUES(?,?,?,?,?,?,?,?,?)')
        .run(source.environment, event.seq, source.account, event.key, event.kind, event.session, event.turn, event.at, event.bytes);
      if (result.changes && event.kind === 'start') {
        const prior = this.db.prepare('SELECT id,last_finish FROM customer_tasks WHERE environment=? AND session=? ORDER BY id DESC LIMIT 1')
          .get(source.environment, event.session);
        if (prior && typeof prior.last_finish === 'number' && event.at - prior.last_finish <= 30_000) {
          this.db.prepare('UPDATE customer_tasks SET turn=?,latest=?,last_finish=NULL,paid=?,slot_source=? WHERE id=?')
            .run(event.turn, event.at, Number(paid), slotSource ?? null, Number(prior.id));
        } else {
          this.db.prepare('INSERT INTO customer_tasks(account,environment,session,turn,first,latest,paid,slot_source) VALUES(?,?,?,?,?,?,?,?)')
            .run(source.account, source.environment, event.session, event.turn, event.at, event.at, Number(paid), slotSource ?? null);
        }
      } else if (result.changes && event.kind === 'finish') {
        this.db.prepare('UPDATE customer_tasks SET last_finish=max(first,?) WHERE environment=? AND session=? AND turn=?')
          .run(event.at, source.environment, event.session, event.turn);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  overview() {
    const now = Date.now(), offset = 8 * 60 * 60_000;
    const today = Math.floor((now + offset) / 86_400_000) * 86_400_000 - offset;
    const accounts = this.db.prepare(`SELECT a.id,a.username,
      COALESCE(t.total,0) AS total, COALESCE(t.duration,0) AS duration, COALESCE(t.today,0) AS today,
      COALESCE(t.todayDuration,0) AS todayDuration, COALESCE(f.up,0) AS upload, COALESCE(f.down,0) AS download,
      COALESCE(f.todayUp,0) AS todayUpload, COALESCE(f.todayDown,0) AS todayDownload
      FROM accounts a LEFT JOIN (
        SELECT account,count(*) total,sum(last_finish-first) duration,sum(first>=?) today,
          sum(CASE WHEN first>=? THEN last_finish-first ELSE 0 END) todayDuration
        FROM customer_tasks WHERE last_finish<=? GROUP BY account
      ) t ON t.account=a.id LEFT JOIN (
        SELECT account,sum(CASE WHEN kind='upload' THEN bytes ELSE 0 END) up,sum(CASE WHEN kind='download' THEN bytes ELSE 0 END) down,
        sum(CASE WHEN kind='upload' AND at>=? THEN bytes ELSE 0 END) todayUp,sum(CASE WHEN kind='download' AND at>=? THEN bytes ELSE 0 END) todayDown
        FROM customer_traffic GROUP BY account
      ) f ON f.account=a.id WHERE a.admin=0 ORDER BY todayDuration DESC,a.username`).all(today, today, now - 30_000, today, today);
    const active = this.db.prepare(`SELECT t.account,t.environment,t.session,t.first,t.latest,t.paid,a.username,
      COALESCE(t.slot_source, CASE WHEN t.paid=1 THEN (SELECT kind FROM paid_slots p
        WHERE p.account_id=t.account AND p.environment=t.environment AND p.session_id=t.session
        AND p.state IN ('starting','active') ORDER BY p.requested DESC LIMIT 1) END) AS slotSource
      FROM customer_tasks t JOIN accounts a ON a.id=t.account WHERE t.last_finish IS NULL ORDER BY t.first`).all();
    return { now, accounts, active };
  }
}
