const cachePrefix = 'codex-media-v1-';
const configuredDays = Number(import.meta.env?.VITE_MEDIA_CACHE_DAYS);
const cacheDays = Number.isInteger(configuredDays) && configuredDays >= 1 && configuredDays <= 30 ? configuredDays : 3;
const ttlMs = cacheDays * 24 * 60 * 60_000;
const maxEntries = 48;
const maxImageBytes = 10 * 1024 ** 2;
const expiryHeader = 'x-codex-cache-expiry';

function storage() {
  return typeof caches === 'undefined' ? undefined : caches;
}

export async function clearMediaCache(account: number) {
  await storage()?.delete(cachePrefix + account).catch(() => {});
}

async function prune(cache: Cache, now: number, limit: number) {
  const keys = await cache.keys(), retained: { key: Request; time: number }[] = [];
  for (const key of keys) {
    const time = Number((await cache.match(key))?.headers.get(expiryHeader));
    if (!(time > now)) await cache.delete(key);
    else retained.push({ key, time });
  }
  retained.sort((left, right) => left.time - right.time);
  for (const { key } of retained.slice(0, Math.max(0, retained.length - limit))) await cache.delete(key);
}

export async function pruneMediaCache(account: number) {
  const cache = await storage()?.open(cachePrefix + account);
  if (cache) await prune(cache, Date.now(), maxEntries);
}

export async function cachedMedia(source: string, account: number, version: string | undefined, signal: AbortSignal) {
  const url = new URL(source, location.origin);
  const original = url.pathname === '/api/files/media';
  if (url.origin !== location.origin || (!original && url.pathname !== '/api/files/preview') || !url.searchParams.get('environment')) return;
  const generated = !original && url.searchParams.get('source') === 'generated';
  if (!generated && !version) return;
  const cache = await storage()?.open(cachePrefix + account).catch(() => undefined);
  if (!cache && !original) return;
  const key = new URL(url);
  if (version) key.searchParams.set('__file_version', version);
  const prior = await cache?.match(key.href).catch(() => undefined), now = Date.now();
  if (prior && Number(prior.headers.get(expiryHeader)) > now) return prior.blob();
  if (prior) await cache?.delete(key.href).catch(() => {});
  const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', signal, redirect: 'error' });
  const type = response.headers.get('content-type')?.split(';')[0];
  if (!response.ok || !type || !/^(?:image\/(?:png|jpeg|webp|gif|avif|bmp)|(?:audio|video)\/[a-z\d.+-]+)$/i.test(type)) {
    if (original) throw new Error('文件无法预览，请刷新文件列表后重试');
    return;
  }
  if (Number(response.headers.get('content-length')) > maxImageBytes) return;
  const body = await response.blob();
  if (body.size > maxImageBytes) return;
  if (cache && !signal.aborted) {
    await prune(cache, now, maxEntries - 1).catch(() => {});
    await cache.put(key.href, new Response(body, { headers: { 'content-type': type, [expiryHeader]: String(now + ttlMs) } })).catch(() => {});
  }
  return body;
}
