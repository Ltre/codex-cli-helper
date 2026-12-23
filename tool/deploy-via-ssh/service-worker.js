/* global release */
const prefix = 'codexch-static-';
const cacheName = prefix + release.id;
const marker = '/__codexch_static_complete__';

async function verified(response, integrity) {
  if (!response?.ok) return false;
  const digest = await crypto.subtle.digest('SHA-256', await response.arrayBuffer());
  return 'sha256-' + btoa(String.fromCharCode(...new Uint8Array(digest))) === integrity;
}

async function install() {
  const cache = await caches.open(cacheName);
  for (const file of release.core) {
    const saved = await cache.match(file);
    if (await verified(saved, release.hashes[file])) continue;
    const response = await fetch(file, { cache: 'reload', credentials: 'omit', integrity: release.hashes[file], redirect: 'error' });
    if (!response.ok) throw Error('Missing core resource');
    await cache.put(file, response);
  }
  await cache.put(marker, new Response(release.id));
}

self.addEventListener('install', event => event.waitUntil(install()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  await self.clients.claim();
  for (const name of await caches.keys()) {
    if (name.startsWith(prefix) && !release.keep.includes(name.slice(prefix.length))) await caches.delete(name);
  }
})()));

self.addEventListener('message', event => {
  if (event.data === 'version') event.ports[0]?.postMessage(release.id);
  if (event.data?.activate === release.id) event.waitUntil(self.skipWaiting());
});

self.addEventListener('fetch', event => {
  const request = event.request, url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.search) return;
  if (request.mode === 'navigate' && url.pathname === '/') {
    event.respondWith((async () => {
      const installed = await caches.match('/', { cacheName }).catch(() => undefined);
      if (await verified(installed?.clone(), release.hashes['/']).catch(() => false)) return installed;
      const network = await fetch('/', { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(2500) }).catch(() => undefined);
      if (await verified(network?.clone(), release.hashes['/'])) return network;
      return network ?? Response.error();
    })());
    return;
  }
  if (!/^\/assets\/[\w.-]+-[\w-]{8}\.[\w]+$/.test(url.pathname)) return;
  event.respondWith((async () => {
    for (const version of release.keep) {
      const cached = await caches.match(request, { cacheName: prefix + version });
      if (cached) return cached;
    }
    const integrity = release.hashes[url.pathname];
    if (!integrity) return fetch(request);
    const response = await fetch(request, { integrity, redirect: 'error' });
    if (response.ok) {
      try { await (await caches.open(cacheName)).put(request, response.clone()); } catch { /* Cache quota may be exhausted. */ }
    }
    return response;
  })());
});
