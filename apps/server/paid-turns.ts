import type { DatabaseSync } from 'node:sqlite';
import { requireValue } from './common.js';

type PaidTurn = { id: string; owner: string; session: string; body: string; state: 'ready' | 'starting' | 'active' | 'failed';
  turn: string | null; failure: string | null };
export class PaidTurns {
  private starting = new Set<string>();
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS paid_turns(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, session TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL,
      turn TEXT, failure TEXT, touched INTEGER NOT NULL);`);
    db.exec("UPDATE paid_turns SET state='failed',body='',failure='运行环境重启，未确认启动。' WHERE state='starting'");
  }
  private get(owner: string, id: string) {
    const row = this.db.prepare('SELECT * FROM paid_turns WHERE id=? AND owner=?').get(id, owner) as PaidTurn | undefined;
    requireValue(row, '预约消息不存在', 404);
    return row;
  }
  prepare(owner: string, id: string, session: string, body: unknown) {
    const message = JSON.stringify(body);
    requireValue(message.length <= 128 * 1024, '预约消息过长');
    const existing = this.db.prepare('SELECT owner,session,body,state FROM paid_turns WHERE id=?').get(id);
    requireValue(!existing || existing.owner === owner && existing.session === session && (existing.state !== 'ready' || existing.body === message),
      '预约消息已改变', 409);
    if (!existing) this.db.prepare("INSERT INTO paid_turns VALUES(?,?,?,?,'ready',NULL,NULL,?)").run(id, owner, session, message, Date.now());
    return { ok: true };
  }
  status(owner: string, id: string, live: (session: string, turn: string) => boolean) {
    const row = this.get(owner, id);
    if (row.state === 'active') return { state: row.turn && live(row.session, row.turn) ? 'active' : 'done', accepted: true };
    return { state: row.state, failure: row.failure ?? undefined };
  }
  async start(owner: string, id: string, send: (session: string, body: any) => Promise<any>, live: (session: string, turn: string) => boolean) {
    const row = this.get(owner, id);
    if (row.state !== 'ready' || this.starting.has(id)) return this.status(owner, id, live);
    this.starting.add(id);
    this.db.prepare("UPDATE paid_turns SET state='starting',touched=? WHERE id=?").run(Date.now(), id);
    try {
      const result = await send(row.session, JSON.parse(row.body));
      requireValue(result.accepted && typeof result.state?.turnId === 'string', 'Codex 尚未确认启动', 502);
      this.db.prepare("UPDATE paid_turns SET state='active',body='',turn=?,touched=? WHERE id=?").run(result.state.turnId, Date.now(), id);
    } catch (error) {
      this.db.prepare("UPDATE paid_turns SET state='failed',body='',failure=?,touched=? WHERE id=?")
        .run(error instanceof Error ? error.message.slice(0, 240) : '无法启动预约任务', Date.now(), id);
    } finally { this.starting.delete(id); }
    return this.status(owner, id, live);
  }
}
