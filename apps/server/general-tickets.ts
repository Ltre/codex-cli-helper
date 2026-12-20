import type { DatabaseSync } from 'node:sqlite';
import { generalTicketTextLimit, generalTicketTitles, type GeneralTicket } from '../../packages/general-tickets.js';
import { requireValue } from './common.js';
import { sendTelegramNotice, telegramDestination } from './telegram-notice.js';

const ticketId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const pageSize = 30;
const fields = 'id,kind,account,username,reason,status,created,handled,note,notified';

export class GeneralTickets {
  private sending?: Promise<void>;

  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS general_tickets(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, account INTEGER NOT NULL, username TEXT NOT NULL,
      reason TEXT NOT NULL, created INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      handled INTEGER, note TEXT NOT NULL DEFAULT '', notified INTEGER NOT NULL DEFAULT 0,
      notify_after INTEGER NOT NULL DEFAULT 0, notify_attempt INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS general_ticket_time ON general_tickets(created DESC,id DESC);
      CREATE INDEX IF NOT EXISTS general_ticket_notify ON general_tickets(notified,notify_after,created,id);`);
  }

  submit(account: number, username: string, kind: GeneralTicket['kind'], input: unknown) {
    const { id, reason } = (input ?? {}) as { id?: unknown; reason?: unknown };
    requireValue(typeof id === 'string' && ticketId.test(id), '无效的工单编号');
    requireValue(typeof reason === 'string' && reason.length <= generalTicketTextLimit && reason.trim(), '请填写 1～1000 字的申请理由');
    const text = reason.trim();
    this.db.prepare('INSERT INTO general_tickets(id,kind,account,username,reason,created) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(id, kind, account, username, text, Date.now());
    const ticket = this.detail(id);
    requireValue(ticket.account === account && ticket.kind === kind && ticket.reason === text, '工单编号已使用', 409);
    return { id: ticket.id, status: ticket.status };
  }

  list(requested: unknown) {
    const page = requested === undefined ? 1 : Number(requested);
    requireValue(Number.isSafeInteger(page) && page >= 1, '无效的工单页码');
    const total = Number(this.db.prepare('SELECT count(*) AS total FROM general_tickets').get()!.total);
    const current = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
    const rows = this.db.prepare('SELECT ' + fields + ' FROM general_tickets ORDER BY created DESC,id DESC LIMIT ? OFFSET ?')
      .all(pageSize, (current - 1) * pageSize) as unknown as GeneralTicket[];
    return { rows, total, size: pageSize, page: current };
  }

  detail(id: string) {
    const result = this.db.prepare('SELECT ' + fields + ' FROM general_tickets WHERE id=?').get(id) as unknown as GeneralTicket | undefined;
    requireValue(result, '工单不存在', 404);
    return result;
  }

  resolve(id: string, status: unknown, note: unknown) {
    requireValue((status === 'processed' || status === 'returned') && typeof note === 'string' && note.length <= generalTicketTextLimit,
      '请选择有效的处理结果，备注限 1000 字');
    const text = note.trim();
    const saved = this.db.prepare("UPDATE general_tickets SET status=?,note=?,handled=? WHERE id=? AND status='pending'")
      .run(status, text, Date.now(), id);
    const ticket = this.detail(id);
    requireValue(saved.changes === 1 || (ticket.status === status && ticket.note === text), '工单状态已更新，请刷新后核对', 409);
    return ticket;
  }

  notify() {
    return this.sending ??= this.sendNext().finally(() => { this.sending = undefined; });
  }

  async close() { await this.sending?.catch(() => {}); }

  private async sendNext() {
    const config = telegramDestination(this.db);
    if (!config) return;
    const row = this.db.prepare('SELECT ' + fields + ',notify_attempt FROM general_tickets WHERE notified=0 AND notify_after<=? ORDER BY notify_after,created,id LIMIT 1')
      .get(Date.now()) as unknown as (GeneralTicket & { notify_attempt: number }) | undefined;
    if (!row) return;
    try {
      await sendTelegramNotice(config.bot, 'sendMessage', {
        chat_id: config.chat,
        text: ['新通用工单 ' + row.id, '类型 ' + generalTicketTitles[row.kind], '客户 ' + row.username, '申请理由', row.reason].join('\n'),
        link_preview_options: { is_disabled: true },
      });
      this.db.prepare('UPDATE general_tickets SET notified=1 WHERE id=?').run(row.id);
    } catch {
      const delay = Math.min(3_600_000, 30_000 * 2 ** Math.min(8, row.notify_attempt));
      this.db.prepare('UPDATE general_tickets SET notify_attempt=notify_attempt+1,notify_after=? WHERE id=?').run(Date.now() + delay, row.id);
    }
  }
}
