import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { FileGuard } from './guard.js';
import { AppError, requireValue } from './common.js';
import { decodeWebviewPath, encodeWebviewPath, openWebviewFile, webviewDocument, webviewParts, webviewPrefix, type Webviews, type PreviewRoot } from './webview.js';

export function addWorkerWebviewRoute(app: FastifyInstance, upload: FileGuard) {
  app.get('/internal/webview/file', async (request, reply) => {
    const { folder, name, dev, ino, born, meta } = request.query as Record<string, string>;
    const expected = dev === undefined && ino === undefined && born === undefined ? undefined :
      { dev: Number(dev), ino: Number(ino), birthtimeMs: Number(born) };
    const file = await openWebviewFile(upload, folder, name, expected);
    if (meta === '1') {
      await file.handle.close();
      return file.root;
    }
    reply.header('ETag', file.tag).type(file.mime);
    const unmodified = request.headers['if-none-match'] === file.tag;
    if (unmodified || !file.size) {
      await file.handle.close();
      return reply.code(unmodified ? 304 : 200).send();
    }
    return reply.header('Content-Length', file.size).send(file.handle.createReadStream({ end: file.size - 1 }));
  });
}

type ReadUpstream = (socket: string, method: string, url: string, body?: unknown, headers?: Record<string, string>, stream?: Readable, timeout?: number) => Promise<IncomingMessage>;
type Auth = (request: FastifyRequest) => { id: number; username: string; csrf: string };
type Environment = { id: string; uid: number };
export function addWebviewRoutes(app: FastifyInstance, { webviews, auth, clientEnvironment, registered, upstream, readUpstreamJson, web }: {
  webviews: Webviews; auth: Auth; clientEnvironment(account: number, environment: unknown): Environment | undefined;
  registered(uid: number): Promise<{ socket: string }>; upstream: ReadUpstream;
  readUpstreamJson(response: IncomingMessage): Promise<unknown>; web?: FileGuard;
}) {
  const workerQuery = (folder: string, name: string, root?: PreviewRoot, meta = false) => {
    const query = new URLSearchParams({ folder, name });
    if (root) { query.set('dev', String(root.dev)); query.set('ino', String(root.ino)); query.set('born', String(root.birthtimeMs)); }
    if (meta) query.set('meta', '1');
    return '/internal/webview/file?' + query.toString();
  };
  app.post('/api/files/webview', async request => {
    const a = auth(request);
    const names = webviewParts((request.body as { path?: unknown })?.path);
    const name = names.pop()!, folder = names.join('/');
    requireValue(webviewDocument(name), '请选择 HTML、HTM 或 SVG 文件', 415);
    const environment = clientEnvironment(a.id, (request.query as { environment?: unknown }).environment);
    requireValue(environment, '请选择绑定的运行环境', 403);
    const w = await registered(environment.uid);
    const root = await readUpstreamJson(await upstream(w.socket, 'GET', workerQuery(folder, name, undefined, true), undefined, undefined, undefined, 5000)) as PreviewRoot;
    auth(request);
    return { url: webviews.create({ account: a.id, username: a.username, session: a.csrf, environment: environment.id, uid: environment.uid },
      { name, folder, root }) };
  });
  app.get('/_webview/runtime.js', async (_request, reply) => {
    requireValue(web, '前端尚未构建', 503);
    const handle = await web.read('_webview/runtime.js');
    return reply.type('text/javascript; charset=utf-8').header('Cache-Control', 'no-cache').send(handle.createReadStream());
  });
  app.get('/_webview/frame', async (_request, reply) => {
    const nonce = randomUUID();
    return reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-store')
      .header('Content-Security-Policy', "sandbox allow-scripts; default-src 'none'; script-src 'nonce-" + nonce +
        "' blob:; script-src-attr 'unsafe-inline'; style-src 'unsafe-inline' blob:; img-src blob: data:; font-src blob: data:; media-src blob: data:;" +
        " frame-ancestors 'self'; form-action 'none'; base-uri 'none'; connect-src 'none'; object-src 'none'")
      .send('<!doctype html><meta charset="utf-8"><title>WebView</title><body><script nonce="' + nonce + '" src="/_webview/runtime.js"></script>');
  });
  app.get('/:username/webview/:id/*', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store').header('Vary', 'Cookie, X-Codex-WebView');
    const read = request.headers['x-codex-webview'] === 'read';
    let a: ReturnType<Auth>;
    try { a = auth(request); }
    catch (error) {
      if (read || !request.headers.accept?.includes('text/html') || !(error instanceof AppError) || error.statusCode !== 401) throw error;
      const nonce = randomUUID();
      // A cross-site app launch can omit the Strict cookie on the first navigation.
      // Recheck from this same-origin document before showing the sign-in message.
      return reply.code(401).type('text/html; charset=utf-8')
        .header('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`)
        .send('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>文件预览</title>' +
          '<p id="status" role="status">正在检查预览登录状态…</p><a href="/">返回工作台</a>' +
          '<script nonce="' + nonce + '">(async()=>{const status=document.getElementById("status");const url=new URL(location.href);' +
          'try{const response=await fetch(url,{cache:"no-store",credentials:"same-origin",redirect:"error",headers:{Accept:"application/json"},signal:AbortSignal.timeout(8000)});' +
          'if(response.ok&&!url.searchParams.has("_wv_resume")){url.searchParams.set("_wv_resume","1");location.replace(url);return;}' +
          'const result=await response.json().catch(()=>null);status.textContent=result?.error||(response.ok?"请从我的文件重新打开预览。":"请先登录，再从我的文件打开预览。");' +
          '}catch{status.textContent="暂时无法确认登录状态，请从我的文件重新打开预览。";}})();</script>');
    }
    const { username, id } = request.params as { username: string; id: string };
    const preview = webviews.get(id, username, a.id, a.csrf);
    const prefix = webviewPrefix(preview);
    const raw = (request.raw.url ?? '').split('?')[0];
    requireValue(raw.startsWith(prefix), '预览路径无效', 404);
    const name = decodeWebviewPath(raw.slice(prefix.length) || encodeURIComponent(preview.name));
    const environment = clientEnvironment(a.id, preview.environment);
    requireValue(environment?.uid === preview.uid, '预览运行环境已变化', 403);
    requireValue(read || webviewDocument(name), '请选择可预览的页面', 404);
    requireValue(preview.pending < 12, '预览资源请求过多', 429);
    preview.pending++;
    let streaming = false;
    const done = () => { preview.pending--; };
    try {
      const w = await registered(environment.uid);
      const headers: Record<string, string> = {};
      if (read && typeof request.headers['if-none-match'] === 'string') headers['if-none-match'] = request.headers['if-none-match'];
      const response = await upstream(w.socket, 'GET', workerQuery(preview.folder, name, preview.root, !read), undefined, headers, undefined, 8000);
      if (response.statusCode! >= 400) {
        if (response.statusCode === 410) webviews.drop(preview);
        await readUpstreamJson(response);
      }
      try {
        auth(request);
        webviews.get(id, username, a.id, a.csrf);
      } catch (error) { response.destroy(); throw error; }
      webviews.touch(preview);
      if (read) {
        reply.code(response.statusCode ?? 502).header('Cache-Control', 'private, no-cache, must-revalidate')
            .header('Content-Disposition', 'attachment')
          .header('Content-Security-Policy', "sandbox; default-src 'none'; frame-ancestors 'none'");
        for (const header of ['etag', 'content-type', 'content-length']) if (response.headers[header]) reply.header(header, response.headers[header]!);
        if (response.statusCode === 304 || request.method === 'HEAD') { response.resume(); return reply.send(); }
        streaming = true;
        response.once('close', done);
        reply.raw.once('close', () => response.destroy());
        return reply.send(response);
      }
      response.resume();
      const nonce = randomUUID();
      // Match the fixed frame path without trusting an arbitrary forwarded host in the policy.
      const protocol = request.protocol === 'https' ? 'https:' : 'http:';
      const host = request.host;
      requireValue(/^(?:[a-z\d.-]+|\[[a-f\d:]+\])(?::\d{1,5})?$/i.test(host), '预览域名无效', 400);
      const frame = protocol + '//' + host + '/_webview/frame';
      return reply.header('Cache-Control', 'no-store').header('Cross-Origin-Opener-Policy', 'same-origin')
        .header('Content-Security-Policy', "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'unsafe-inline'; connect-src 'self'; frame-src " +
          frame + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        .type('text/html; charset=utf-8').send('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
          '<title>WebView</title><style>body{margin:0}iframe{display:block;width:100%;height:100dvh;border:0}iframe[hidden]{display:none}p{padding:1rem;font:16px system-ui}</style>' +
          '<body data-view="shell" data-entry="' + encodeWebviewPath(name) + '"><p role="status">正在加载预览…</p><script nonce="' + nonce + '" src="/_webview/runtime.js" defer></script>');
    } finally { if (!streaming) done(); }
  });
}
