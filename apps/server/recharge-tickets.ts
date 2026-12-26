import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { pendingRechargeProjects } from '../../packages/recharge-projects.js';
import { AppError, requireValue } from './common.js';
import { rechargeCatalog, taskRentalPrice, type MilkBilling } from './milk-billing.js';
import { runtimeSlotFees as slotPrices, type RuntimeSlots } from './runtime-slots.js';
import type { TaskSlots } from './task-slots.js';
import { sendTelegramNotice, telegramDestination } from './telegram-notice.js';

const maxImage = 2 * 1024 ** 2;
const maxImages = 4;
export const milkPerYuan = rechargeCatalog.recharge[0][1] / rechargeCatalog.recharge[0][0];
const slotYuanPrices = slotPrices.map(price => price / milkPerYuan);
const keyCheck = /^[a-f0-9-]{36}$/;
type RentalQuote = ReturnType<RuntimeSlots['quote']>;

function noticeLines(items: any) {
  const lines: string[] = [];
  if (items.monthly) lines.push(`基础月费 ${items.monthlyYuan} 元 · ${items.monthly} 元/月 × ${items.months} 个月`);
  if (items.exchange) lines.push(`奶粉兑换 ${items.exchange} 元（${items.exchangeMilk}g）`);
  if (items.taskSlots) lines.push(`并行任务槽位租用 ${items.taskYuan} 元 · ${items.taskSlots} 个 × ${items.taskMonths} 个月`);
  if (items.slots) {
    lines.push(`运行环境槽位租用 ${items.slotYuan} 元 · ${items.slots} 个 · 新增租期 ${items.slotMonths} 个月`);
    const quote = items.slotQuote as RentalQuote | undefined;
    if (quote) {
      let added = 0, supplement = 0, refund = 0;
      for (const row of quote.details) {
        const period = new Date(row.starts + 8 * 3600_000).toISOString().slice(0, 7);
        const action = !row.before ? (quote.currentSlots ? '续租' : '新增') : row.before < row.slots ? '升级' : row.before > row.slots ? '降级' : '已付';
        const change = row.amount === 0 ? '差额 0 元' : `${row.amount < 0 ? '退费' : row.before ? '补费' : '应付'} ${Math.abs(row.amount) / milkPerYuan} 元`;
        lines.push(`  ${period}  ${action}  ${row.before} → ${row.slots} 个  ${change}`);
        if (!row.before) added += row.amount;
        else if (row.amount < 0) refund -= row.amount;
        else supplement += row.amount;
      }
      lines.push(`  新增 ${added / milkPerYuan} 元 · 补费 ${supplement / milkPerYuan} 元 · 退费 ${refund / milkPerYuan} 元 · 净应付 ${quote.total / milkPerYuan} 元`);
    }
  }
  return lines;
}

async function picture(value: unknown, original = false) {
  requireValue(typeof value === 'string' && value.length <= Math.ceil(maxImage / 3) * 4 &&
    /^[a-zA-Z0-9+/]+={0,2}$/.test(value), '请上传不超过 2 MB 的截图');
  try {
    const bytes = Buffer.from(value, 'base64');
    requireValue(bytes.length <= maxImage, '请上传不超过 2 MB 的截图');
    const image = sharp(bytes, { limitInputPixels: 16_000_000, failOn: 'error' });
    const metadata = await image.metadata();
    requireValue(['png', 'jpeg', 'webp'].includes(metadata.format ?? ''), '仅支持 PNG、JPEG 或 WebP 图片');
    if (original) {
      await image.clone().resize(1, 1).toBuffer();
      return 'data:image/' + metadata.format + ';base64,' + bytes.toString('base64');
    }
    return 'data:image/webp;base64,' + (await image.resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 88 }).toBuffer()).toString('base64');
  } catch { throw new AppError(400, '图片无法读取，请使用 PNG、JPEG 或 WebP'); }
}

export class RechargeTickets {
  private sending = false;
  constructor(private db: DatabaseSync, private runtime: RuntimeSlots, private billing: MilkBilling, private tasks: TaskSlots) {
    db.exec(`CREATE TABLE IF NOT EXISTS recharge_operations(
      id INTEGER PRIMARY KEY CHECK(id=1), qr TEXT, bot TEXT, chat TEXT);
      INSERT OR IGNORE INTO recharge_operations(id) VALUES(1);
      CREATE TABLE IF NOT EXISTS recharge_tickets(
        id TEXT PRIMARY KEY, account INTEGER NOT NULL, username TEXT NOT NULL, created INTEGER NOT NULL,
        items TEXT NOT NULL, yuan INTEGER NOT NULL, note TEXT NOT NULL, proof TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', handling TEXT NOT NULL DEFAULT '',
        notified INTEGER NOT NULL DEFAULT 0, notify_after INTEGER NOT NULL DEFAULT 0, notify_attempt INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS recharge_ticket_time ON recharge_tickets(created DESC);
      CREATE INDEX IF NOT EXISTS recharge_ticket_account ON recharge_tickets(account,created DESC,id DESC);
      CREATE INDEX IF NOT EXISTS recharge_ticket_notify ON recharge_tickets(notified,notify_after);
      CREATE TABLE IF NOT EXISTS recharge_notice_parts(ticket TEXT NOT NULL, part INTEGER NOT NULL, PRIMARY KEY(ticket,part));
      CREATE TABLE IF NOT EXISTS recharge_handling_notes(ticket TEXT NOT NULL, kind TEXT NOT NULL, note TEXT NOT NULL, PRIMARY KEY(ticket,kind));`);
  }
  publicConfig() {
    const row = this.db.prepare('SELECT qr FROM recharge_operations WHERE id=1').get()!;
    const { version, prices } = this.billing.prices();
    return { qr: row.qr, ...rechargeCatalog, recharge: this.billing.rechargePrices(prices),
      version, slotPrices, slotYuanPrices, taskSlotYuan: prices.rental / milkPerYuan };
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
    const taskSlots = body.taskSlots ?? 0, taskMonths = body.taskMonths ?? 1;
    requireValue((monthly || slots || exchange || taskSlots) && (monthly === 0 || rechargeCatalog.monthly.some(([price]) => price === monthly)) &&
      (exchange === 0 || rechargeCatalog.recharge.some(([price]) => price === exchange)) &&
      Number.isInteger(slots) && slots >= 0 && slots < slotPrices.length && Number.isInteger(months) && months >= 1 && months <= 1200 &&
      Number.isInteger(slotMonths) && slotMonths >= 1 && slotMonths <= 1200 && Number.isInteger(taskSlots) &&
      taskSlots >= 0 && taskSlots <= 16 && Number.isInteger(taskMonths) && taskMonths >= 1 && taskMonths <= 1200, '请选择有效的充值档位或槽位数');
    requireValue(this.publicConfig().qr, '该功能未开放', 409);
    const prior = this.db.prepare('SELECT account,items,yuan,note FROM recharge_tickets WHERE id=?').get(body.id);
    if (prior) {
      const old = JSON.parse(String(prior.items));
      requireValue(prior.account === account && old.monthly === monthly && old.months === months && old.slots === slots &&
        old.slotMonths === slotMonths && old.exchange === exchange && (old.taskSlots ?? 0) === taskSlots &&
        (old.taskMonths ?? 1) === taskMonths && prior.note === body.note.trim(), '充值工单标识已被使用', 409);
      return { id: body.id, yuan: prior.yuan };
    }
    const slotQuote = slots ? this.runtime.quote(account, slots, slotMonths) : undefined;
    const slotMilk = slotQuote?.total ?? 0, slotYuan = slotMilk / milkPerYuan, monthlyYuan = monthly * months;
    requireValue(!slots || slotYuan > 0 && slotYuan === body.expectedSlotYuan, '槽位报价已变化，请重新核对所需金额', 409);
    const policy = this.billing.prices();
    requireValue(body.version === undefined || body.version === policy.version, '充值计费已变化，请刷新后重新核对', 409);
    const exchangeMilk = this.billing.rechargePrices(policy.prices).find(([price]) => price === exchange)?.[1] ?? 0;
    const taskRate = policy.prices.rental, taskYuan = taskSlots * taskMonths * taskRate / milkPerYuan;
    const yuan = Math.round((monthlyYuan + slotYuan + exchange + taskYuan) * 100) / 100;
    const items = JSON.stringify({ monthly, months, monthlyYuan, slots, slotMonths, slotYuan, exchange, exchangeMilk, slotMilk, taskSlots, taskMonths, taskYuan, taskRate, slotQuote });
    const proof = await Promise.all(body.proof.map((item: unknown) => picture(item, true)));
    requireValue(this.publicConfig().qr, '该功能未开放', 409);
    requireValue(this.billing.prices().version === policy.version, '充值计费已变化，请刷新后重新核对', 409);
    requireValue(!slots || JSON.stringify(this.runtime.quote(account, slots, slotMonths)) === JSON.stringify(slotQuote), '槽位报价已变化，请重新核对所需金额', 409);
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
  customerList(account: number, pageInput: unknown) {
    const size = 30, total = Number(this.db.prepare('SELECT count(*) AS count FROM recharge_tickets WHERE account=?').get(account)!.count);
    const page = Math.max(1, Math.min(Math.ceil(total / size) || 1, Math.floor(Number(pageInput)) || 1));
    const rows = this.db.prepare('SELECT id,created,yuan,status FROM recharge_tickets WHERE account=? ORDER BY created DESC,id DESC LIMIT ? OFFSET ?')
      .all(account, size, (page - 1) * size);
    return { rows, page, size, total };
  }
  detail(id: string, customer?: number) {
    const row = this.db.prepare('SELECT id,account,username,created,items,yuan,note,proof,status,handling,notified FROM recharge_tickets WHERE id=? AND (? IS NULL OR account=?)')
      .get(id, customer ?? null, customer ?? null);
    requireValue(row, '充值工单不存在', 404);
    const runtime = this.db.prepare('SELECT slots,months,details FROM runtime_slot_transactions WHERE operation=? AND account=?').get(id, row.account);
    const results = {
      runtime: runtime && { slots: runtime.slots, months: runtime.months },
      monthly: this.db.prepare('SELECT yuan,issued,end_at,occurred FROM milk_payment_receipts WHERE reference=? AND account=?').get(this.reference(id, 'monthly'), row.account),
      exchange: this.db.prepare('SELECT yuan,issued,occurred FROM milk_payment_receipts WHERE reference=? AND account=?').get(this.reference(id, 'exchange'), row.account),
      parallel: this.db.prepare('SELECT yuan,quantity,months,expires,occurred FROM task_slot_receipts WHERE reference=? AND account=?').get(this.reference(id, 'parallel'), row.account),
    };
    const projectNotes = Object.fromEntries(this.db.prepare('SELECT kind,note FROM recharge_handling_notes WHERE ticket=?').all(id).map(row => [row.kind, row.note]));
    const actualRent = runtime ? JSON.parse(String(runtime.details)) as RentalQuote : undefined;
    return { id: row.id, username: row.username, created: row.created, yuan: row.yuan, note: row.note, handling: row.handling,
      notified: Number(row.notified), status: String(row.status), runtimeFulfilled: !!actualRent, results, projectNotes,
      actualRent: actualRent && { currentSlots: actualRent.currentSlots, total: actualRent.total, details: actualRent.details }, milkPerYuan,
      items: JSON.parse(String(row.items)), proof: customer === undefined ? JSON.parse(String(row.proof)) as string[] : undefined };
  }
  private reference(id: string, kind: string) { return 'ticket-' + id + '-' + kind; }
  project(id: string, kind: string) {
    const row = this.db.prepare('SELECT account,items,status FROM recharge_tickets WHERE id=?').get(id);
    requireValue(row?.status === 'pending', '只能代办待处理工单', 409);
    const items = JSON.parse(String(row.items)), account = Number(row.account), reference = this.reference(id, kind);
    if (kind === 'monthly' && items.monthly) {
      const quote = this.billing.monthlyQuote(account, items.monthly, items.months);
      return { account, reference, kind: 'monthly' as const, ...quote, tier: Number(items.monthly), months: Number(items.months) };
    }
    if (kind === 'exchange' && items.exchange) return { account, reference, kind: 'exchange' as const, yuan: Number(items.exchange), milk: Number(items.exchangeMilk) };
    if (kind === 'parallel' && items.taskSlots) return { account, reference, kind: 'parallel' as const, yuan: Number(items.taskYuan),
      quantity: Number(items.taskSlots), months: Number(items.taskMonths), rate: Number(items.taskRate ?? taskRentalPrice) };
    throw new AppError(409, '该工单没有申请此项目');
  }
  saveHandling(id: string, kind: string, note: unknown) {
    requireValue(typeof note === 'string' && note.length <= 1500, '处理备注不能超过 1500 字');
    this.db.prepare('INSERT OR IGNORE INTO recharge_handling_notes VALUES(?,?,?)').run(id, kind, note.trim());
  }
  fulfill(id: string, kind: string, input: any) {
    const order = this.project(id, kind);
    requireValue(input?.yuan === order.yuan && typeof input.note === 'string' && input.note.length <= 1500, '请核对实收金额和处理备注');
    const prior = this.detail(id);
    if (prior.results[kind as 'monthly' | 'exchange' | 'parallel']) return prior;
    const save = () => this.saveHandling(id, kind, input.note);
    if (order.kind === 'monthly') {
      requireValue(typeof input.starts === 'number' &&
        (order.starts === input.starts || order.starts <= Date.now() && Math.abs(order.starts - input.starts) < 120_000),
        '月费生效日期已变化，请重新核对', 409);
      this.billing.receivePayment(order.account, { kind: 'monthly', yuan: order.tier, months: order.months, reference: order.reference }, save);
    } else if (order.kind === 'exchange') {
      this.billing.receivePayment(order.account, { kind: 'recharge', yuan: order.yuan, reference: order.reference, issued: order.milk }, save);
    } else {
      this.tasks.receiveRental(order.account, order.reference, order.quantity, order.months, order.yuan, save, order.rate);
    }
    return this.detail(id);
  }
  runtimeQuote(id: string, target?: number) {
    const order = this.runtimeOrder(id);
    const { current, environments } = this.runtime.view(order.account);
    const minimum = Math.max(1, environments.filter(env => env.slot !== null && Number(env.slot) > 0).length);
    const maximum = slotPrices.length - 1;
    // An older ticket can request fewer slots than are now occupied. Quote a new target for review.
    const slots = target ?? (order.slots < minimum ? Math.min(current + 1, maximum) : order.slots);
    const quote = this.runtime.quote(order.account, slots, order.months);
    return { ...quote, slots, minimum, maximum, yuan: quote.total / milkPerYuan, milkPerYuan };
  }
  runtimeOrder(id: string) {
    const row = this.db.prepare('SELECT account,items,status FROM recharge_tickets WHERE id=?').get(id);
    requireValue(row && row.status === 'pending', '只能代办待处理工单', 409);
    const items = JSON.parse(String(row.items));
    requireValue(items.slots, '该工单没有申请租用运行环境槽位', 409);
    return { account: Number(row.account), slots: Number(items.slots), months: Number(items.slotMonths), reference: this.reference(id, 'runtime') };
  }
  resolve(id: string, status: unknown, note: unknown) {
    requireValue((status === 'processed' || status === 'returned') && typeof note === 'string' && note.length <= 1500, '请输入有效的处理状态及备注');
    const ticket = this.detail(id);
    const pending = pendingRechargeProjects(ticket.items, ticket.results);
    if (status === 'processed') requireValue(!pending.length, `请先核对并完成代办：${pending.join('、')}`, 409);
    if (status === 'returned') requireValue(!Object.values(ticket.results).some(Boolean),
      '该工单已有代办项目，请先在线下核对退款及已开通权益', 409);
    requireValue(this.db.prepare("UPDATE recharge_tickets SET status=?,handling=? WHERE id=? AND status='pending'")
      .run(status, note.trim(), id).changes === 1, '充值工单已处理或不存在', 409);
    return this.detail(id);
  }
  async notify() {
    if (this.sending) return;
    const config = telegramDestination(this.db);
    if (!config) return;
    const row = this.db.prepare('SELECT id,username,yuan,items,note,proof,notify_attempt FROM recharge_tickets WHERE notified=0 AND notify_after<=? ORDER BY created LIMIT 1').get(Date.now());
    if (!row) return;
    this.sending = true;
    try {
      const sent = new Set(this.db.prepare('SELECT part FROM recharge_notice_parts WHERE ticket=?').all(row.id).map(entry => Number(entry.part)));
      const send = async (part: number, endpoint: 'sendMessage' | 'sendDocument', body: FormData | Record<string, unknown>) => {
        if (sent.has(part)) return;
        await sendTelegramNotice(config.bot, endpoint, body);
        this.db.prepare('INSERT OR IGNORE INTO recharge_notice_parts VALUES(?,?)').run(row.id, part);
      };
      const items = JSON.parse(String(row.items));
      const details = [items.monthlyYuan > 0 && `基础月费 ${items.monthlyYuan} 元`,
        items.exchange > 0 && `奶粉兑换 ${items.exchange} 元（${items.exchangeMilk}g）`,
        items.slotYuan > 0 && `运行环境槽位租用 ${items.slotYuan} 元`,
        items.taskYuan > 0 && `并行任务槽位租用 ${items.taskYuan} 元`].filter(Boolean).join(' · ');
      const lines = ['新充值工单 ' + row.id, '客户 ' + row.username, '申报现金 ' + row.yuan + ' 元', details,
        row.note ? '备注 ' + row.note : '', '请到管理后台核对支付凭证。', '', ...noticeLines(items)];
      const chunks: string[] = [];
      let message = '';
      for (const line of lines) {
        if (message.length + line.length + 1 > 3800) { chunks.push(message); message = ''; }
        message += (message ? '\n' : '') + line;
      }
      if (message) chunks.push(message);
      for (const [index, text] of chunks.entries()) await send(-index, 'sendMessage', { chat_id: config.chat, text });
      const proofs: string[] = JSON.parse(String(row.proof));
      for (const [index, proof] of proofs.entries()) {
        const data = /^data:(image\/(png|jpeg|webp));base64,(.+)$/.exec(proof);
        if (!data) throw new Error('Stored proof is unavailable');
        const form = new FormData();
        form.set('chat_id', String(config.chat));
        form.set('caption', `工单 ${row.id} · 支付凭证 ${index + 1}/${proofs.length}`);
        form.set('document', new Blob([Buffer.from(data[3], 'base64')], { type: data[1] }), `支付凭证-${index + 1}.${data[2]}`);
        await send(index + 1, 'sendDocument', form);
      }
      this.db.prepare('UPDATE recharge_tickets SET notified=1 WHERE id=?').run(row.id);
    } catch {
      const delay = Math.min(3_600_000, 30_000 * 2 ** Math.min(8, Number(row.notify_attempt)));
      this.db.prepare('UPDATE recharge_tickets SET notify_attempt=notify_attempt+1,notify_after=? WHERE id=?').run(Date.now() + delay, row.id);
    } finally { this.sending = false; }
  }
}
