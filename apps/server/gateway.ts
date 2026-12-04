import cookie from '@fastify/cookie';
import { Server as SocketServer } from 'socket.io';
import { request as httpRequest } from 'node:http';
import type { Readable } from 'node:stream';
import { readFile, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Accounts } from './accounts.js';
import { AppError, equal, privateDirectory, requireValue, type GatewayConfig, type WorkerConfig } from './common.js';
import { server } from './http.js';
import { FileGuard } from './guard.js';

// A tunnel preserves a literal loopback Host. Reverse proxies must not qualify for enrollment.
export function directLoopback(request: any) {
  const address = request.raw?.socket?.remoteAddress;
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address) && /^(?:127\.0\.0\.1|localhost)(?::[1-9][0-9]{0,4})?$/i.test(request.headers.host ?? '') &&
    !Object.keys(request.headers).some(k => k.startsWith('x-forwarded-') || ['forwarded', 'via', 'x-real-ip'].includes(k));
}
export async function gateway(config: GatewayConfig, webRoot = path.resolve('dist/web'), audience: 'client' | 'admin' = 'client') {
  await privateDirectory(config.stateDir);
  const app = server(true), accounts = new Accounts(path.join(config.stateDir, 'accounts.sqlite'));
  await app.register(cookie);
  const cookieName = audience === 'admin' ? 'admin_session' : 'session';
  const publicAccount = (a: any) => ({ id: a.id, username: a.username, admin: !!a.admin, enabled: !!a.enabled, workerUid: a.worker_uid, totpSetupRequired: !!a.admin && !a.totp_secret });
  const setSession = (request: any, reply: any, result: Awaited<ReturnType<Accounts['login']>>) => {
    reply.setCookie(cookieName, result.token, { path: '/', httpOnly: true, secure: !directLoopback(request) && config.secureCookie !== false, sameSite: 'strict', maxAge: result.account.admin && !result.account.totp_secret ? 600 : 8 * 3600 });
    return { account: publicAccount(result.account), csrf: result.csrf };
  };
  const buckets = new Map<string, { n: number; until: number }>();
  app.addHook('preHandler', async (request, reply) => {
    const route = request.routeOptions.url || '';
    if (route.startsWith('/api/')) {
      const shared = ['/api/login', '/api/me', '/api/logout', '/api/bootstrap'].includes(route);
      requireValue(shared || (audience === 'admin' ? route.startsWith('/api/admin/') : !route.startsWith('/api/admin/')), '此入口不提供该接口', 404);
    }
    if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && request.headers.origin) {
      const origin = request.headers.origin;
      requireValue((config.allowedOrigins ?? [(directLoopback(request) ? 'http://' : 'https://') + request.headers.host]).includes(origin), '请求来源不允许', 403);
    }
    if (request.method === 'POST' && ['/api/login', '/api/bootstrap', '/api/admin/totp/start', '/api/admin/totp/confirm'].includes(route)) {
      const now = Date.now(), key = request.ip, prior = buckets.get(key), b = !prior || prior.until < now ? { n: 0, until: now + 60_000 } : prior;
      requireValue(++b.n <= 10, '尝试过于频繁，请稍后重试', 429); buckets.set(key, b);
      if (buckets.size > 5000) for (const [k, v] of buckets) if (v.until < now) buckets.delete(k);
    }
  });
  function auth(request: any, admin = false, allowSetup = false) {
    const a = accounts.session(request.cookies[cookieName]); requireValue(a && a.audience === audience && !!a.admin === (audience === 'admin'), '请先登录', 401);
    requireValue(!a.admin || a.mfa || allowSetup, '请先通过SSH隧道完成TOTP绑定', 403);
    if (admin) requireValue(a.admin, '需要管理员权限', 403);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) requireValue(typeof request.headers['x-csrf-token'] === 'string' && equal(request.headers['x-csrf-token'], a.csrf), '请求校验失败', 403);
    return a;
  }
  async function registered(uid: number) {
    requireValue(Number.isInteger(uid) && uid >= 1000 && uid < 65534, 'Worker无效');
    const file = path.join(config.workerRegistry, uid + '.json'), s = await lstat(file);
    requireValue(s.isFile() && !s.isSymbolicLink() && (!process.getuid || s.uid === 0) && (s.mode & 0o022) === 0, 'Worker配置不可信', 503);
    const worker = JSON.parse(await readFile(file, 'utf8')) as WorkerConfig;
    requireValue(worker.uid === uid && worker.socket === '/run/codex-web-monitor/worker-' + uid + '.sock', 'Worker配置不匹配', 503);
    return worker;
  }
  async function upstream(socketPath: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}, stream?: Readable) {
    return new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const req = httpRequest({ socketPath, method, path: url, headers, timeout: 120_000 }, resolve);
      req.on('error', () => reject(new AppError(503, '目标服务未就绪')));
      req.on('timeout', () => req.destroy(new Error('timeout')));
      if (stream) { stream.on('error', () => req.destroy()); stream.pipe(req); }
      else if (body !== undefined) { req.setHeader('content-type', 'application/json'); req.end(JSON.stringify(body)); }
      else req.end();
    });
  }
  async function jsonUpstream(socket: string, method: string, url: string, body?: unknown) {
    const response = await upstream(socket, method, url, body); let data = '';
    for await (const chunk of response) { data += chunk.toString(); requireValue(data.length <= 2 * 1024 ** 2, '上游响应过大', 502); }
    let parsed; try { parsed = JSON.parse(data); } catch { throw new AppError(502, '服务响应无效'); }
    requireValue(response.statusCode! < 400, parsed.error || '服务操作失败', response.statusCode || 502); return parsed;
  }
  const health = async (uid: number) => {
    const w = await registered(uid), result = await jsonUpstream(w.socket, 'GET', '/health');
    requireValue(result.ok && result.uid === uid, 'Worker实际UID不匹配', 503); return w;
  };
  app.get('/api/bootstrap', async request => ({ required: audience === 'admin' && accounts.count() === 0, surface: audience, enrollmentAllowed: audience === 'admin' && directLoopback(request) }));
  app.post('/api/bootstrap', async request => {
    requireValue(audience === 'admin' && directLoopback(request), '管理员初始化只允许SSH隧道的127.0.0.1后台入口', 403);
    const body = request.body as any;
    requireValue(body && typeof body.token === 'string' && body.token.length <= 128, '初始化凭证无效', 403);
    const expected = (await readFile(config.bootstrapFile, 'utf8')).trim();
    requireValue(equal(body.token, expected), '初始化凭证无效', 403);
    await accounts.bootstrap(body.username, body.password); return { ok: true };
  });
  app.post('/api/login', async (request, reply) => {
    const body = request.body as any; requireValue(body, '请求无效');
    const result = await accounts.login(body.username, body.password, { audience, code: body.totp, allowSetup: audience === 'admin' && directLoopback(request) });
    return setSession(request, reply, result);
  });
  app.get('/api/me', async request => { const a = auth(request, false, true); return { account: publicAccount(a), csrf: a.csrf }; });
  app.post('/api/logout', async (request, reply) => { auth(request, false, true); accounts.logout(request.cookies[cookieName]!); reply.clearCookie(cookieName, { path: '/' }); return { ok: true }; });
  app.post('/api/admin/totp/start', async request => {
    requireValue(directLoopback(request), 'TOTP绑定只允许SSH隧道的127.0.0.1后台入口', 403);
    const a = auth(request, true, true); return accounts.beginTotp(a.id, request.cookies[cookieName]!);
  });
  app.post('/api/admin/totp/confirm', async (request, reply) => {
    requireValue(directLoopback(request), 'TOTP绑定只允许SSH隧道的127.0.0.1后台入口', 403);
    const a = auth(request, true, true), result = accounts.confirmTotp(a.id, request.cookies[cookieName]!, (request.body as any)?.totp);
    return setSession(request, reply, result);
  });
  app.get('/api/admin/accounts', async request => { auth(request, true); return { accounts: accounts.list() }; });
  app.post('/api/admin/accounts', async request => { auth(request, true); const b = request.body as any; requireValue(b && typeof b.username === 'string', '账号名无效'); return { id: await accounts.create(b.username, b.password) }; });
  app.patch('/api/admin/accounts/:id', async request => {
    auth(request, true); const b = request.body as any; requireValue(b && (b.enabled === undefined || typeof b.enabled === 'boolean'), '账号状态无效');
    await accounts.update(Number((request.params as any).id), b.enabled, b.password); return { ok: true };
  });
  app.put('/api/admin/accounts/:id/binding', async request => {
    auth(request, true); const uid = (request.body as any)?.uid;
    requireValue(uid === null || typeof uid === 'number', '绑定UID无效'); if (uid !== null) await health(uid);
    accounts.bind(Number((request.params as any).id), uid); return { ok: true };
  });
  app.get('/api/admin/workers', async request => {
    auth(request, true); const result = [];
    for (const name of await readdir(config.workerRegistry)) {
      if (!/^[1-9][0-9]{3,4}\.json$/.test(name)) continue;
      const uid = Number(name.slice(0, -5));
      try { await health(uid); result.push({ uid, ready: true }); } catch { result.push({ uid, ready: false }); }
    }
    return { workers: result };
  });
  app.post('/api/admin/provision', async request => {
    auth(request, true); const b = request.body as any;
    requireValue(b && typeof b.accountId === 'number' && accounts.get(b.accountId) && !accounts.get(b.accountId)!.admin && accounts.get(b.accountId)!.worker_uid === null, '需要未绑定的普通Web账号');
    const created = await jsonUpstream(config.managerSocket, 'POST', '/provision', { linuxUser: b.linuxUser, password: b.password });
    if (!created.workerPrepared) return { ...created, bound: false, error: 'Linux账号已创建，Worker准备未完成；保留UID，请勿重复创建' };
    try { await health(created.uid); accounts.bind(b.accountId, created.uid); }
    catch { return { ...created, bound: false, error: 'Linux账号已创建，但Worker健康检查/绑定未完成；保留结果，请勿重复创建' }; }
    return { ...created, bound: true };
  });
  app.addContentTypeParser(/^multipart\/form-data/, (request, payload, done) => {
    try { auth(request); done(null, payload); } catch (error) { done(error as Error); }
  });
  const mappings: [string, string, string][] = [
    ['GET', '/api/files', '/files'], ['POST', '/api/files/folder', '/files/folder'], ['POST', '/api/files/rename', '/files/rename'],
    ['POST', '/api/files/trash', '/files/trash'], ['GET', '/api/files/download', '/files/download'], ['POST', '/api/uploads', '/uploads'],
    ['GET', '/api/trash', '/trash'], ['POST', '/api/trash/restore', '/trash/restore'], ['GET', '/api/sessions', '/sessions'],
    ['GET', '/api/sessions/:id/events', '/sessions/:id/events'],
  ];
  for (const [method, url, target] of mappings) app.route({ method: method as any, url, handler: async (request, reply) => {
    const a = auth(request); requireValue(a.worker_uid !== null && !a.admin, '账号尚未绑定可用Worker', 409);
    const w = await registered(a.worker_uid);
    let route = target;
    if (target.includes(':id')) { const id = (request.params as any).id; requireValue(/^[a-f0-9]{64}$/.test(id), '会话ID无效'); route = target.replace(':id', id); }
    const qs = new URLSearchParams(); const query = request.query as any;
    for (const key of ['path', 'cursor']) if (query[key] !== undefined) { requireValue(typeof query[key] === 'string', '查询参数无效'); qs.set(key, query[key]); }
    if (qs.size) route += '?' + qs;
    const uploading = target === '/uploads';
    const response = await upstream(w.socket, method, route, uploading ? undefined : request.body, uploading ? { 'content-type': request.headers['content-type']! } : {}, uploading ? request.body as Readable : undefined);
    reply.code(response.statusCode || 502);
    for (const name of ['content-type', 'content-disposition', 'content-security-policy']) if (response.headers[name]) reply.header(name, response.headers[name]!);
    return reply.send(response);
  } });
  const io = new SocketServer(app.server, { serveClient: false, maxHttpBufferSize: 16 * 1024,
    allowRequest: (request, callback) => callback(null, audience === 'client' && (!request.headers.origin || (config.allowedOrigins ?? [(directLoopback({ raw: request, headers: request.headers }) ? 'http://' : 'https://') + request.headers.host]).includes(request.headers.origin))),
  });
  io.use((socket, next) => {
    const a = accounts.session(app.parseCookie(socket.handshake.headers.cookie || '').session);
    if (!a || a.admin || a.audience !== 'client') return next(new Error('未登录'));
    socket.data.token = app.parseCookie(socket.handshake.headers.cookie || '').session;
    socket.data.uid = a.worker_uid; socket.data.id = a.id; next();
  });
  io.on('connection', socket => {
    let last = '', busy = false;
    const timer = setInterval(async () => {
      if (busy) return; busy = true;
      try {
        const a = accounts.session(socket.data.token);
        if (!a || a.id !== socket.data.id || a.worker_uid !== socket.data.uid) { socket.disconnect(true); return; }
        if (a.admin || a.worker_uid === null) return;
        const w = await registered(a.worker_uid), result = await jsonUpstream(w.socket, 'GET', '/sessions');
        const fingerprint = createHash('sha256').update(JSON.stringify(result)).digest('hex');
        if (fingerprint !== last) { last = fingerprint; socket.emit('sessions.changed', result); }
      } catch { socket.emit('worker.unavailable'); } finally { busy = false; }
    }, 3000);
    socket.on('disconnect', () => clearInterval(timer));
  });
  let web: FileGuard | undefined;
  try { web = await new FileGuard(webRoot).init(); } catch { /* 未构建时API仍可测试，不能冒充已交付UI */ }
  app.get('/*', async (request, reply) => {
    if (request.url.startsWith('/api/')) return reply.code(404).send({ error: '接口不存在' });
    requireValue(web, '前端尚未构建', 503);
    const name = String((request.params as any)['*'] || 'index.html');
    if (name === 'index.html') reply.header('Cache-Control', 'no-store');
    const handle = await web.read(name);
    const ext = path.extname(name), types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
    reply.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    reply.type(types[ext] || 'application/octet-stream'); return reply.send(handle.createReadStream());
  });
  app.addHook('onClose', async () => { io.disconnectSockets(true); io.removeAllListeners(); accounts.close(); await web?.close(); });
  return app;
}
