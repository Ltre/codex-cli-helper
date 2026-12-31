import { DatabaseSync } from 'node:sqlite';
import type { InstanceConfig, LegacySlotMode, Settings, SlotChoice, Template } from './config.js';
import { defaultSettings, savedParameters, savedSettings } from './config.js';

export type State = 'running' | 'closing' | 'suspended' | 'done' | 'partial';
export type TaskState = 'new' | 'ready' | 'starting' | 'running' | 'slot' | 'approve' | 'done' | 'failed' | 'stopped';
export type Batch = {
  id: string; customer: number; environment: string; directory: string; created: number; phase: State; rootReady: boolean;
  cleaned: boolean; scannedAt: number; estimate: number; config: InstanceConfig; error?: string;
  retry?: { id: string; artifacts: string[] };
};
export type Task = {
  id: string; batch: string; number: number; directory: string; title: string; session?: string; workspace?: string;
  phase: TaskState; message: number; operation?: string; paid?: 'reserve' | 'immediate'; route?: LegacySlotMode; nextSlot?: SlotChoice;
  slotChange?: { choice: SlotChoice; operation: string };
  approvalAt?: number; approvals: { message: number; result: string; at: number }[];
  nativeStatus?: string; needsAnswer?: boolean;
  sendingClose?: boolean; closed?: boolean; pausedForCredit?: boolean; hadWork?: boolean; error?: string; finishedAt?: number;
};
export type Artifact = {
  id: string; batch: string; task: string; source: string; version: string; size: number; observed: number;
  state: 'stable' | 'queued' | 'converting' | 'failed' | 'processed' | 'available' | 'missing';
  output?: string; digest?: string; bytes?: number; outputVersion?: string; error?: string; stepError?: string;
  original?: boolean; conversion?: { path: string; digest: string; bytes: number };
  attempts?: number; retryAt?: number; checkPending?: boolean;
};
export type ArtifactReport = Artifact & { received: boolean };
export function artifactPending(item: Artifact) {
  return item.state === 'stable' || item.state === 'queued' || item.state === 'converting' || !!item.checkPending;
}
export function artifactCanRetry(item: Artifact) {
  return item.state !== 'missing' && !artifactPending(item) && (item.state === 'failed' || !!item.original || !!item.stepError);
}
export type Credit = { customer: number; key: string; limit: number; reserve: number; refreshed: number };
export type InstanceNaming = { batch(stamp: string): string; session(directory: string, number: number): { title: string; directory: string } };
const unpack = <T>(row: any): T => JSON.parse(String(row.data));
const hasReceipt = `EXISTS (SELECT 1 FROM delivery_receipts r WHERE r.id=d.id AND r.digest=d.source_version
  AND r.received>coalesce(json_extract(d.data,'$.receiptAfter'),0))`;
function unpackBatch(row: any): Batch {
  const batch = unpack<Batch>(row);
  return { ...batch, config: savedParameters(batch.config) };
}
const stamp = (now: number) => new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Singapore', dateStyle: 'short', timeStyle: 'medium',
}).format(now).replace(/[\s,]+/, '-').replace(/(\d\d)-(\d\d)-(\d\d\d\d)/, '$3$2$1').replace(/^(\d{4})-(\d\d)-(\d\d)/, '$1$2$3').replaceAll(':', '');

export class WorkflowStore {
  readonly db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS templates(customer INTEGER NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(customer,name));
      CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY,customer INTEGER NOT NULL,environment TEXT NOT NULL,
        directory TEXT NOT NULL UNIQUE, created INTEGER NOT NULL, phase TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS batch_customer ON batches(customer,created);
      CREATE TABLE IF NOT EXISTS counters(day TEXT PRIMARY KEY,next INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,batch TEXT NOT NULL REFERENCES batches(id),
        phase TEXT NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS task_batch ON tasks(batch);
      CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY,batch TEXT NOT NULL REFERENCES batches(id), task TEXT NOT NULL REFERENCES tasks(id),
        source TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(task,source));
      CREATE INDEX IF NOT EXISTS artifact_batch ON artifacts(batch);
      CREATE TABLE IF NOT EXISTS step_membership(batch TEXT NOT NULL,step TEXT NOT NULL,artifact TEXT NOT NULL,version TEXT NOT NULL,
        PRIMARY KEY(batch,step,artifact,version));
      CREATE TABLE IF NOT EXISTS deliveries(id TEXT PRIMARY KEY,customer INTEGER NOT NULL,batch TEXT NOT NULL REFERENCES batches(id),
        artifact TEXT NOT NULL REFERENCES artifacts(id),source_version TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS delivery_customer ON deliveries(customer,revision);
      CREATE TABLE IF NOT EXISTS delivery_receipts(id TEXT NOT NULL REFERENCES deliveries(id),receiver TEXT NOT NULL,
        digest TEXT NOT NULL,received INTEGER NOT NULL,PRIMARY KEY(id,receiver));
      CREATE TABLE IF NOT EXISTS credit_leases(customer INTEGER PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS revision(value INTEGER NOT NULL);
      INSERT INTO revision SELECT 0 WHERE NOT EXISTS(SELECT 1 FROM revision);`);
  }
  transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  settings(): Settings {
    const row = this.db.prepare('SELECT data FROM settings WHERE id=1').get();
    return row ? savedSettings(unpack(row)) : defaultSettings;
  }
  configure(value: Settings) {
    this.db.prepare('INSERT INTO settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(JSON.stringify(value));
  }
  templates(customer: number) {
    return this.db.prepare('SELECT name FROM templates WHERE customer=? ORDER BY name').all(customer).map(row => String(row.name));
  }
  template(customer: number, name: string): Template | undefined {
    const row = this.db.prepare('SELECT data FROM templates WHERE customer=? AND name=?').get(customer, name);
    return row && unpack<Template>(row);
  }
  saveTemplate(customer: number, name: string, config: Template) {
    return this.db.prepare('INSERT OR IGNORE INTO templates VALUES(?,?,?)').run(customer, name, JSON.stringify(config)).changes === 1;
  }
  updateTemplate(customer: number, previous: string, name: string, config: Template) {
    return this.db.prepare('UPDATE OR IGNORE templates SET name=?,data=? WHERE customer=? AND name=?')
      .run(name, JSON.stringify(config), customer, previous).changes === 1;
  }
  approvals(customer: number) {
    const now = Date.now();
    return this.db.prepare(`SELECT b.id AS batch, b.directory, t.data, b.data AS config
      FROM batches b JOIN tasks t ON t.batch=b.id AND t.phase='approve'
      WHERE b.customer=? AND b.phase='running' ORDER BY b.created,t.rowid`).all(customer).map(row => {
      const task = unpack<Task>(row);
      const instance: Batch = JSON.parse(String(row.config));
      const minutes = instance.config.messages[task.message - 1]?.gate?.timeoutMinutes;
      return { batch: String(row.batch), directory: String(row.directory), task: task.id, number: task.number, message: task.message,
        requestedAt: task.approvalAt, expiresAt: minutes && task.approvalAt ? task.approvalAt + minutes * 60_000 : undefined };
    }).filter(row => row.expiresAt === undefined || row.expiresAt > now);
  }
  active(customer?: number): Batch[] {
    return this.db.prepare("SELECT data FROM batches WHERE phase IN ('running','closing') AND (? IS NULL OR customer=?) ORDER BY created")
      .all(customer ?? null, customer ?? null).map(unpackBatch);
  }
  questions(customer: number) {
    return this.db.prepare(`SELECT t.data, b.data AS instance
      FROM batches b JOIN tasks t ON t.batch=b.id AND t.phase='running'
      WHERE b.customer=? AND b.phase IN ('running','closing') ORDER BY b.created,t.rowid`).all(customer).flatMap(row => {
      const task = unpack<Task>(row);
      const instance: Batch = JSON.parse(String(row.instance));
      return task.session && (task.needsAnswer ?? task.nativeStatus === '等待回答 Codex 提问')
        ? [{ task: task.id, session: task.session, number: task.number, directory: instance.directory, environment: instance.environment }]
        : [];
    });
  }
  batch(customer: number, id: string): Batch | undefined {
    const row = this.db.prepare('SELECT data FROM batches WHERE customer=? AND id=?').get(customer, id);
    return row && unpackBatch(row);
  }
  batches(customer: number) {
    return this.db.prepare('SELECT data FROM batches WHERE customer=? ORDER BY created DESC LIMIT 150').all(customer).map(unpackBatch);
  }
  saveBatch(value: Batch) {
    this.db.prepare('UPDATE batches SET phase=?,data=? WHERE id=?').run(value.phase, JSON.stringify(value), value.id);
  }
  allocate(batch: Omit<Batch, 'directory'>, tasks: string[], used: Set<string>, credit: Credit | undefined, naming: InstanceNaming) {
    const insert = this.db.prepare('INSERT OR IGNORE INTO batches VALUES(?,?,?,?,?,?,?)');
    const allocateNumber = this.db.prepare('INSERT INTO counters VALUES(?,2) ON CONFLICT(day) DO UPDATE SET next=next+1 RETURNING next-1 AS number');
    let timestamp = batch.created;
    for (;;) {
      const directory = naming.batch(stamp(timestamp));
      const value: Batch = { ...batch, directory };
      if (!used.has(directory) && insert.run(value.id, value.customer, value.environment, directory, value.created, value.phase, JSON.stringify(value)).changes) {
        const write = this.db.prepare('INSERT INTO tasks VALUES(?,?,?,?)');
        for (const id of tasks) {
          const number = Number(allocateNumber.get(stamp(batch.created).slice(0, 8))!.number);
          const task: Task = { id, batch: value.id, number, ...naming.session(directory, number),
            phase: 'new', message: 0, approvals: [] };
          write.run(id, value.id, task.phase, JSON.stringify(task));
        }
        if (credit) this.saveCredit(credit);
        return value;
      }
      timestamp += 1000;
    }
  }
  tasks(batch: string) { return this.db.prepare('SELECT data FROM tasks WHERE batch=? ORDER BY rowid').all(batch).map(unpack<Task>); }
  processing() {
    return Number(this.db.prepare("SELECT count(*) AS n FROM tasks WHERE phase IN ('starting','running','slot')").get()!.n);
  }
  saveTask(task: Task) { this.db.prepare('UPDATE tasks SET phase=?,data=? WHERE id=?').run(task.phase, JSON.stringify(task), task.id); }
  artifacts(batch: string) { return this.db.prepare('SELECT data FROM artifacts WHERE batch=? ORDER BY rowid').all(batch).map(unpack<Artifact>); }
  artifactReports(batch: Batch): ArtifactReport[] {
    const rows = this.db.prepare(`SELECT a.data, a.state='available' AND EXISTS (
      SELECT 1 FROM deliveries d WHERE d.id=a.id AND d.artifact=a.id AND d.batch=a.batch AND d.customer=?
        AND d.source_version=json_extract(a.data,'$.digest') AND json_extract(d.data,'$.state')='available'
        AND json_extract(d.data,'$.version')=json_extract(a.data,'$.outputVersion')
        AND json_extract(d.data,'$.path')=json_extract(a.data,'$.output') AND ${hasReceipt}
    ) AS received FROM artifacts a WHERE a.batch=? ORDER BY a.rowid`).all(batch.customer, batch.id);
    return rows.map(row => ({ ...unpack<Artifact>(row), received: Boolean(row.received) }));
  }
  artifact(id: string) {
    const row = this.db.prepare('SELECT data FROM artifacts WHERE id=?').get(id);
    return row && unpack<Artifact>(row);
  }
  saveArtifact(value: Artifact) {
    this.db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,data=excluded.data')
      .run(value.id, value.batch, value.task, value.source, value.state, JSON.stringify(value));
  }
  members(batch: string) {
    return this.db.prepare('SELECT step,artifact,version FROM step_membership WHERE batch=?').all(batch) as { step: string; artifact: string; version: string }[];
  }
  markStep(batch: string, step: string, item: string, version: string) {
    this.db.prepare('INSERT OR IGNORE INTO step_membership VALUES(?,?,?,?)').run(batch, step, item, version);
  }
  deliveries(customer: number, after: number) {
    return this.db.prepare('SELECT id,revision,data FROM deliveries WHERE customer=? AND revision>? ORDER BY revision LIMIT 300')
      .all(customer, after).map(row => ({ id: String(row.id), cursor: Number(row.revision), ...unpack<Omit<Delivery, 'id'>>(row) }));
  }
  delivery(customer: number, id: string): Delivery | undefined {
    const row = this.db.prepare('SELECT data FROM deliveries WHERE customer=? AND id=?').get(customer, id);
    return row && unpack<Delivery>(row);
  }
  saveDelivery(value: Delivery, customer: number) {
    // A reissued delivery may contain the same bytes at a different path or version.
    const prior = this.db.prepare('SELECT max(received) AS at FROM delivery_receipts WHERE id=? AND digest=?').get(value.id, value.digest);
    const receiptAfter = prior?.at == null ? undefined : Number(prior.at);
    const revision = Number(this.db.prepare('UPDATE revision SET value=value+1 RETURNING value').get()!.value);
    this.db.prepare(`INSERT INTO deliveries VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      revision=excluded.revision,source_version=excluded.source_version,data=excluded.data`)
      .run(value.id, customer, value.batch, value.id, value.digest, revision, JSON.stringify({ ...value, receiptAfter }));
  }
  acknowledge(item: Delivery, receiver: string) {
    const received = Math.max(Date.now(), (item.receiptAfter ?? 0) + 1);
    this.db.prepare(`INSERT INTO delivery_receipts VALUES(?,?,?,?) ON CONFLICT(id,receiver) DO UPDATE SET digest=excluded.digest,received=excluded.received`)
      .run(item.id, receiver, item.digest, received);
  }
  received(id: string, digest: string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM deliveries d WHERE d.id=? AND d.source_version=? AND ${hasReceipt}`).get(id, digest));
  }
  credits() { return this.db.prepare('SELECT data FROM credit_leases').all().map(unpack<Credit>); }
  credit(customer: number): Credit | undefined { const row = this.db.prepare('SELECT data FROM credit_leases WHERE customer=?').get(customer); return row && unpack<Credit>(row); }
  saveCredit(value: Credit) {
    this.db.prepare('INSERT INTO credit_leases VALUES(?,?) ON CONFLICT(customer) DO UPDATE SET data=excluded.data')
      .run(value.customer, JSON.stringify(value));
  }
  releaseCredit(customer: number) { this.db.prepare('DELETE FROM credit_leases WHERE customer=?').run(customer); }
  scanCandidates(queuedOnly = false) {
    return this.db.prepare(`SELECT data FROM batches WHERE phase IN ('done','partial') AND json_extract(data,'$.cleaned')=0
      AND (?=0 OR EXISTS (SELECT 1 FROM artifacts a WHERE a.batch=batches.id AND
        (a.state IN ('stable','queued','converting') OR json_extract(a.data,'$.checkPending')=1)))`)
      .all(Number(queuedOnly)).map(unpackBatch);
  }
}
export type Delivery = {
  id: string; batch: string; environment: string; session: string; directory: string; path: string;
  bytes: number; digest: string; version: string; state: 'available' | 'missing'; original?: boolean; receiptAfter?: number;
};
