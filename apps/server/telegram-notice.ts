import type { DatabaseSync } from 'node:sqlite';

export function telegramDestination(db: DatabaseSync) {
  const config = db.prepare('SELECT bot,chat FROM recharge_operations WHERE id=1').get();
  if (typeof config?.bot === 'string' && config.bot && typeof config.chat === 'string' && config.chat)
    return { bot: config.bot, chat: config.chat };
}

export async function sendTelegramNotice(bot: string, method: 'sendMessage' | 'sendDocument', body: FormData | Record<string, unknown>) {
  const response = await fetch('https://api.telegram.org/bot' + bot + '/' + method, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    ...(body instanceof FormData ? { body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const result = await response.json() as { ok?: boolean };
  if (!response.ok || result.ok !== true) throw new Error('Telegram notification failed');
}
