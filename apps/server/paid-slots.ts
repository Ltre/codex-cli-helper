import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { AppError, requireValue } from './common.js';
import type { MilkBilling } from './milk-billing.js';

export type PaidSlotKind = 'reserve' | 'immediate';
type SlotState = 'waiting' | 'starting' | 'active' | 'done' | 'failed' | 'cancelled';
export type PaidSlot = { id: string; account_id: number; environment: string; uid: number; session_id: string;
  kind: PaidSlotKind; state: SlotState; requested: number; started: number | null; failure: string | null };
type WorkerState = { state: 'ready' | 'starting' | 'active' | 'done' | 'failed'; accepted?: boolean; failure?: string };
export const paidSlotPrice = { reserve: 2, immediate: 80 };
export const isPaidOperation = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
export function paidMessageOperation(id: string) {
  const hash = createHash('sha256').update('paid-message:' + id).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-');
}

export class PaidSlots {
  private checking = new Set<string>();
  constructor(private db: DatabaseSync, private billing: MilkBilling,
    private run: (slot: PaidSlot, start: boolean) => Promise<WorkerState>, private available: (slot: PaidSlot) => boolean) {
    db.exec(`CREATE TABLE IF NOT EXISTS paid_slots(
       id TEXT PRIMARY KEY, account_id INTEGER NOT NULL, environment TEXT NOT NULL, uid INTEGER NOT NULL,
       session_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL,
       requested INTEGER NOT NULL, started INTEGER, failure TEXT);
       CREATE UNIQUE INDEX IF NOT EXISTS paid_slot_session ON paid_slots(account_id,environment,session_id) WHERE state IN ('waiting','starting','active');
       CREATE INDEX IF NOT EXISTS paid_slot_state ON paid_slots(state,requested);
       CREATE INDEX IF NOT EXISTS paid_slot_history ON paid_slots(account_id,environment,session_id,requested DESC);`);
  }
  private row(id: string) {
    return this.db.prepare('SELECT * FROM paid_slots WHERE id=?').get(id) as PaidSlot | undefined;
  }
  list(account: number, environment: string, session: string) {
    return this.db.prepare('SELECT id,kind,state,requested,started,failure FROM paid_slots WHERE account_id=? AND environment=? AND session_id=? ORDER BY requested DESC LIMIT 1')
      .get(account, environment, session);
  }
  publicUsage() {
    const { override, automatic } = this.billing.reserveSlotCap();
    const count = (states: string[]) => Number(this.db.prepare(`SELECT count(*) AS total FROM paid_slots WHERE kind='reserve' AND state IN (${states.map(() => '?').join(',')})`)
      .get(...states)?.total ?? 0);
    return { capacity: override ?? automatic, occupied: count(['starting', 'active']), waiting: count(['waiting']) };
  }
  source(account: number, environment: string, session: string, operation: string | undefined) {
    if (!operation) return;
    const rows = this.db.prepare(`SELECT id,kind FROM paid_slots WHERE account_id=? AND environment=? AND session_id=?
      ORDER BY requested DESC LIMIT 16`).all(account, environment, session);
    return rows.find(row => paidMessageOperation(String(row.id)) === operation)?.kind as 'reserve' | 'immediate' | undefined;
  }
  submit(slot: Pick<PaidSlot, 'id' | 'account_id' | 'environment' | 'uid' | 'session_id' | 'kind'>) {
    const existing = this.row(slot.id);
    if (existing) {
      requireValue(existing.account_id === slot.account_id && existing.environment === slot.environment &&
        existing.session_id === slot.session_id && existing.kind === slot.kind, '预约标识已被使用', 409);
      return existing;
    }
    this.billing.holdPaidTurn(slot.account_id, slot.id, paidMessageOperation(slot.id), 'paid_slot_' + slot.kind, this.billing.prices().prices[slot.kind], () => {
      requireValue(!this.db.prepare("SELECT 1 FROM paid_slots WHERE account_id=? AND environment=? AND session_id=? AND state IN ('waiting','starting','active')")
        .get(slot.account_id, slot.environment, slot.session_id), '该会话已有预约或临时任务', 409);
      this.db.prepare('INSERT INTO paid_slots VALUES(?,?,?,?,?,?,?, ?,NULL,NULL)')
        .run(slot.id, slot.account_id, slot.environment, slot.uid, slot.session_id, slot.kind, 'waiting', Date.now());
    });
    return this.row(slot.id)!;
  }
  cancel(account: number, environment: string, session: string, id: string) {
    const slot = this.row(id);
    requireValue(slot && slot.account_id === account && slot.environment === environment && slot.session_id === session, '预约不存在', 404);
    requireValue(slot.state === 'waiting', '任务已经分配，请从会话停止任务', 409);
    this.release(slot, 'cancelled');
  }
  private release(slot: PaidSlot, state: 'failed' | 'cancelled', failure?: string) {
    this.billing.release(slot.account_id, paidMessageOperation(slot.id));
    this.billing.release(slot.account_id, slot.id, () => this.transition(slot.id, state, failure));
  }
  private transition(id: string, state: SlotState, failure?: string) {
    this.db.prepare("UPDATE paid_slots SET state=?, failure=?, started=CASE WHEN ?='active' THEN COALESCE(started,?) ELSE started END WHERE id=?")
      .run(state, failure ?? null, state, Date.now(), id);
  }
  async tick() {
    const rows = this.db.prepare("SELECT * FROM paid_slots WHERE state IN ('waiting','starting','active') ORDER BY requested,id").all() as unknown as PaidSlot[];
    const usage = this.publicUsage();
    let free = usage.capacity - usage.occupied;
    const poll: Promise<void>[] = [];
    for (const slot of rows) {
      if (this.checking.has(slot.id)) continue;
      if (slot.state === 'waiting') {
        if (!this.available(slot)) {
          this.release(slot, 'failed', '账号或运行环境不可用');
          continue;
        }
        if (slot.kind === 'reserve' && free <= 0) continue;
        if (slot.kind === 'reserve') free--;
        this.transition(slot.id, 'starting');
        slot.state = 'starting';
      }
      this.checking.add(slot.id);
      poll.push(this.poll(slot).finally(() => this.checking.delete(slot.id)));
    }
    await Promise.all(poll);
  }
  private async poll(slot: PaidSlot) {
    try {
      if (slot.state === 'starting' && !this.available(slot)) {
        const state = await this.run(slot, false);
        if (state.state === 'ready') {
          this.release(slot, 'failed', '账号或运行环境不可用');
          return;
        }
      }
      const result = await this.run(slot, slot.state === 'starting' && this.available(slot));
      if (result.accepted) {
        const target = result.state === 'done' || result.state === 'failed' ? result.state : 'active';
        if (slot.state === 'starting') this.billing.settle(slot.account_id, slot.id, this.billing.holdAmount(slot.id) ?? paidSlotPrice[slot.kind],
          () => this.transition(slot.id, target, result.failure));
        else if (target !== 'active') this.transition(slot.id, target, result.failure);
      } else if (result.state === 'failed') {
        this.release(slot, 'failed', result.failure);
      }
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 404 && slot.state === 'starting')
        this.release(slot, 'failed', '预约消息不可用');
      // Preserve the reservation when a transport error leaves the Worker result unknown.
    }
  }
}
