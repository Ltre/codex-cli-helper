import type { DatabaseSync } from 'node:sqlite';
import { mebibyte } from '../../packages/storage-units.js';
import { sendTelegramNotice, telegramDestination } from './telegram-notice.js';

const threshold = 200 * mebibyte;
export const homeStorageAlertInterval = 15 * 60_000;
type Binding = { environment: string; uid: number };
type Usage = { allocated: number; complete: boolean; linuxUser: string };
const formatMB = (bytes: number) => (bytes / mebibyte).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' MB';

export class HomeStorageAlerts {
  private checking?: Promise<void>;
  private readonly abort = new AbortController();

  constructor(private db: DatabaseSync, private profile: () => Promise<string>,
    private inspect: (binding: Binding, signal: AbortSignal) => Promise<Usage | undefined>,
    private send = sendTelegramNotice) {
    db.exec(`CREATE TABLE IF NOT EXISTS home_storage_alerts(
      environment TEXT PRIMARY KEY REFERENCES environment_bindings(id) ON DELETE CASCADE);`);
  }

  check() {
    if (this.abort.signal.aborted) return Promise.resolve();
    return this.checking ??= this.sweep().finally(() => { this.checking = undefined; });
  }

  async close() {
    this.abort.abort();
    await this.checking?.catch(() => {});
  }

  private async sweep() {
    if (!telegramDestination(this.db)) return;
    const profile = await this.profile();
    const candidates = this.db.prepare(`SELECT b.id AS environment,b.uid FROM environment_bindings b
      JOIN accounts a ON a.id=b.account_id WHERE a.admin=0 ORDER BY b.uid`).all() as Binding[];
    for (const binding of candidates) {
      if (this.abort.signal.aborted) return;
      try {
        const usage = await this.inspect(binding, this.abort.signal);
        if (usage && !this.abort.signal.aborted) await this.report(binding, profile, usage);
      } catch { /* An offline, busy or changing environment can be sampled during the next sweep. */ }
    }
  }

  private async report(binding: Binding, profile: string, usage: Usage) {
    if (!Number.isSafeInteger(usage.allocated) || usage.allocated < 0 || !usage.linuxUser) return;
    const account = this.db.prepare(`SELECT a.username,a.storage_quota AS quota FROM environment_bindings b
      JOIN accounts a ON a.id=b.account_id WHERE b.id=? AND b.uid=? AND a.admin=0`)
      .get(binding.environment, binding.uid) as { username: string; quota: number } | undefined;
    if (!account || !Number.isSafeInteger(account.quota) || account.quota <= 0) return;
    if (account.quota - usage.allocated >= threshold) {
      if (usage.complete) this.db.prepare('DELETE FROM home_storage_alerts WHERE environment=?').run(binding.environment);
      return;
    }
    if (this.db.prepare('SELECT 1 FROM home_storage_alerts WHERE environment=?').get(binding.environment)) return;
    const destination = telegramDestination(this.db);
    if (!destination) return;
    await this.send(destination.bot, 'sendMessage', {
      chat_id: destination.chat,
      text: [
        'HOME 磁盘占用告警',
        'Web 客户：' + account.username,
        '运行环境用户名：' + usage.linuxUser,
        '服务器 Profile：' + profile,
        '当前 HOME 磁盘占用：' + (usage.complete ? '' : '至少 ') + formatMB(usage.allocated),
        'Web 客户网盘配额：' + formatMB(account.quota),
      ].join('\n'),
      link_preview_options: { is_disabled: true },
    });
    this.db.prepare(`INSERT OR IGNORE INTO home_storage_alerts(environment)
      SELECT id FROM environment_bindings WHERE id=? AND uid=?`).run(binding.environment, binding.uid);
  }
}
