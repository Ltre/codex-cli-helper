import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

function publicOrigin(input) {
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw Error('请输入前后台各自的 HTTPS 根地址。');
  }
  return url.origin;
}

export async function verifyWebRelease([release, profile, ...publicUrls], request = fetch) {
  if (!/^(?:\d{8}-)?[a-f0-9]{32}$/.test(release ?? '') || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(profile ?? '') ||
      ![0, 2].includes(publicUrls.length)) throw Error('用法：node verify-web-release.mjs 发布ID Profile [前台HTTPS 后台HTTPS]');
  const publicCheck = publicUrls.length === 2;
  const [client, admin] = publicCheck ? publicUrls.map(publicOrigin) : ['http://127.0.0.1:3210', 'http://127.0.0.1:3211'];
  if (client === admin) throw Error('前后台需使用各自的入口。');

  async function get(origin, pathname, headers, timeout = 8000) {
    const response = await request(new URL(pathname, origin), { headers, redirect: 'error', signal: AbortSignal.timeout(timeout) });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error(`${origin} ${pathname} -> HTTP ${response.status}`);
    }
    return response;
  }

  async function surface(origin, expected) {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await (await get(origin, '/api/bootstrap', {}, 2000)).json();
        if (result.surface !== expected) throw Error(`${origin} 返回 ${result.surface}，预期 ${expected}`);
        break;
      } catch (error) {
        if (publicCheck || attempt === 19) throw error;
        await delay(500);
      }
    }
    const version = await (await get(origin, '/api/web/build-version', { 'Cache-Control': 'no-cache' })).json();
    if (!/^\d{8}-[a-f0-9]{32}$/.test(version.web_build_id ?? '') ||
        (release.length === 32 ? version.web_build_id.slice(9) !== release : version.web_build_id !== release) || version.profile !== profile) {
      throw Error(`${expected} 构建版本或 Profile 与本次发布不符`);
    }
    return version.web_build_id;
  }

  const [clientVersion, adminVersion] = await Promise.all([surface(client, 'client'), surface(admin, 'admin')]);
  if (clientVersion !== adminVersion) throw Error('前后台返回的构建版本不同。');
  const html = await (await get(client, '/')).text();
  if (!html.includes(`<meta name="codex-web-build" content="${clientVersion}">`)) throw Error('前台 HTML 仍是其他版本。');
  const worker = await (await get(client, '/service-worker.js')).text();
  if (!worker.startsWith(`const release = {"id":"${clientVersion}",`)) throw Error('Service Worker 与 HTML 版本不一致。');
  const manifest = await (await get(client, '/manifest.webmanifest')).json();
  if (manifest.name !== `Codex 托儿所 (${profile})` || manifest.display !== 'standalone') throw Error('PWA 清单版本信息异常。');

  for (const [ext, attribute, types] of [['js', 'src', /^(?:application|text)\/javascript\b/i], ['css', 'href', /^text\/css\b/i]]) {
    const pathname = html.match(new RegExp(`${attribute}="(/assets/[\\w.-]+\\.${ext})"`))?.[1];
    if (!pathname) throw Error(`前台 HTML 缺少 ${ext} 入口资源。`);
    // 公网检查分别协商 gzip 和 identity。回环源站无需压缩。
    for (const encoding of publicCheck ? ['gzip', 'identity'] : ['identity']) {
      const response = await get(client, pathname, { 'Accept-Encoding': encoding });
      const contentType = response.headers.get('content-type') ?? '';
      const actual = response.headers.get('content-encoding') ?? 'identity';
      const vary = response.headers.get('vary') ?? '';
      await response.body?.cancel();
      if (!types.test(contentType) || (publicCheck && (actual !== encoding || (encoding === 'gzip' && !/\baccept-encoding\b/i.test(vary))))) {
        throw Error(`${pathname} 的 MIME 或 ${encoding} 传输协商异常`);
      }
    }
  }
  return clientVersion;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const version = await verifyWebRelease(process.argv.slice(2));
    const scope = process.argv.length === 6 ? '公网 HTTPS、双入口、PWA 和 JS/CSS 压缩' : '回环双入口、版本及 PWA 资源';
    console.log(`PASS: ${scope} ${version}`);
  } catch (error) {
    console.error(`发布验收失败：${error.message}`);
    process.exitCode = 1;
  }
}
