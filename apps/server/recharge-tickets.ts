import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { AppError, requireValue } from './common.js';
import { rechargeCatalog } from './milk-billing.js';
import { runtimeSlotFees as slotPrices, type RuntimeSlots } from './runtime-slots.js';

const maxImage = 2 * 1024 ** 2;
const maxImages = 4;
export const milkPerYuan = rechargeCatalog.recharge[0][1] / rechargeCatalog.recharge[0][0];
const slotYuanPrices = slotPrices.map(price => price / milkPerYuan);
const keyCheck = /^[a-f0-9-]{36}$/;

async function picture(value: unknown) {
  requireValue(typeof value === 'string' && value.length <= Math.ceil(maxImage / 3) * 4 &&
    /^[a-zA-Z0-9+/]+={0,2}$/.test(value), '请上传不超过 2 MB 的截图');
  try {
    const image = sharp(Buffer.from(value, 'base64'), { limitInputPixels: 16_000_000, failOn: 'error' });
    const metadata = await image.metadata();
    requireValue(['png', 'jpeg', 'webp'].includes(metadata.format ?? ''), '仅支持 PNG、JPEG 或 WebP 图片');
    return 'data:image/webp;base64,' + (await image.resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 88 }).toBuffer()).toString('base64');
  } catch { throw new AppError(400, '图片无法读取，请使用 PNG、JPEG 或 WebP'); }
}

export class RechargeTickets {
  private sending = false;
  constructor(private db: DatabaseSync, private runtime: RuntimeSlots) {
    db.exec(`CREATE TABLE IF NOT EXISTS recharge_operations(
      id INTEGER PRIMARY KEY CHECK(id=1), qr TEXT, bot TEXT, chat TEXT);
      INSERT OR IGNORE INTO recharge_operations(id) VALUES(1);
      CREATE TABLE IF NOT EXISTS recharge_tickets(
        id TEXT PRIMARY KEY, account INTEGER NOT NULL, username TEXT NOT NULL, created INTEGER NOT NULL,
        items TEXT NOT NULL, yuan INTEGER NOT NULL, note TEXT NOT NULL, proof TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', handling TEXT NOT NULL DEFAULT '',
        notified INTEGER NOT NULL DEFAULT 0, notify_after INTEGER NOT NULL DEFAULT 0, notify_attempt INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS recharge_ticket_time ON recharge_tickets(created DESC);
      CREATE INDEX IF NOT EXISTS recharge_ticket_notify ON recharge_tickets(notified,notify_after);`);
  }
  publicConfig() {
    const row = this.db.prepare('SELECT qr FROM recharge_operations WHERE id=1').get()!;
    return { qr: row.qr, ...rechargeCatalog, slotPrices, slotYuanPrices };
  }
  adminConfig() {
    const row = this.db.prepare('SELECT qr,bot,chat FROM recharge_operations WHERE id=1').get()!;
    return { qr: row.qr, chat: row.chat, telegramConfigured: !!row.bot };
  }
  async configure(body: { qr?: unknown; bot?: unknown; chat?: unknown }) {
    const qr = body.qr === undefined || body.qr === null ? body.qr : await picture(body.qr);
    requireValue(body.bot === undefined || body.bot === null || typeof body.bot === 'string' && /^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(body.bot), 'Bot API Token 格式无效');
    requireValue(body.chat === undefined || body.chat === null || typeof body.chat === 'string' && /^-?\d{4,20}$/.test(body.chat), 'Chat ID 必须为数字');
    if (qr !== undefined) this.db.prepare('UPDATE recharge_operations SET qr=? WHERE id=1').run(qr);
    if (body.bot !== undefined) this.db.prepare('UPDATE recharge_operations SET bot=? WHERE id=1').run(body.bot);
    if (body.chat !== undefined) this.db.prepare('UPDATE recharge_operations SET chat=? WHERE id=1').run(body.chat);
    return this.adminConfig();
  }
  async submit(account: number, username: string, body: any) {
    requireValue(typeof body?.id === 'string' && keyCheck.test(body.id) && typeof body.note === 'string' && body.note.length <= 1500 &&
      Array.isArray(body.proof) && body.proof.length >= 1 && body.proof.length <= maxImages, '请附 1～4 张支付截图，备注不超过 1500 字');
    const { monthly, months, slots, slotMonths, exchange } = body;
    requireValue((monthly || slots || exchange) && (monthly === 0 || rechargeCatalog.monthly.some(([price]) => price === monthly)) &&
      (exchange === 0 || rechargeCatalog.recharge.some(([price]) => price === exchange)) &&
      [0, 1, 2, 3].includes(slots) && Number.isInteger(months) && months >= 1 && months <= 1200 &&
      Number.isInteger(slotMonths) && slotMonths >= 1 && slotMonths <= 1200, '请选择有效的充值档位或槽位数');
    requireValue(this.publicConfig().qr, '该功能未开放', 409);
    const prior = this.db.prepare('SELECT account,items,yuan,note FROM recharge_tickets WHERE id=?').get(body.id);
    if (prior) {
      const old = JSON.parse(String(prior.items));
      requireValue(prior.account === account && old.monthly === monthly && old.months === months && old.slots === slots &&
        old.slotMonths === slotMonths && old.exchange === exchange && prior.note === body.note.trim(), '充值工单标识已被使用', 409);
      return { id: body.id, yuan: prior.yuan };
    }
    const slotQuote = slots ? this.runtime.quote(account, slots, slotMonths) : undefined;
    const slotMilk = slotQuote?.total ?? 0, slotYuan = slotMilk / milkPerYuan, monthlyYuan = monthly * months;
    requireValue(!slots || slotYuan > 0 && slotYuan === body.expectedSlotYuan, '槽位报价已变化，请重新核对所需金额', 409);
    const exchangeMilk = rechargeCatalog.recharge.find(([price]) => price === exchange)?.[1] ?? 0;
    const yuan = monthlyYuan + slotYuan + exchange;
    const items = JSON.stringify({ monthly, months, monthlyYuan, slots, slotMonths, slotYuan, exchange, exchangeMilk, slotMilk });
    const proof = await Promise.all(body.proof.map(picture));
    requireValue(this.publicConfig().qr, '该功能未开放', 409);
    requireValue(!slots || this.runtime.quote(account, slots, slotMonths).total === slotMilk, '槽位报价已变化，请重新核对所需金额', 409);
    try {
      this.db.prepare('INSERT INTO recharge_tickets(id,account,username,created,items,yuan,note,proof) VALUES(?,?,?,?,?,?,?,?)')
        .run(body.id, account, username, Date.now(), items, yuan, body.note.trim(), JSON.stringify(proof));
    } catch (error) {
      const existing = this.db.prepare('SELECT account,items,note FROM recharge_tickets WHERE id=?').get(body.id);
      if (!existing || existing.account !== account || existing.items !== items || existing.note !== body.note.trim()) throw error;
    }
    return { id: body.id, yuan };
  }
  list() { return this.db.prepare('SELECT id,username,created,yuan,status,notified FROM recharge_tickets ORDER BY created DESC,id DESC LIMIT 150').all(); }
  detail(id: string) {
    const row = this.db.prepare('SELECT id,username,created,items,yuan,note,proof,status,handling,notified FROM recharge_tickets WHERE id=?').get(id);
    requireValue(row, '充值工单不存在', 404);
    const runtimeFulfilled = !!this.db.prepare('SELECT 1 FROM runtime_slot_transactions WHERE operation=?').get(id);
    return { ...row, status: String(row.status), runtimeFulfilled, items: JSON.parse(String(row.items)), proof: JSON.parse(String(row.proof)) as string[] };
  }
  runtimeOrder(id: string) {
    const row = this.db.prepare('SELECT account,items,status FROM recharge_tickets WHERE id=?').get(id);
    requireValue(row && row.status === 'pending', '只能代办待处理工单', 409);
    const items = JSON.parse(String(row.items));
    requireValue(items.slots, '该工单没有申请租用运行环境槽位', 409);
    return { account: Number(row.account), slots: Number(items.slots), months: Number(items.slotMonths) };
  }
  resolve(id: string, status: unknown, note: unknown) {
    requireValue((status === 'processed' || status === 'returned') && typeof note === 'string' && note.length <= 1500, '请输入有效的处理状态及备注');
    if (status === 'returned') requireValue(!this.db.prepare('SELECT 1 FROM runtime_slot_transactions WHERE operation=?').get(id),
      '该工单已完成槽位租用，请先在线下核对退款及已开通权益', 409);
    requireValue(this.db.prepare("UPDATE recharge_tickets SET status=?,handling=? WHERE id=? AND status='pending'")
      .run(status, note.trim(), id).changes === 1, '充值工单已处理或不存在', 409);
    return this.detail(id);
  }
  async notify() {
    if (this.sending) return;
    const config = this.db.prepare('SELECT bot,chat FROM recharge_operations WHERE id=1').get();
    if (!config?.bot || !config.chat) return;
    const row = this.db.prepare('SELECT id,username,yuan,notify_attempt FROM recharge_tickets WHERE notified=0 AND notify_after<=? ORDER BY created LIMIT 1').get(Date.now());
    if (!row) return;
    this.sending = true;
    try {
      const response = await fetch('https://api.telegram.org/bot' + config.bot + '/sendMessage', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000), headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: config.chat, text: `新充值工单 ${row.id}\n客户 ${row.username}\n申报现金 ${row.yuan} 元\n请到管理后台核对支付凭证。` }),
      });
      const result: any = await response.json();
      if (!response.ok || result.ok !== true) throw new Error('Telegram notification failed');
      this.db.prepare('UPDATE recharge_tickets SET notified=1 WHERE id=?').run(row.id);
    } catch {
      const delay = Math.min(3_600_000, 30_000 * 2 ** Math.min(8, Number(row.notify_attempt)));
      this.db.prepare('UPDATE recharge_tickets SET notify_attempt=notify_attempt+1,notify_after=? WHERE id=?').run(Date.now() + delay, row.id);
    } finally { this.sending = false; }
  }
}
