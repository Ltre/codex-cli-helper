import cookie from '@fastify/cookie';
import { Server as SocketServer } from 'socket.io';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { readFile, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Accounts, clientDeviceCookie, unavailableReason, type Account } from './accounts.js';
import { AppError, equal, privateDirectory, requireValue, secret, type GatewayConfig, type WorkerConfig } from './common.js';
import { endJson, server } from './http.js';
import { FileGuard, parts } from './guard.js';
import { deployEnrollment } from './enrollment.js';
import { linuxUsers, managedCustomer, type LinuxUser } from './linux-users.js';
import { BusinessAudit } from './business-audit.js';
import { ClientActivity, type ActivityCursor, type ActivityKind } from './client-activity.js';
import { systemMetrics } from './system-metrics.js';
import { storagePrices, storagePriceVersion, trafficBlockBytes } from './milk-billing.js';
import { isPaidOperation, paidMessageOperation, PaidSlots } from './paid-slots.js';
import { CustomerTasks, type WorkEvent } from './work-meter.js';
import { TransferBilling, type MeteredTransfer } from './transfer-billing.js';
import { folderDownloadLimit, zipPrice } from './folder-archive.js';
import { compressionSpec } from './image-compression.js';
import { CompressionJobs } from './compression-jobs.js';
import { TaskSlots } from './task-slots.js';
import { milkPerYuan, RechargeTickets } from './recharge-tickets.js';
import { GeneralTickets } from './general-tickets.js';
import { CustomerFinance } from './customer-finance.js';
import { SqliteBackupArchive, isNativeDatabase } from './sqlite-maintenance.js';
import { SupportLinks } from './support-links.js';
import { Backups, coreBackupSources, type BackupSource } from './backups.js';
import type { BackupItem } from './backup-sources.js';
import { Webviews } from './webview.js';
import { addWebviewRoutes } from './webview-routes.js';
import { HomeStorageAlerts, homeStorageAlertInterval } from './home-storage-alerts.js';
import { CodexUsageLedger } from './codex-usage-ledger.js';
import { CodexPool, type PoolEnvironment } from './codex-pool.js';
import { isDailyQuotaPlan, ProQuota, type QuotaReading } from './pro-quota.js';
import { extensionViewer, type GatewayExtension } from '../../packages/gateway-extension.js';

const delegatedRoutes = new Set([
  'GET /api/account/environments', 'GET /api/account/balance', 'POST /api/account/resource-quote', 'PUT /api/account/temporary-credit',
  'GET /api/models',
  'GET /api/files', 'GET /api/files/changes', 'GET /api/files/download', 'POST /api/files/folder',
  'GET /api/files/local-content', 'PUT /api/files/local-content', 'POST /api/files/rename', 'DELETE /api/files/item',
  'POST /api/sessions', 'PUT /api/sessions/:id/title', 'GET /api/sessions/:id/workspace', 'GET /api/sessions/:id/events',
  'GET /api/sessions/:id/live', 'GET /api/sessions/:id/operations/:operation', 'POST /api/sessions/:id/messages',
  'GET /api/sessions/:id/paid-slot', 'POST /api/sessions/:id/paid-slot', 'DELETE /api/sessions/:id/paid-slot',
]);

// A tunnel preserves a literal loopback Host. Reverse proxies must not qualify for enrollment.
export function directLoopback(request: any) {
  const address = request.raw?.socket?.remoteAddress;
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address) && /^(?:127\.0\.0\.1|localhost)(?::[1-9][0-9]{0,4})?$/i.test(request.headers.host ?? '') &&
    !Object.keys(request.headers).some(k => k.startsWith('x-forwarded-') || ['forwarded', 'via', 'x-real-ip'].includes(k));
}
export async function gateway(config: GatewayConfig, webRoot = path.resolve('dist/web'), audience: 'client' | 'admin' = 'client', enrollmentAccess = deployEnrollment, identities: () => Promise<LinuxUser[]> = linuxUsers, extension?: () => Promise<GatewayExtension>) {
  await privateDirectory(config.stateDir);
  const app = server(true), accounts = new Accounts(path.join(config.stateDir, 'accounts.sqlite'));
  if (audience === 'admin') {
    const slowReads = new Map<string, number>();
    app.addHook('onSend', async (request, reply, payload) => {
      const route = request.routeOptions.url;
      if (request.method === 'GET' && route?.startsWith('/api/admin/')) {
        const duration = reply.elapsedTime;
        const existing = reply.getHeader('Server-Timing');
        reply.header('Server-Timing', (existing ? `${existing}, ` : '') + `admin;dur=${duration.toFixed(1)}`);
        const now = Date.now();
        if (duration >= 1000 && now - (slowReads.get(route) ?? 0) >= 60_000) {
          slowReads.set(route, now);
          console.info('Slow admin read: %s (%d ms, HTTP %d)', route, Math.round(duration), reply.statusCode);
        }
      }
      return payload;
    });
  }
  const audit = new BusinessAudit(accounts.db);
  const activity = new ClientActivity(accounts.db);
  const milkBilling = accounts.milkBilling;
  const tasks = new CustomerTasks(accounts.db, milkBilling);
  const transfers = new TransferBilling(accounts.db, milkBilling);
  const compression = new CompressionJobs(accounts.db, milkBilling, async (owner, method, route, body) => {
    const worker = await registered(owner.uid);
    return jsonUpstream(worker.socket, method, route, body, { 'x-codex-environment': owner.environment }, route.endsWith('/quote') ? 45_000 : 5000);
  });
  const taskSlots = new TaskSlots(accounts.db, accounts.milkBilling);
  accounts.db.exec(`CREATE TABLE IF NOT EXISTS subagent_read_marks(
    account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    environment TEXT NOT NULL REFERENCES environment_bindings(id) ON DELETE CASCADE,
    session TEXT NOT NULL, child TEXT NOT NULL, marker TEXT NOT NULL, PRIMARY KEY(account,environment,session,child));`);
  const runtimeSlots = accounts.runtimeSlots;
  const finance = new CustomerFinance(accounts.db, runtimeSlots, () => milkBilling.prices().prices.rental);
  const sqliteBackups = new SqliteBackupArchive(config.stateDir);
  const recharge = new RechargeTickets(accounts.db, runtimeSlots, milkBilling, taskSlots);
  const generalTickets = new GeneralTickets(accounts.db);
  const usageLedger = new CodexUsageLedger(accounts.db);
  const dailyQuota = new ProQuota(accounts.db);
  const support = new SupportLinks(accounts);
  const webviews = new Webviews();
  const previewCleanup = audience === 'client' ? setInterval(() => webviews.expire(), 60_000) : undefined;
  previewCleanup?.unref();
  let backupManager: Promise<Backups> | undefined;
  const backups = () => backupManager ??= Backups.create(config.stateDir, {
    core: coreBackupSources(accounts.db, { ...config }), user: userBackupSources,
  }).catch(error => { backupManager = undefined; throw error; });
  const usableEnvironments = (accountId: number) => {
    const allowed = runtimeSlots.active(accountId);
    return accounts.environments(accountId).filter(environment => allowed.has(environment.id));
  };
  const collecting = new Set<string>();
  async function collectTasks() {
    await Promise.all(tasks.sources().map(async source => {
      if (collecting.has(source.environment)) return;
      collecting.add(source.environment);
      try {
        const worker = await registered(source.uid);
        const current = await jsonUpstream(worker.socket, 'GET', '/internal/work-events?after=' + tasks.cursor(source.environment),
          undefined, { 'x-codex-environment': source.environment });
        for (const event of current.records as WorkEvent[]) {
          const paid = event.kind === 'start' && event.bytes === 1;
          const slotSource = event.kind === 'start' && event.bytes === 2 ? 'rented'
            : paid ? paidSlots.source(source.account, source.environment, event.session, event.operation ?? undefined) : undefined;
          if (event.kind === 'sent') milkBilling.rewardActivity(source.account, event.at);
          tasks.apply(source, event, paid || slotSource === 'rented', slotSource);
          if (event.operation && (event.kind === 'finish' || event.kind === 'release'))
            taskSlots.release(source.account, source.environment, event.operation);
        }
      } catch { /* Leave the cursor at the last durable event. */ }
      finally { collecting.delete(source.environment); }
    }));
  }
  const paidSlots = new PaidSlots(accounts.db, milkBilling, async (slot, start) => {
    const worker = await registered(slot.uid);
    const headers = { 'x-codex-environment': slot.environment, 'x-codex-model-policy': JSON.stringify(accounts.modelPolicy(slot.account_id)) };
    if (start) {
      try {
        const permit = await admitDailyQuota(worker.socket, slot.environment);
        if (permit) Object.assign(headers, { 'x-codex-quota-permit': permit });
      } catch (error) {
        if (error instanceof AppError && error.code === 'PRO_QUOTA_LIMIT') {
          const saved = await jsonUpstream(worker.socket, 'GET', '/internal/paid-turns/' + slot.id, undefined, headers);
          return saved.state === 'ready' ? { state: 'failed', failure: error.message } : saved;
        }
        throw error;
      }
    }
    return jsonUpstream(worker.socket, start ? 'POST' : 'GET', '/internal/paid-turns/' + slot.id,
      start ? {} : undefined, headers);
  }, slot => {
    const account = accounts.get(slot.account_id);
    return !!account && !unavailableReason(account) && usableEnvironments(slot.account_id)
      .some(environment => environment.id === slot.environment && environment.uid === slot.uid);
  });
  const paidTimer = audience === 'client' ? setInterval(() => {
    void paidSlots.tick().catch(() => {});
    void collectTasks().catch(() => {});
  }, 1500) : undefined;
  paidTimer?.unref();
  const transferTimer = audience === 'client' ? setInterval(() => transfers.expire(Date.now() - 24 * 60 * 60_000), 60_000) : undefined;
  transferTimer?.unref();
  const compressionTimer = audience === 'client' ? setInterval(() => { void compression.tick().catch(() => {}); }, 2000) : undefined;
  compressionTimer?.unref();
  const runtimeBilling = audience === 'client' ? setInterval(() => {
    try { runtimeSlots.tick(); } catch { /* Keep the durable billing cursor available for retry. */ }
    try { milkBilling.releaseMonthly(); } catch { /* Retry due credits on the next tick. */ }
  }, 60_000) : undefined;
  runtimeBilling?.unref();
  const ticketNotify = audience === 'client' ? setInterval(() => {
    void recharge.notify().catch(() => {});
    void generalTickets.notify().catch(() => {});
  }, 8000) : undefined;
  ticketNotify?.unref();
  await app.register(cookie);
  const cookieName = audience === 'admin' ? 'admin_session' : 'session';
  const extensionCredential = extension && secret();
  const deviceGrants = new Map<string, { expires: number; boundAt: number | null }>();
  const clientKind = (request: { headers: Record<string, unknown> }) =>
    request.headers['x-codex-client'] === 'desktop' || String(request.headers['user-agent'] ?? '').startsWith('Go-http-client/') ? 'desktop' : 'web';
  const canEnroll = async (request: any) => audience === 'admin' && directLoopback(request) && await enrollmentAccess(request);
  const publicAccount = (a: Account) => {
    const reason = a.admin ? '' : unavailableReason(a);
    return { id: a.id, username: a.admin ? '管理员' : a.username, admin: !!a.admin, enabled: !reason, reason,
      ...(reason || a.admin ? {} : { milk: a.milk, totpEnabled: !!a.totp_secret }),
      ...(!reason && !a.admin && a.totp_secret ? { totpCount: accounts.totpCount(a) } : {}),
      environments: a.admin || reason ? [] : usableEnvironments(a.id).map((item, index) => ({ id: item.id, label: item.label || `运行环境 ${index + 1}` })),
      totpSetupRequired: !!a.admin && !a.totp_secret };
  };
  const setSession = (request: any, reply: any, result: Omit<ReturnType<Accounts['loginClientTotp']>, 'device'> & { device?: string }) => {
    const cookieOptions = { httpOnly: true, secure: !directLoopback(request) && config.secureCookie !== false, sameSite: 'strict' as const, maxAge: result.maxAge };
    reply.setCookie(cookieName, result.token, { ...cookieOptions, path: '/' });
    if (result.device) reply.setCookie(clientDeviceCookie(result.account.username), result.device, { ...cookieOptions, path: '/api/login' });
    return { account: publicAccount(result.account), csrf: result.csrf };
  };
  const buckets = new Map<string, { n: number; until: number }>();
  const loggedSessionFailure = new Map<string, number>();
  app.addHook('preHandler', async (request, reply) => {
    const route = request.routeOptions.url || '';
    if (route.startsWith('/api/')) {
      const shared = ['/api/login', '/api/me', '/api/logout', '/api/bootstrap', '/api/web/build-version'].includes(route);
      requireValue(shared || (audience === 'admin' ? route.startsWith('/api/admin/') : !route.startsWith('/api/admin/')), '此入口不提供该接口', 404);
    }
    if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'private, no-store');
    const probe = request.headers['x-web-session-probe'];
    if (route === '/api/me' && typeof probe === 'string' && /^[a-f0-9-]{36}$/.test(probe))
      reply.header('x-web-session-probe', probe);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && request.headers.origin) {
      const origin = request.headers.origin;
      requireValue((config.allowedOrigins ?? [(directLoopback(request) ? 'http://' : 'https://') + request.headers.host]).includes(origin), '请求来源不允许', 403);
    }
    if (request.method === 'POST' && (['/api/login', '/api/bootstrap', '/api/support/redeem'].includes(route) || route.includes('/totp/'))) {
      const now = Date.now(), key = request.ip, prior = buckets.get(key), b = !prior || prior.until < now ? { n: 0, until: now + 60_000 } : prior;
      requireValue(++b.n <= 10, '尝试过于频繁，请稍后重试', 429); buckets.set(key, b);
      if (buckets.size > 5000) for (const [k, v] of buckets) if (v.until < now) buckets.delete(k);
    }
  });
  function auth(request: any, admin = false, allowSetup = false, allowUnavailable = false) {
    const delegation = request.headers['x-codex-service-credential'];
    if (delegation !== undefined) {
      requireValue(!admin && audience === 'client' && directLoopback(request) && !!extensionCredential &&
        typeof delegation === 'string' && equal(delegation, extensionCredential) &&
        delegatedRoutes.has(request.method + ' ' + request.routeOptions.url), '服务身份校验失败', 403);
      const id = Number(request.headers['x-codex-customer-id']);
      const customer = Number.isSafeInteger(id) && accounts.get(id);
      requireValue(customer && !customer.admin && (allowUnavailable || !unavailableReason(customer)), '客户账号不可用', 403);
      return { ...customer, audience: 'client', csrf: '', mfa: 0 };
    }
    const token = request.cookies[cookieName];
    const a = accounts.session(token);
    if (!a || a.audience !== audience || !!a.admin !== (audience === 'admin')) {
      if (request.routeOptions.url === '/api/me' && audience === 'client' && request.headers['x-web-session-probe']) {
        const reason = token ? 'unknown_or_expired_session' : 'session_cookie_missing', now = Date.now();
        if (now - (loggedSessionFailure.get(reason) ?? 0) >= 60_000) {
          loggedSessionFailure.set(reason, now);
          console.info('Customer session verification:', reason);
        }
      }
      throw new AppError(401, '请先登录', audience === 'client' && !token ? 'WEB_SESSION_MISSING' : 'WEB_SESSION_EXPIRED');
    }
    requireValue(!a.admin || a.mfa || allowSetup, '请先通过SSH隧道完成TOTP绑定', 403);
    if (admin) requireValue(a.admin, '需要管理员权限', 403);
    const csrf = request.headers['x-csrf-token'];
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      if (!a.admin && typeof csrf === 'string' && csrf && !equal(csrf, a.csrf))
        throw new AppError(403, '请求校验失败', 'WEB_IDENTITY_CHANGED');
      requireValue(typeof csrf === 'string' && equal(csrf, a.csrf), '请求校验失败', 403);
    }
    else if (!a.admin && request.routeOptions.url !== '/api/me' && typeof csrf === 'string' && csrf && !equal(csrf, a.csrf))
      throw new AppError(409, '当前浏览器的登录账号已切换', 'WEB_IDENTITY_CHANGED');
    const reason = !a.admin && !allowUnavailable ? unavailableReason(a) : '';
    if (reason) throw new AppError(403, reason, 'ACCOUNT_UNAVAILABLE');
    return a;
  }
  function clientEnvironment(accountId: number, selected: unknown) {
    requireValue(typeof selected === 'string' && /^[a-f0-9]{32}$/.test(selected), '须指定有效运行环境', 403);
    const match = usableEnvironments(accountId).find(item => item.id === selected);
    requireValue(match, '该运行环境未绑定或已解绑', 403);
    return match;
  }
  async function registered(uid: number) {
    requireValue(Number.isInteger(uid) && uid >= 1000 && uid < 65534, 'Worker无效');
    const file = path.join(config.workerRegistry, uid + '.json'), s = await lstat(file);
    requireValue(s.isFile() && !s.isSymbolicLink() && (!process.getuid || s.uid === 0) && (s.mode & 0o022) === 0, 'Worker配置不可信', 503);
    const worker = JSON.parse(await readFile(file, 'utf8')) as WorkerConfig;
    requireValue(worker.uid === uid && worker.socket === '/run/codex-web-monitor/worker-' + uid + '.sock', 'Worker配置不匹配', 503);
    return worker;
  }
  let closing = false;
  async function cleanUploadChunks() {
    for (const file of await readdir(config.workerRegistry)) {
      if (closing) break;
      if (!/^[1-9][0-9]{3,4}\.json$/.test(file)) continue;
      try {
        const worker = await registered(Number(file.slice(0, -5)));
        await jsonUpstream(worker.socket, 'POST', '/internal/uploads/cleanup', {});
      } catch { /* An offline worker also cleans its own abandoned parts when it next starts. */ }
    }
  }
  const uploadCleanup = audience === 'client' ? setInterval(() => { void cleanUploadChunks().catch(() => {}); }, 24 * 60 * 60_000) : undefined;
  uploadCleanup?.unref();
  async function upstream(socketPath: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {},
    stream?: Readable, timeout = 120_000, signal?: AbortSignal) {
    return new Promise<IncomingMessage>((resolve, reject) => {
      const req = httpRequest({ socketPath, method, path: url, headers, timeout, signal }, resolve);
      req.on('error', error => reject(error instanceof AppError ? error : new AppError(503, '目标服务未就绪')));
      req.on('timeout', () => req.destroy(new Error('timeout')));
      if (stream) { stream.on('error', error => req.destroy(error)); stream.pipe(req); }
      else if (body !== undefined) endJson(req, body);
      else req.end();
    });
  }
  async function jsonUpstream(socket: string, method: string, url: string, body?: unknown, headers?: Record<string, string>, timeout?: number, signal?: AbortSignal) {
    return readUpstreamJson(await upstream(socket, method, url, body, headers, undefined, timeout, signal));
  }
  async function readUpstreamJson(response: IncomingMessage) {
    let data = '';
    for await (const chunk of response) { data += chunk.toString(); requireValue(data.length <= 2 * 1024 ** 2, '上游响应过大', 502); }
    let parsed; try { parsed = JSON.parse(data); } catch { throw new AppError(502, '服务响应无效'); }
    if (response.statusCode! >= 400) throw new AppError(response.statusCode || 502, parsed.error || '服务操作失败', parsed.code);
    return parsed;
  }
  async function userBackupSources(id: string, sources: BackupSource[], cleanup: (() => Promise<void>)[]) {
    const users = (await identities()).filter(managedCustomer);
    for (const user of users) {
      const worker = await registered(user.uid), route = '/internal/backup/' + id;
      cleanup.push(async () => { await jsonUpstream(worker.socket, 'DELETE', route, undefined, undefined, 5000); });
      const response = await upstream(worker.socket, 'GET', route, undefined, {}, undefined, 90_000);
      if (response.statusCode !== 200) await readUpstreamJson(response);
      const decoder = new StringDecoder('utf8');
      const paths = new Set<string>();
      let pending = '', complete = false, nextIndex = 0;
      for await (const chunk of response) {
        pending += decoder.write(chunk);
        let newline: number;
        while ((newline = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          requireValue(!complete && line.length <= 8192 && sources.length < 300_000, '备份文件清单超出支持范围', 502);
          const item = JSON.parse(line) as BackupItem & { complete?: true; error?: string };
          if (typeof item.error === 'string') throw new AppError(409, item.error);
          if (item.complete === true) { complete = true; continue; }
          parts(item.path);
          requireValue(!paths.has(item.path) && Number.isSafeInteger(item.size) && item.size >= 0 &&
            (item.index === null && item.size === 0 || item.index === nextIndex), '备份源返回无效文件清单', 502);
          paths.add(item.path);
          const source: BackupSource = { path: `users/${user.uid}/${item.path}`, size: item.size };
          if (item.index !== null) {
            nextIndex++;
            source.read = async (offset, length) => {
              const file = await upstream(worker.socket, 'GET', `${route}/file/${item.index}?offset=${offset}&length=${length}`,
                undefined, {}, undefined, 30_000);
              if (file.statusCode !== 200) await readUpstreamJson(file);
              const data = Buffer.alloc(length);
              let received = 0;
              for await (const bytes of file) {
                requireValue(received + bytes.length <= length, '备份分段大小不一致', 502);
                received += bytes.copy(data, received);
              }
              requireValue(received === length, '备份分段读取未完成', 502);
              return data;
            };
          }
          sources.push(source);
        }
        requireValue(pending.length <= 8192, '备份文件清单超出支持范围', 502);
      }
      requireValue(complete && !pending && !decoder.end(), '运行环境备份清单未读完（UID ' + user.uid + '）', 502);
    }
  }
  const health = async (uid: number, timeout?: number, signal?: AbortSignal) => {
    const w = await registered(uid), result = await jsonUpstream(w.socket, 'GET', '/health', undefined, undefined, timeout, signal);
    requireValue(result.ok && result.uid === uid, 'Worker实际UID不匹配', 503); return w;
  };
  function readActivityCursor(query: any): ActivityCursor | undefined {
    if (query.occurred === undefined && query.id === undefined) return;
    const occurred = Number(query.occurred);
    requireValue(Number.isSafeInteger(occurred) && occurred > 0 && typeof query.id === 'string' && /^[a-f0-9]{32}$/.test(query.id), '活动查询游标无效');
    return { occurred, id: query.id };
  }
  async function collectLogins(accountId: number, env: { id: string; uid: number }, before?: ActivityCursor) {
    const w = await registered(env.uid);
    const suffix = before ? '?' + new URLSearchParams({ occurred: String(before.occurred), id: before.id }) : '';
    const result = await jsonUpstream(w.socket, 'GET', '/activity/logins' + suffix, undefined, { 'x-codex-environment': env.id });
    requireValue(Array.isArray(result.records), '登录记录不可用', 502);
    for (const row of result.records) {
      if (row.kind === 'codex_login' && row.environment === env.id && /^[a-f0-9]{32}$/.test(row.id) && Number.isSafeInteger(row.occurred) && row.occurred > 0) {
        activity.record(String(accountId), 'codex_login', env.id, row.occurred, row.id, row.ip);
      }
    }
  }
  async function webRelease() {
    requireValue(web, '前端尚未构建', 503);
    const handle = await web.read('web-release.json');
    try { return JSON.parse(await handle.readFile('utf8')) as { web_build_id?: string; profile?: string }; }
    finally { await handle.close(); }
  }
  const loginImports = new Map<string, number>();
  app.get('/api/bootstrap', async request => ({ required: audience === 'admin' && !accounts.adminConfigured(), surface: audience, enrollmentAllowed: await canEnroll(request) }));
  app.get('/api/web/build-version', async (_request, reply) => {
    const { web_build_id, profile } = await webRelease();
    return reply.header('Cache-Control', 'no-store').send({ web_build_id, profile });
  });
  app.post('/api/login', async (request, reply) => {
    const body = request.body as any; requireValue(body, '请求无效');
    const result = audience === 'admin' ? accounts.loginAdmin(body.totp)
      : body.challenge !== undefined ? accounts.loginClientTotp(body.challenge, body.totp) : await accounts.login(body.username, body.password, true,
        typeof body.username === 'string' ? request.cookies[clientDeviceCookie(body.username)] : undefined);
    if ('challenge' in result) return { totpRequired: true, challenge: result.challenge };
    if (audience === 'client') {
      const desktop = clientKind(request) === 'desktop';
      const kind = unavailableReason(result.account) ? 'restricted_login' : desktop ? 'desktop_login' : 'web_login';
      if (kind === 'web_login' && milkBilling.rewardFirstWebLogin(result.account.id)) result.account = accounts.get(result.account.id)!;
      activity.record(String(result.account.id), kind, '', undefined, undefined, request.ip);
      const remembered = 'device' in result && typeof result.device === 'string'
        ? result.device : request.cookies[clientDeviceCookie(result.account.username)];
      accounts.trackDevice(result.token, clientKind(request), request.headers['user-agent'] ?? '', request.ip, true, remembered);
    }
    return setSession(request, reply, result);
  });
  app.get('/api/me', async (request, reply) => {
    const a = auth(request, false, true, true);
    reply.header('Cache-Control', 'private, no-store');
    if (!a.admin) {
      activity.touch(String(a.id));
      accounts.trackDevice(request.cookies[cookieName]!, clientKind(request), request.headers['user-agent'] ?? '', request.ip);
    }
    return { account: publicAccount(a), csrf: a.csrf };
  });
  app.get('/api/account/milk', async request => {
    const a = auth(request);
    return { ...milkBilling.wallet(a.id), entries: milkBilling.statement(a.id), ...milkBilling.storageOptions(a.id),
      storage: [...storagePrices.entries()].map(([bytes, amount]) => ({ bytes, amount })) };
  });
  app.get('/api/account/milk/statement', async request => {
    const account = auth(request), { page } = request.query as { page?: string };
    return milkBilling.statementPage(account.id, Number(page));
  });
  app.get('/api/account/balance', async request => milkBilling.wallet(auth(request).id));
  app.get('/api/account/environments', async request => ({ environments: publicAccount(auth(request)).environments }));
  app.get('/api/account/task-slots', async request => taskSlots.view(auth(request).id));
  app.post('/api/account/resource-quote', async request => {
    const account = auth(request), environment = clientEnvironment(account.id, (request.query as any).environment);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const count = (key: string) => {
      const value = body[key] ?? 0;
      requireValue(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000_000, '资源估算参数无效');
      return value;
    };
    const turns = count('turns'), commentary = count('commentary'), bytes = count('bytes');
    const files = count('files'), directories = count('directories'), downloads = count('downloads');
    const reserve = count('reserve'), immediate = count('immediate');
    const { prices, version } = milkBilling.prices();
    const worker = await registered(environment.uid);
    const [storage, disk] = await Promise.all([
      jsonUpstream(worker.socket, 'GET', '/files/capacity', undefined, { 'x-codex-storage-quota': String(account.storage_quota) }),
      jsonUpstream(worker.socket, 'GET', '/internal/storage-room'),
    ]);
    const billing = {
      messages: turns * (prices.sent + prices.final) + commentary * prices.commentary,
      transfer: downloads * prices.transfer + Math.ceil(bytes / trafficBlockBytes) * prices.download,
      zip: zipPrice(bytes, files, directories, prices),
      slots: reserve * prices.reserve + immediate * prices.immediate,
      messageHold: Math.max(15, prices.sent + prices.final),
    };
    return { version, billing, wallet: milkBilling.wallet(account.id), slots: taskSlots.view(account.id),
      publicSlots: paidSlots.publicUsage(), slotPrices: { reserve: prices.reserve, immediate: prices.immediate },
      storage: { ...storage, remaining: Math.max(0, Math.min(Number(disk.free), Number(storage.total) - Number(storage.used))) } };
  });
  app.put('/api/account/temporary-credit', async request => {
    const account = auth(request);
    requireValue(request.headers['x-codex-service-credential'], '须使用服务身份', 403);
    const { key, limit } = (request.body ?? {}) as Record<string, unknown>;
    requireValue(isPaidOperation(key) && (limit === null || typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 0 && limit <= 1_000_000),
      '临时信用额度参数无效');
    return { credit: milkBilling.setTemporaryCredit(account.id, key, limit) };
  });
  app.get('/api/account/monthly-plans', async request => milkBilling.monthlyPeriods(auth(request).id));
  app.get('/api/account/activity-rewards', async request => milkBilling.activity(auth(request).id));
  app.post('/api/account/totp-reminder', async request => {
    const account = auth(request), { snooze, later } = (request.body ?? {}) as Record<string, unknown>;
    requireValue(snooze === undefined || snooze === true, '提醒设置无效');
    if (later !== undefined) {
      requireValue(snooze === undefined && typeof later === 'number' && Number.isSafeInteger(later) && later > 0, '提醒设置无效');
      return accounts.totpReminder(account.id, { later });
    }
    return accounts.totpReminder(account.id, snooze === true ? { snooze: true } : undefined);
  });
  app.get('/api/account/recharge', async request => {
    const customer = auth(request);
    return { ...recharge.publicConfig(), currentSlots: runtimeSlots.view(customer.id).current };
  });
  app.get('/api/account/recharge-tickets', async request => recharge.customerList(auth(request).id, (request.query as any)?.page));
  app.get('/api/account/recharge-tickets/:id', async (request, reply) =>
    reply.header('Cache-Control', 'private, no-store').send(recharge.detail((request.params as any).id, auth(request).id)));
  app.post('/api/account/recharge/slot-quote', async request => {
    const customer = auth(request), body = request.body as any;
    requireValue(recharge.publicConfig().qr, '该功能未开放', 409);
    const quote = runtimeSlots.quote(customer.id, body?.slots, body?.months);
    return { ...quote, yuan: quote.total / milkPerYuan, milkPerYuan };
  });
  app.post('/api/account/recharge', { bodyLimit: 12 * 1024 ** 2 }, async request => {
    const customer = auth(request);
    const ticket = await recharge.submit(customer.id, customer.username, request.body);
    void recharge.notify().catch(() => {});
    return ticket;
  });
  app.get('/api/admin/operations', async request => { auth(request, true); return recharge.adminConfig(); });
  app.put('/api/admin/operations', { bodyLimit: 3 * 1024 ** 2 }, async request => {
    const actor = auth(request, true);
    return audit.start(actor.id, '运营信息', {}, request.ip).run('更新收款码及通知配置', () => recharge.configure((request.body as any) ?? {}));
  });
  app.get('/api/admin/operations/activity-rewards', async request => { auth(request, true); return milkBilling.activityPolicy(); });
  app.get('/api/admin/operations/prices', async request => { auth(request, true); return milkBilling.prices(); });
  app.put('/api/admin/operations/prices', async request => {
    const admin = auth(request, true);
    return audit.start(admin.id, '运营信息', {}, request.ip).run('更新计费参数', () => milkBilling.setPrices(request.body));
  });
  app.get('/api/account/prices', async request => { auth(request); return milkBilling.prices(); });
  app.put('/api/admin/operations/activity-rewards', async request => {
    const admin = auth(request, true), { hours, amount } = (request.body ?? {}) as Record<string, unknown>;
    return audit.start(admin.id, '运营信息', {}, request.ip).run('更新活跃奖励发放策略', () => milkBilling.setActivityPolicy(hours, amount));
  });
  app.get('/api/admin/recharge-tickets', async request => { auth(request, true); return recharge.list(); });
  app.get('/api/admin/recharge-tickets/:id', async request => {
    auth(request, true); return recharge.detail((request.params as any).id);
  });
  app.get('/api/admin/recharge-tickets/:id/projects/:kind', async request => {
    auth(request, true);
    const { id, kind } = request.params as { id: string; kind: string };
    return recharge.project(id, kind);
  });
  app.post('/api/admin/recharge-tickets/:id/projects/:kind', async request => {
    const actor = auth(request, true), { id, kind } = request.params as { id: string; kind: string };
    const order = recharge.project(id, kind);
    return audit.start(actor.id, '充值工单', accountTarget(order.account), request.ip).run('核对收款并代办充值项目',
      async () => recharge.fulfill(id, kind, request.body));
  });
  app.get('/api/admin/recharge-tickets/:id/runtime-quote', async request => {
    auth(request, true);
    const target = (request.query as any).slots;
    return recharge.runtimeQuote((request.params as any).id, target === undefined ? undefined : Number(target));
  });
  app.post('/api/admin/recharge-tickets/:id/runtime', async request => {
    const actor = auth(request, true), id = (request.params as any).id, body = request.body as any;
    const order = recharge.runtimeOrder(id);
    requireValue(typeof body?.yuan === 'number', '请核对槽位租用实收金额');
    requireValue(body.note === undefined || typeof body.note === 'string' && body.note.length <= 1500, '处理备注不能超过 1500 字');
    return audit.start(actor.id, '充值工单', accountTarget(order.account), request.ip).run('确认到账并代办运行环境槽位', () => {
      return runtimeSlots.purchase(order.account, { operation: id, slots: body.slots ?? order.slots, months: order.months, expected: body.expected, expectedDetails: body.expectedDetails },
        { reference: order.reference, yuan: body.yuan, milkPerYuan }, () => recharge.saveHandling(id, 'runtime', body.note ?? ''));
    });
  });
  app.put('/api/admin/recharge-tickets/:id', async request => {
    const actor = auth(request, true), body = request.body as any;
    return audit.start(actor.id, '充值工单', {}, request.ip).run('确认充值工单处理结果',
      () => recharge.resolve((request.params as any).id, body?.status, body?.note));
  });
  app.get('/api/account/runtime-slots', async request => runtimeSlots.view(auth(request).id));
  app.post('/api/account/runtime-slots/application', { bodyLimit: 8192 }, async request => {
    const customer = auth(request);
    const ticket = generalTickets.submit(customer.id, customer.username, 'environment', request.body);
    void generalTickets.notify().catch(() => {});
    return ticket;
  });
  app.get('/api/admin/general-tickets', async request => {
    auth(request, true);
    return generalTickets.list((request.query as { page?: string }).page);
  });
  app.put<{ Params: { id: string }; Body: { status?: unknown; note?: unknown } }>(
    '/api/admin/general-tickets/:id', { bodyLimit: 8192 }, async request => {
      const actor = auth(request, true);
      const { id } = request.params;
      const ticket = generalTickets.detail(id);
      const { status, note } = request.body ?? {};
      return audit.start(actor.id, '通用工单', accountTarget(ticket.account), request.ip).run('确认通用工单处理结果',
        () => generalTickets.resolve(id, status, note));
    });
  app.post('/api/account/runtime-slots/quote', async request => {
    const body = request.body as any;
    return runtimeSlots.quote(auth(request).id, body?.slots, body?.months, Date.now(), body?.cancelFrom);
  });
  app.post('/api/account/runtime-slots/purchase', async request =>
    runtimeSlots.purchase(auth(request).id, (request.body as any) ?? {}));
  app.put('/api/account/runtime-slots/:environment', async request =>
    runtimeSlots.assign(auth(request).id, (request.params as any).environment, (request.body as any)?.slot));
  app.post('/api/transfers', async request => {
    const account = auth(request), body = request.body as any;
    const environment = clientEnvironment(account.id, (request.query as any).environment);
    requireValue(environment, '运行环境未绑定', 409);
    const transfer = transfers.start(body?.id, account.id, environment.id, body?.direction, body?.expected);
    return { id: transfer.id };
  });
  app.post('/api/transfers/:id/end', async request => {
    const account = auth(request), environment = clientEnvironment(account.id, (request.query as any).environment);
    requireValue(environment, '运行环境未绑定', 409);
    transfers.finish(transfers.check((request.params as any).id, account.id, environment.id));
    return { ok: true };
  });
  app.get('/api/files/compression', async request => {
    const account = auth(request), selected = clientEnvironment(account.id, (request.query as any).environment);
    requireValue(selected, '运行环境未绑定', 409);
    return { jobs: compression.list({ account: account.id, environment: selected.id, uid: selected.uid }),
      rate: milkBilling.prices().prices.image };
  });
  app.post('/api/files/compression', async request => {
    const account = auth(request), selected = clientEnvironment(account.id, (request.query as any).environment), body = request.body as any;
    requireValue(selected, '运行环境未绑定', 409);
    return compression.submit({ account: account.id, environment: selected.id, uid: selected.uid }, body?.id,
      compressionSpec(body), account.storage_quota, () => {
        requireValue(auth(request).id === account.id && clientEnvironment(account.id, selected.id)?.uid === selected.uid,
          '运行环境已变更', 409);
      }, body.expectedRate);
  });
  app.delete<{ Params: { id: string } }>('/api/files/compression/:id', async request => {
    const account = auth(request), selected = clientEnvironment(account.id, (request.query as any).environment);
    requireValue(selected, '运行环境未绑定', 409);
    return compression.cancel({ account: account.id, environment: selected.id, uid: selected.uid }, request.params.id);
  });
  app.delete<{ Params: { id: string } }>('/api/files/compression/:id/record', async request => {
    const account = auth(request), selected = clientEnvironment(account.id, (request.query as any).environment);
    requireValue(selected, '运行环境未绑定', 409);
    return compression.clear({ account: account.id, environment: selected.id, uid: selected.uid }, request.params.id);
  });
  app.post('/api/account/storage/expand', async request => {
    const a = auth(request), body = request.body as any;
    requireValue(body?.version === storagePriceVersion, '扩容价格已变化，请刷新后重试', 409);
    requireValue(typeof body.id === 'string' && /^[a-f0-9-]{36}$/i.test(body.id) &&
      Number.isSafeInteger(body.current) && storagePrices.has(body.target) && body.target > body.current, '扩容参数无效');
    const active = milkBilling.storageOptions(a.id);
    if (active.quota !== body.current) return milkBilling.purchaseStorage(a.id, body.id, body.current, body.target, body.version);
    requireValue(active.options.some(option => option.bytes === body.target), '该容量无法自助扩容，请联系管理员', 409);
    const environments = usableEnvironments(a.id);
    requireValue(environments.length, '请先绑定运行环境', 409);
    for (const environment of environments) {
      const worker = await registered(environment.uid);
      const status = await jsonUpstream(worker.socket, 'GET', '/internal/storage-room');
      requireValue(Number(status.free) >= body.target - body.current, '运行环境所在磁盘空间不足，无法扩容', 507);
    }
    auth(request);
    requireValue(usableEnvironments(a.id).map(env => env.id).join(',') === environments.map(env => env.id).join(','),
      '已绑定的运行环境发生变化，请重新确认', 409);
    return milkBilling.purchaseStorage(a.id, body.id, body.current, body.target, body.version);
  });
  app.get('/api/admin/quota/reserve-slots', async request => { auth(request, true); return milkBilling.reserveSlotCap(); });
  app.get<{ Querystring: { page?: string } }>('/api/admin/backups', async request => {
    auth(request, true);
    return (await backups()).view(request.query.page);
  });
  app.put<{ Params: { kind: string }; Body: Record<string, unknown> }>('/api/admin/backups/:kind/destination', async request => {
    const actor = auth(request, true);
    const { kind } = request.params;
    return audit.start(actor.id, '对象存储备份', {}, request.ip).run('验证并保存 S3 目的地', async () => (await backups()).configure(kind, request.body));
  });
  app.post<{ Params: { kind: string } }>('/api/admin/backups/:kind/start', async request => {
    const actor = auth(request, true);
    return audit.start(actor.id, '对象存储备份', {}, request.ip).run('启动备份任务', async () => (await backups()).start(request.params.kind));
  });
  app.post<{ Params: { id: string } }>('/api/admin/backups/:id/cleanup', async request => {
    const actor = auth(request, true);
    return audit.start(actor.id, '对象存储备份', {}, request.ip).run('清理失败备份产生的对象', async () => (await backups()).clean(request.params.id));
  });
  app.post('/api/admin/backups/recovery-key', async (request, reply) => {
    const actor = auth(request, true);
    reply.header('Cache-Control', 'no-store');
    return audit.start(actor.id, '对象存储备份', {}, request.ip).run('读取备份恢复密钥', async () => ({ key: (await backups()).recoveryKey() }));
  });
  app.get('/api/admin/accounts/:id/payment', async request => {
    auth(request, true);
    return milkBilling.paymentOptions(Number((request.params as any).id));
  });
  app.get('/api/admin/accounts/:id/refund-records', async request => {
    auth(request, true);
    return milkBilling.refundRecords(Number((request.params as any).id));
  });
  app.post('/api/admin/accounts/:id/refund-quote', async request => {
    auth(request, true);
    const body = request.body as any;
    return milkBilling.refundQuote(Number((request.params as any).id), body?.reference, body?.period);
  });
  app.post('/api/admin/accounts/:id/refund', async request => {
    const actor = auth(request, true), id = Number((request.params as any).id);
    return audit.start(actor.id, '套餐取消与退款', accountTarget(id), request.ip).run('执行退订或收回奶粉，转待人工退款',
      () => milkBilling.refund(id, (request.body as any) ?? {}));
  });
  app.post('/api/admin/accounts/:id/refund/verify', async request => {
    const actor = auth(request, true), id = Number((request.params as any).id);
    return audit.start(actor.id, '套餐取消与退款', accountTarget(id), request.ip).run('核实线下人工退款',
      () => milkBilling.verifyRefund(id, (request.body as any) ?? {}, actor.id));
  });
  app.get('/api/admin/accounts/:id/finance', async request => {
    auth(request, true);
    return finance.view(Number((request.params as any).id), request.query as Record<string, string>);
  });
  app.get('/api/admin/accounts/:id/finance/runtime-settlement/:entry', async (request, reply) => {
    auth(request, true);
    const { id, entry } = request.params as { id: string; entry: string };
    requireValue([id, entry].every(value => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))), '交易编号无效');
    return reply.header('Cache-Control', 'private, no-store').send({ settlement: runtimeSlots.ledgerSettlement(Number(id), Number(entry)) });
  });
  app.get('/api/admin/accounts/:id/finance.csv', async (request, reply) => {
    auth(request, true);
    const id = Number((request.params as any).id);
    return reply.header('Cache-Control', 'private, no-store').header('Content-Disposition', 'attachment; filename="finance-' + id + '.csv"')
      .type('text/csv; charset=utf-8').send(Readable.from(finance.csv(id, request.query as Record<string, string>)));
  });
  const homeOperations = [['GET', '', ''], ['GET', '/history', '/history'], ['POST', '/plan', '/plan'], ['POST', '/execute', '/execute'],
    ['POST', '/database', '/database'], ['GET', '/images', '/images'], ['POST', '/images/plan', '/images/plan'],
    ['POST', '/images/execute', '/images/execute']] as const;
  for (const [method, route, workerRoute] of homeOperations) {
    app.route({ method, url: '/api/admin/accounts/:id/home-storage/:environment' + route, handler: async request => {
      const actor = auth(request, true), params = request.params as { id: string; environment: string }, id = Number(params.id);
      const environment = accounts.environments(id).find(item => item.id === params.environment);
      requireValue(environment && !deletingCustomers.has(environment.uid), '客户运行环境不可用', 404);
      const worker = await registered(environment.uid);
      requireValue(accounts.environments(id).some(item => item.id === environment.id) && !deletingCustomers.has(environment.uid),
        '客户运行环境已变化，请刷新', 409);
      const headers = { 'x-codex-environment': environment.id };
      const work = async () => {
        const url = '/internal/home-storage' + workerRoute;
        if (workerRoute !== '/database') return jsonUpstream(worker.socket, method, url, request.body, headers);
        const { name, confirmation } = (request.body ?? {}) as Record<string, unknown>;
        requireValue(isNativeDatabase(name) && confirmation === '确认回收', '请选择已识别的数据库并确认回收');
        const operation = randomUUID();
        const response = await upstream(worker.socket, 'POST', url, { id: operation, name, confirmation }, headers);
        if (response.statusCode !== 200) return readUpstreamJson(response);
        const key = response.headers['x-codex-backup-key'];
        const finish = (archived: boolean) => jsonUpstream(worker.socket, 'POST', url + '/' + operation + '/finish', { key, archived }, headers);
        try {
          requireValue(typeof key === 'string' && response.headers['content-type'] === 'application/octet-stream', '数据库备份响应无效', 502);
          await sqliteBackups.save(environment.uid, operation, name, response, Number(response.headers['content-length']), response.headers['x-codex-backup-sha256']);
          auth(request, true);
          requireValue(accounts.environments(id).some(item => item.id === environment.id) && !deletingCustomers.has(environment.uid),
            '客户运行环境已变化，请刷新', 409);
        } catch (error) {
          response.destroy();
          if (typeof key === 'string') await finish(false).catch(() => {});
          throw error;
        }
        return finish(true);
      };
      return workerRoute === '/execute' || workerRoute === '/database' || workerRoute === '/images/execute'
        ? audit.start(actor.id, '客户 HOME 存储维护', { accountId: id, uid: environment.uid }, request.ip)
          .run(workerRoute === '/execute' ? '执行已确认会话清理计划'
            : workerRoute === '/database' ? '回收已确认数据库空间' : '清理已确认无引用的生图副本', work)
        : work();
    } });
  }
  app.post('/api/admin/accounts/:id/payment', async request => {
    const actor = auth(request, true), id = Number((request.params as any).id);
    return audit.start(actor.id, '奶粉账户', { accountId: id }, request.ip).run('登记人工收款并结算',
      async () => {
        const { kind, yuan, reference, endAt, expectedMilk } = (request.body as any) ?? {};
        return milkBilling.receivePayment(id, { kind, yuan, reference, endAt, expectedMilk });
      });
  });
  function paidContext(request: any) {
    const account = auth(request), environment = clientEnvironment(account.id, request.query?.environment), session = request.params.id;
    requireValue(environment && typeof session === 'string' && /^[a-f0-9]{64}$/.test(session), '预约会话无效');
    return { account, environment, session };
  }
  app.get('/api/sessions/:id/subagent-read', async request => {
    const { account, environment, session } = paidContext(request);
    return { read: Object.fromEntries(accounts.db.prepare('SELECT child,marker FROM subagent_read_marks WHERE account=? AND environment=? AND session=?')
      .all(account.id, environment.id, session).map(row => [row.child, row.marker])) };
  });
  app.put('/api/sessions/:id/subagent-read', async request => {
    const { account, environment, session } = paidContext(request);
    const { child, marker } = (request.body as any) ?? {};
    requireValue(typeof child === 'string' && /^[a-f0-9]{64}$/.test(child) && typeof marker === 'string' &&
      marker.startsWith('answer:') && marker.length <= 160, '子代理已读标识无效');
    const read = accounts.db.prepare('SELECT marker FROM subagent_read_marks WHERE account=? AND environment=? AND session=? AND child=?');
    const key = [account.id, environment.id, session, child] as const;
    const previous = read.get(...key)?.marker ?? null;
    if (previous === marker) return { marker };
    const worker = await registered(environment.uid);
    const native = await jsonUpstream(worker.socket, 'GET', '/sessions/' + session + '/subagent-marker?' + new URLSearchParams({ child }),
      undefined, { 'x-codex-environment': environment.id });
    requireValue(native.marker === marker, '子代理已产生新消息', 409);
    requireValue(auth(request).id === account.id && clientEnvironment(account.id, environment.id), '该运行环境已解绑', 403);
    const saved = accounts.db.prepare(`INSERT INTO subagent_read_marks VALUES(?,?,?,?,?)
      ON CONFLICT(account,environment,session,child) DO UPDATE SET marker=excluded.marker WHERE subagent_read_marks.marker IS ?`)
      .run(...key, marker, previous);
    requireValue(saved.changes === 1 || read.get(...key)?.marker === marker, '子代理已读状态已变化，请刷新后重试', 409);
    return { marker };
  });
  app.get('/api/sessions/:id/paid-slot', async request => {
    const { account, environment, session } = paidContext(request);
    const { reserve, immediate } = milkBilling.prices().prices;
    return { slot: paidSlots.list(account.id, environment.id, session), prices: { reserve, immediate } };
  });
  const changingCodex = new Set<string>();
  async function poolEnvironments() {
    const managed = new Map((await identities()).filter(managedCustomer).map(user => [user.uid, user]));
    const rows = accounts.db.prepare(`SELECT b.id,b.uid,a.username AS customer,COALESCE(l.label,'') AS label
      FROM environment_bindings b JOIN accounts a ON a.id=b.account_id
      LEFT JOIN environment_labels l ON l.uid=b.uid WHERE a.admin=0 ORDER BY a.username,b.rowid`).all();
    return rows.flatMap(row => {
      const user = managed.get(Number(row.uid));
      return user ? [{ id: String(row.id), uid: user.uid, username: user.username, customer: String(row.customer), label: String(row.label) }] : [];
    });
  }
  async function poolWorker(env: PoolEnvironment, route: string, data?: unknown) {
    const worker = await health(env.uid, 4000);
    const user = (await identities()).find(u => u.uid === env.uid && managedCustomer(u));
    requireValue(user?.username === env.username && worker.homeDir === user.home &&
      accounts.db.prepare('SELECT 1 FROM environment_bindings WHERE id=? AND uid=?').get(env.id, env.uid),
      '运行环境绑定已变化', 409);
    if (route === '/install' || route === '/refresh') requireNoPaidReservation(env.id);
    return jsonUpstream(worker.socket, data ? 'POST' : 'GET', '/internal/codex-pool' + route, data, { 'x-codex-environment': env.id }, 75_000);
  }
  const pool = await CodexPool.create(config.stateDir, poolEnvironments, poolWorker);
  type QuotaContext = { account?: string; generation?: string; plan?: string; active?: boolean; waiting?: string[] };
  type QuotaLink = QuotaContext & { socket: string; environment: string };
  async function quotaWorker(socket: string, environment: string, action = '', body?: object) {
    return jsonUpstream(socket, body ? 'POST' : 'GET', '/internal/codex-quota' + action,
      body, { 'x-codex-environment': environment }, action ? 29_000 : 5000);
  }
  const quotaChecks = new Map<string, Promise<void>>();
  function checkDailyQuota(id: string, read: () => Promise<QuotaReading>) {
    const existing = quotaChecks.get(id);
    if (existing) return existing;
    const started = Date.now();
    const result = (async () => {
      try {
        const before = dailyQuota.view(id);
        const reading = await read();
        const after = dailyQuota.sample(id, reading, reading.sampledAt ?? started);
        if (!before?.limited && after?.limited) void pollDailyQuota(true);
      }
      catch { dailyQuota.fail(id, started); }
    })().finally(() => quotaChecks.delete(id));
    quotaChecks.set(id, result);
    return result;
  }
  async function readWorkerQuota(socket: string, environment: string, current: QuotaContext): Promise<QuotaReading> {
    const sample = await quotaWorker(socket, environment, '/sample', { account: current.account, generation: current.generation });
    requireValue(sample.account === current.account && sample.generation === current.generation && Array.isArray(sample.windows),
      'Codex 额度账号已变化', 409);
    return sample;
  }
  function sampleWorker(socket: string, environment: string, current: QuotaContext) {
    return checkDailyQuota(current.account!, () => readWorkerQuota(socket, environment, current));
  }
  async function quotaLinks(id: string, bindings: PoolEnvironment[]): Promise<QuotaLink[]> {
    return (await Promise.allSettled(bindings.map(async env => {
      const worker = await registered(env.uid), context: QuotaContext = await quotaWorker(worker.socket, env.id);
      return { socket: worker.socket, environment: env.id, ...context };
    }))).flatMap(entry => entry.status === 'fulfilled' && entry.value.account === id ? [entry.value] : []);
  }
  function samplePoolQuota(id: string, links: QuotaLink[]) {
    return checkDailyQuota(id, async () => {
      for (const link of links) {
        try { return await readWorkerQuota(link.socket, link.environment, link); }
        catch { /* Try another live binding or the pool's isolated credentials. */ }
      }
      return pool.quotaReading(id);
    });
  }
  async function admitDailyQuota(socket: string, environment: string) {
    const current: QuotaContext = await quotaWorker(socket, environment).catch(error => {
      if (error instanceof AppError && error.statusCode === 404) return {};
      throw error;
    });
    if (current.account && dailyQuota.configured(current.account)) {
      await sampleWorker(socket, environment, current);
      dailyQuota.requireSend(current.account);
    }
    return current.generation;
  }
  let quotaPoll: Promise<void> | undefined;
  async function monitorDailyQuota(reconcileOnly = false) {
    const { accounts: catalog } = await pool.list();
    const candidates = catalog.filter(row => isDailyQuotaPlan(row.plan) || dailyQuota.configured(row.id));
    for (let index = 0; index < candidates.length && !closing; index += 4) {
      await Promise.allSettled(candidates.slice(index, index + 4).map(async row => {
        const links = await quotaLinks(row.id, row.bindings);
        const now = Date.now();
        const active = links.some(link => link.active);
        if (!reconcileOnly && dailyQuota.due(row.id, now, active)) {
          await samplePoolQuota(row.id, links);
        }
        if (dailyQuota.view(row.id)?.limited) {
          await Promise.allSettled(links.filter(link => link.active).map(link => quotaWorker(link.socket, link.environment, '/finish',
            { account: row.id, generation: link.generation })));
          return;
        }
        if (reconcileOnly) return;
        for (const link of links) {
          for (const session of link.waiting ?? []) {
            if (dailyQuota.configured(row.id)) await sampleWorker(link.socket, link.environment, link);
            try { dailyQuota.requireSend(row.id); } catch { return; }
            await quotaWorker(link.socket, link.environment, '/drain', { account: row.id, generation: link.generation, session }).catch(() => {});
          }
        }
      }));
    }
  }
  function pollDailyQuota(reconcileOnly = false) {
    if (!closing) quotaPoll ??= monitorDailyQuota(reconcileOnly).catch(() => {}).finally(() => { quotaPoll = undefined; });
    return quotaPoll;
  }
  const quotaTimer = audience === 'client' ? setInterval(pollDailyQuota, 5000).unref() : undefined;
  if (audience === 'admin') app.addHook('onReady', async () => { pool.start(); });
  async function observeBinding(environment: { id: string; uid: number }) {
    const env = (await poolEnvironments()).find(item => item.id === environment.id && item.uid === environment.uid);
    if (env) await pool.observe(env);
  }
  app.get('/api/admin/codex-pool', async request => {
    auth(request, true);
    const data = await pool.list();
    return { ...data, accounts: data.accounts.map(row => ({
      ...row, quota: row.type === 'chatgpt' && (isDailyQuotaPlan(row.plan) || dailyQuota.configured(row.id))
        ? dailyQuota.view(row.id) : undefined,
    })) };
  });
  app.put('/api/admin/codex-pool/daily-limit', async request => {
    const actor = auth(request, true);
    const { ids, limit: requestedLimit } = (request.body ?? {}) as Record<string, unknown>;
    requireValue(Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)),
      '请选择要设置的 Codex 账号');
    const targets = [...new Set<string>(ids)];
    const { accounts: catalog } = await pool.list();
    const selected = targets.map(id => {
      const row = catalog.find(entry => entry.id === id);
      requireValue(row?.type === 'chatgpt' && isDailyQuotaPlan(row.plan) && dailyQuota.view(id), '所选账号中有账号不适用周额度限制', 409);
      return row;
    });
    auth(request, true);
    const auditGroup = audit.start(actor.id, 'Codex 账号池', {}, request.ip);
    const limit = await auditGroup.run('修改每日周额度上限', () => dailyQuota.setLimits(targets, requestedLimit));
    for (const id of targets) auditGroup.record('已设置 Codex 账号 ' + id.slice(0, 12), 'succeeded');
    // Refresh the active binding first. A first-time setting is initialized by its first verified sample.
    for (let index = 0; index < selected.length; index += 4) {
      await Promise.all(selected.slice(index, index + 4).map(async row => samplePoolQuota(row.id, await quotaLinks(row.id, row.bindings))));
    }
    void pollDailyQuota(true);
    return { limit, accounts: targets.map(id => ({ id, quota: dailyQuota.view(id) })) };
  });
  app.get('/api/admin/linux-users/:uid/codex-accounts', async request => {
    auth(request, true);
    const uid = Number((request.params as { uid: string }).uid);
    const user = (await identities()).find(item => item.uid === uid && managedCustomer(item));
    requireValue(user, '受管 Linux 客户不存在', 404);
    const env = (await poolEnvironments()).find(item => item.uid === uid);
    if (!env) return { accounts: [], environment: null };
    await pool.observe(env);
    const list = await pool.list();
    return { environment: env, accounts: list.accounts.filter(row => row.bindings.some(link => link.id === env.id))
      .map(({ bindings, ...row }) => ({ ...row, current: bindings.some(link => link.id === env.id && link.current) })) };
  });
  for (const action of ['bind', 'unbind'] as const) app.post('/api/admin/codex-pool/' + action, async request => {
    const actor = auth(request, true);
    const { environment, ids } = (request.body ?? {}) as Record<string, unknown>;
    requireValue(typeof environment === 'string' && /^[a-f0-9]{32}$/.test(environment) && Array.isArray(ids) &&
      ids.length > 0 && ids.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)) &&
      new Set(ids).size === ids.length && (action === 'bind' || ids.length === 1), '账号或运行环境参数无效');
    const target = (await poolEnvironments()).find(env => env.id === environment);
    requireValue(target, '未找到已绑定的受管运行环境', 404);
    requireValue(!changingCodex.has(target.id), '此环境正在变更账号', 409);
    changingCodex.add(target.id);
    try {
      const group = audit.start(actor.id, 'Codex 账号池', { uid: target.uid, linuxUser: target.username, username: target.customer }, request.ip);
      const results = [];
      for (const id of ids) {
        auth(request, true);
        try {
          const status = await group.run((action === 'bind' ? '绑定' : '解绑') + ' Codex 账号 ' + id.slice(0, 12), async () => {
            if (action === 'bind') return pool.bind(target, id);
            await pool.unbind(target, id, async (generation, active) => {
              if (active) requireNoPaidReservation(target.id);
              const worker = await health(target.uid);
              auth(request, true);
              requireValue(accounts.db.prepare('SELECT 1 FROM environment_bindings WHERE id=? AND uid=?').get(target.id, target.uid), '运行环境已变更', 409);
              await jsonUpstream(worker.socket, 'POST', '/codex/bindings/unbind', { id, generation }, { 'x-codex-environment': target.id }, 75_000);
            });
            return 'unbound';
          });
          results.push({ id, status });
        } catch (error) {
          results.push({ id, status: 'failed', error: error instanceof AppError && error.statusCode < 500 ? error.message : '环境不可用，请刷新核对' });
        }
      }
      return { results };
    } finally { changingCodex.delete(target.id); }
  });
  app.post('/api/sessions/:id/paid-slot', async request => {
    const { account, environment, session } = paidContext(request), body = request.body as any;
    requireValue(!changingCodex.has(environment.id), 'Codex 账号正在切换', 409);
    requireValue(isPaidOperation(body?.id) && ['reserve', 'immediate'].includes(body.kind) && body.message &&
      typeof body.message.text === 'string' && (body.message.text.trim() || body.message.images?.length), '预约参数无效');
    const worker = await registered(environment.uid);
    await admitDailyQuota(worker.socket, environment.id);
    await jsonUpstream(worker.socket, 'PUT', '/internal/paid-turns/' + body.id, { session, message: body.message },
      { 'x-codex-environment': environment.id });
    auth(request);
    requireValue(!changingCodex.has(environment.id), 'Codex 账号正在切换', 409);
    requireValue(clientEnvironment(account.id, environment.id)?.uid === environment.uid, '运行环境已变更', 409);
    requireValue(body.expectedPrice === undefined || body.expectedPrice === milkBilling.prices().prices[body.kind as 'reserve' | 'immediate'],
      '任务槽位价格已变化，请重新核对后提交', 409);
    tasks.connect(account.id, environment.id, environment.uid);
    const slot = paidSlots.submit({ id: body.id, account_id: account.id, environment: environment.id, uid: environment.uid, session_id: session, kind: body.kind });
    void paidSlots.tick().catch(() => {});
    return { slot: { id: slot.id, state: slot.state, kind: slot.kind } };
  });
  app.delete('/api/sessions/:id/paid-slot', async request => {
    const { account, environment, session } = paidContext(request), id = (request.body as any)?.id;
    requireValue(isPaidOperation(id), '预约标识无效');
    paidSlots.cancel(account.id, environment.id, session, id);
    return { ok: true };
  });
  app.put('/api/admin/quota/reserve-slots', async request => {
    const actor = auth(request, true);
    return audit.start(actor.id, '任务槽配额', {}, request.ip).run('更新公共备用槽位数量', async () => milkBilling.setReserveSlotCap((request.body as any)?.override));
  });
  app.post('/api/logout', async (request, reply) => {
    const session = auth(request, false, true, true);
    accounts.logout(request.cookies[cookieName]!);
    webviews.revoke(session.csrf);
    reply.clearCookie(cookieName, { path: '/' });
    return { ok: true };
  });
  app.post('/api/account/password', async (request, reply) => {
    const a = auth(request), body = request.body as any;
    requireValue(body && body.password === body.repeat, '两次新密码不一致');
    const result = await accounts.changePassword(a.id, request.cookies[cookieName]!, body.oldPassword, body.password);
    activity.record(String(a.id), 'change_password', '', undefined, undefined, request.ip);
    return setSession(request, reply, result);
  });
  app.post('/api/account/totp/start', async request => {
    const a = auth(request);
    return accounts.beginTotp(a.id, request.cookies[cookieName]!, true, (request.body as any)?.additional === true);
  });
  app.post('/api/account/totp/confirm', async request => {
    const a = auth(request);
    const body = request.body as any;
    accounts.confirmTotp(a.id, request.cookies[cookieName]!, body?.totp, true, body?.additional === true, body?.existingTotp);
    return { account: publicAccount(accounts.get(a.id)!), csrf: a.csrf };
  });
  app.post('/api/account/totp/unbind', async (request, reply) => {
    const a = auth(request);
    accounts.unbindTotp(a.id, (request.body as any)?.totp);
    deviceGrants.delete(a.csrf);
    reply.clearCookie(clientDeviceCookie(a.username), { path: '/api/login' });
    return { account: publicAccount(accounts.get(a.id)!), csrf: a.csrf };
  });
  app.post('/api/account/totp/device-access', async request => {
    const a = auth(request);
    accounts.verifyClientTotp(a.id, (request.body as any)?.totp);
    const now = Date.now();
    for (const [csrf, grant] of deviceGrants) if (grant.expires <= now) deviceGrants.delete(csrf);
    deviceGrants.set(a.csrf, { expires: now + 5 * 60_000, boundAt: a.totp_bound_at });
    return { devices: accounts.loginDevices(a.id, request.cookies[cookieName]) };
  });
  app.delete<{ Params: { device: string } }>('/api/account/devices/:device', async request => {
    const a = auth(request);
    const grant = deviceGrants.get(a.csrf);
    requireValue(a.totp_secret && grant && grant.expires > Date.now() && grant.boundAt === a.totp_bound_at, '请重新完成 TOTP 验证', 403);
    accounts.kickDevice(a.id, request.params.device);
    return { ok: true };
  });
  app.get<{ Params: { id: string } }>('/api/admin/accounts/:id/devices', async request => {
    auth(request, true);
    return { devices: accounts.loginDevices(Number(request.params.id)) };
  });
  app.delete<{ Params: { id: string; device: string } }>('/api/admin/accounts/:id/devices/:device', async request => {
    const actor = auth(request, true), accountId = Number(request.params.id);
    return audit.start(actor.id, '客户设备', { accountId }, request.ip).run('退出指定设备', async () => {
      accounts.kickDevice(accountId, request.params.device);
      return { ok: true };
    });
  });
  app.get('/api/admin/accounts/:id/totp', async request => {
    auth(request, true);
    return accounts.totpInfo(Number((request.params as any).id));
  });
  app.post('/api/admin/accounts/:id/totp/unbind', async request => {
    const a = auth(request, true), id = Number((request.params as any).id);
    return audit.start(a.id, '客户登录验证', { accountId: id }, request.ip).run('解绑客户 TOTP', async () => {
      accounts.unbindTotp(id, undefined, true);
      return accounts.totpInfo(id);
    });
  });
  app.post<{ Params: { id: string; keyId: string } }>('/api/admin/accounts/:id/totp/keys/:keyId/unbind', async request => {
    const actor = auth(request, true), id = Number(request.params.id);
    requireValue(/^[a-f0-9]{64}$/.test(request.params.keyId), 'TOTP 密钥标识无效');
    return audit.start(actor.id, '客户登录验证', { accountId: id }, request.ip).run('解绑客户单把 TOTP 密钥', async () => {
      accounts.unbindTotp(id, undefined, true, request.params.keyId);
      return accounts.totpInfo(id);
    });
  });
  app.get('/api/prompts', async request => ({ prompts: accounts.snippets(auth(request).id) }));
  app.post('/api/prompts', async request => accounts.saveSnippet(auth(request).id, (request.body as any)?.text));
  app.put('/api/prompts/:id', async request => accounts.saveSnippet(auth(request).id, (request.body as any)?.text, (request.params as any).id));
  app.delete('/api/prompts/:id', async request => { accounts.deleteSnippet(auth(request).id, (request.params as any).id); return { ok: true }; });
  app.post('/api/admin/totp/start', async (request, reply) => {
    requireValue(await canEnroll(request), 'TOTP绑定只允许Deploy SSH隧道的127.0.0.1后台入口', 403);
    const setup = accounts.startAdminEnrollment();
    return { ...setSession(request, reply, setup), secret: setup.secret, uri: setup.uri };
  });
  app.post('/api/admin/totp/confirm', async (request, reply) => {
    requireValue(await canEnroll(request), 'TOTP绑定只允许Deploy SSH隧道的127.0.0.1后台入口', 403);
    const a = auth(request, true, true), result = accounts.confirmTotp(a.id, request.cookies[cookieName]!, (request.body as any)?.totp);
    return setSession(request, reply, result);
  });
  app.get('/api/admin/accounts', async request => {
    auth(request, true);
    const users = (await identities()).filter(managedCustomer);
    return { accounts: accounts.list().map(a => {
      const user = users.find(u => u.uid === a.worker_uid);
      const environments = accounts.environments(a.id).map(binding => {
        const managed = users.find(u => u.uid === binding.uid);
      return { id: binding.id, uid: managed?.uid ?? null, username: managed?.username ?? null, label: managed ? binding.label : null, taskSlots: accounts.taskSlots(binding.uid) };
      });
      return { ...a, modelPolicy: accounts.modelPolicy(a.id), unavailableReason: unavailableReason(a as Account), worker_uid: user?.uid ?? null, linuxUser: user?.username ?? null, legacyBinding: a.worker_uid !== null && !user, environments, lastAccess: activity.last(String(a.id)) };
    }) };
  });
  let systemSample: ReturnType<typeof systemMetrics> | undefined, systemSampleTime = 0;
  const adminDiskSamples = new Map<number, { time: number; bytes: number | null }>();
  let adminDiskRefresh: Promise<void> | undefined;
  function sampleAdminDisks(uids: number[]) {
    if (adminDiskRefresh) return;
    const now = Date.now();
    const stale = uids.filter(uid => now - (adminDiskSamples.get(uid)?.time ?? 0) >= 30_000);
    for (const uid of adminDiskSamples.keys()) if (!uids.includes(uid)) adminDiskSamples.delete(uid);
    if (!stale.length) return;
    adminDiskRefresh = (async () => {
      for (let i = 0; i < stale.length; i += 3) {
        await Promise.all(stale.slice(i, i + 3).map(async uid => {
          let bytes: number | null = null;
          try {
            const worker = await registered(uid);
            const result = await jsonUpstream(worker.socket, 'GET', '/internal/storage-usage', undefined, undefined, 5000);
            if (Number.isSafeInteger(result.bytes) && result.bytes >= 0) bytes = result.bytes;
          } catch { /* Keep the last known sample until a fresh one is available. */ }
          adminDiskSamples.set(uid, { time: Date.now(), bytes: bytes ?? adminDiskSamples.get(uid)?.bytes ?? null });
        }));
      }
    })().finally(() => { adminDiskRefresh = undefined; });
  }
  app.get('/api/admin/system', async request => {
    auth(request, true);
    if (!systemSample || Date.now() - systemSampleTime > 3000) {
      systemSampleTime = Date.now();
      systemSample = identities().then(async users => {
        const sample = await systemMetrics(config, users.filter(managedCustomer), async uid => adminDiskSamples.get(uid)?.bytes ?? null);
        sampleAdminDisks(sample.users.filter(row => row.processes.length).map(row => row.uid));
        return sample;
      }).catch(error => { systemSample = undefined; throw error; });
    }
    return systemSample;
  });
  app.post('/api/admin/workers/:uid/service', async request => {
    const actor = auth(request, true), uid = Number((request.params as { uid: string }).uid);
    const action = (request.body as { action?: string } | undefined)?.action;
    requireValue(Number.isInteger(uid) && uid >= 1000 && uid < 65534 &&
      (action === 'start' || action === 'stop' || action === 'restart'), '客户服务操作无效');
    const user = (await identities()).find(candidate => candidate.uid === uid && managedCustomer(candidate));
    requireValue(user && !deletingCustomers.has(uid), '该受管客户不可用', 404);
    await registered(uid);
    return audit.start(actor.id, '管理客户 Worker', { uid, linuxUser: user.username }, request.ip).run(
      { start: '启动', stop: '停止', restart: '重启' }[action], async () => {
        const result = await jsonUpstream(config.managerSocket, 'POST', '/workers/service', { uid, action }, undefined, 120_000);
        systemSample = undefined;
        return result;
      });
  });
  app.get('/api/admin/audit', async request => {
    auth(request, true);
    if ((request.query as any).before === undefined) return audit.page(pagination(request.query).page);
    const before = Number((request.query as any).before ?? Number.MAX_SAFE_INTEGER);
    requireValue(Number.isSafeInteger(before) && before > 0, '审计游标无效');
    return audit.list(before);
  });
  function pagination(query: any) {
    const page = Number(query.page ?? 1), size = Number(query.size ?? 150);
    requireValue(Number.isSafeInteger(page) && page >= 1 && page <= 1_000_000 && Number.isInteger(size) && size > 0 && size <= 500, '分页参数无效');
    return { page, size };
  }
  app.get('/api/admin/client-activity', async request => {
    auth(request, true);
    const { page, size } = pagination(request.query);
    return activity.page(page, size);
  });
  app.get('/api/admin/milk', async request => {
    auth(request, true);
    const { page, size } = pagination(request.query);
    return accounts.milkEntries(page, size);
  });
  app.post('/api/admin/accounts/:id/milk', async request => {
    auth(request, true);
    const id = Number((request.params as any).id), body = request.body as any;
    return accounts.adjustMilk(id, body?.delta, body?.note ?? '');
  });
  app.get('/api/admin/accounts/:id/activity', async request => {
    auth(request, true);
    const id = Number((request.params as any).id);
    requireValue(Number.isSafeInteger(id) && id > 0, '客户账号不存在', 404);
    const account = accounts.get(id);
    requireValue(account && !account.admin, '客户账号不存在', 404);
    const before = readActivityCursor(request.query);
    const environments = accounts.environments(id);
    const checks = await Promise.allSettled(environments.map(env => collectLogins(id, env, before)));
    const rows = activity.list(String(id), before), shown = rows.slice(0, 100);
    const last = shown.at(-1);
    return {
      lastAccess: activity.last(String(id)),
      records: shown.map(row => ({ ...row, label: environments.find(env => env.id === row.environment)?.label ?? null })),
      next: rows.length > 100 && last ? { occurred: last.occurred, id: last.id } : null,
      loginHistoryPartial: checks.some(check => check.status === 'rejected'),
    };
  });
  const accountTarget = (accountId: number) => {
    requireValue(Number.isSafeInteger(accountId) && accountId > 0, '账号 ID 无效');
    const account = accounts.get(accountId);
    return { accountId, username: account && !account.admin ? account.username : undefined };
  };
  app.delete('/api/admin/accounts/:id', async request => {
    const actor = auth(request, true);
    const id = Number((request.params as any).id);
    const group = audit.start(actor.id, 'Web 客户账号管理', accountTarget(id), request.ip);
    await group.run('删除 Web 客户账号', () => {
      accounts.remove(id);
      activity.forget(String(id));
    });
    return { ok: true };
  });
  app.post('/api/admin/accounts', async request => {
    const actor = auth(request, true), b = request.body as any;
    requireValue(typeof b?.username === 'string' && /^[a-zA-Z0-9_.-]{3,48}$/.test(b.username), '账号名无效');
    const group = audit.start(actor.id, 'Web 客户账号管理', { username: b.username }, request.ip);
    const id = await group.run('创建 Web 客户账号', () => accounts.create(b.username, b.password));
    group.identify({ accountId: id });
    return { id };
  });
  app.patch('/api/admin/accounts/:id', async request => {
    const actor = auth(request, true), b = request.body as any;
    requireValue(b && (b.enabled === undefined || typeof b.enabled === 'boolean'), '账号状态无效');
    const configuring = ['enabled', 'reason', 'expiresAt', 'note', 'storageQuota'].some(key => b[key] !== undefined);
    requireValue(b.password !== undefined || configuring, '需要指定有变更的账号字段');
    const id = Number((request.params as any).id);
    const group = audit.start(actor.id, 'Web 客户账号管理', accountTarget(id), request.ip);
    if (b.password !== undefined) await group.run('修改 Web 客户密码', () => accounts.update(id, undefined, b.password));
    if (configuring) await group.run(b.enabled === undefined ? '更新 Web 客户账号设置' : b.enabled ? '启用 Web 客户账号' : '停用 Web 客户账号', () => accounts.configure(id, b));
    return { ok: true };
  });
  app.put('/api/admin/accounts/:id/environments/:environment/slots', async request => {
    const actor = auth(request, true), { id, environment } = request.params as { id: string; environment: string };
    const binding = accounts.environments(Number(id)).find(value => value.id === environment);
    requireValue(binding, '运行环境未绑定到此客户', 404);
    const group = audit.start(actor.id, 'Web 客户账号管理', { ...accountTarget(Number(id)), uid: binding.uid }, request.ip);
    return group.run('更新账号统一基础任务槽位', () => taskSlots.configure(Number(id), (request.body as any)?.slots, taskSlots.view(Number(id)).rentals
      .reduce<(number | null)[]>((values, row) => { values[Number(row.slot) - 1] = Number(row.expires); return values; }, [])));
  });
  app.get('/api/admin/accounts/:id/task-slots', async request => {
    auth(request, true);
    return taskSlots.view(Number((request.params as any).id));
  });
  app.post('/api/admin/accounts/:id/task-slots/quote', async request => {
    auth(request, true);
    const body = request.body as any;
    const { changes, total, pricedAt, previous, balance, available } = taskSlots.quote(Number((request.params as any).id), body?.base, body?.expiries);
    return { changes, total, pricedAt, previous, balance, available };
  });
  app.put('/api/admin/accounts/:id/task-slots', async request => {
    const actor = auth(request, true), account = Number((request.params as any).id), body = request.body as any;
    return audit.start(actor.id, '任务槽位', accountTarget(account), request.ip).run('调整基础数量及附加租用有效期',
      () => taskSlots.configure(account, body?.base, body?.expiries, body?.settlement));
  });
  app.get('/api/admin/accounts/:id/runtime-slots', async request => {
    auth(request, true);
    const id = Number((request.params as any).id);
    const view = runtimeSlots.view(id), users = await identities();
    const names = new Map(accounts.environments(id).map(environment => [environment.id, users.find(user => user.uid === environment.uid)?.username]));
    return { ...view, environments: view.environments.map(environment => ({ ...environment, username: names.get(String(environment.id)) })) };
  });
  app.post('/api/admin/accounts/:id/runtime-slots/quote', async request => {
    auth(request, true);
    const body = request.body as any;
    return runtimeSlots.quote(Number((request.params as any).id), body?.slots, body?.months, Date.now(), body?.cancelFrom);
  });
  app.post('/api/admin/accounts/:id/runtime-slots/purchase', async request => {
    const actor = auth(request, true), id = Number((request.params as any).id);
    return audit.start(actor.id, '运行环境槽位', accountTarget(id), request.ip).run('购买或调整租用槽位',
      () => runtimeSlots.purchase(id, (request.body as any) ?? {}));
  });
  app.put('/api/admin/accounts/:id/runtime-slots/:environment', async request => {
    const actor = auth(request, true), params = request.params as any, id = Number(params.id);
    return audit.start(actor.id, '运行环境槽位', accountTarget(id), request.ip).run('调整环境占用槽位',
      () => runtimeSlots.assign(id, params.environment, (request.body as any)?.slot));
  });
  const deletingCustomers = new Set<number>();
  app.post('/api/admin/accounts/:id/support-link', async request => {
    const actor = auth(request, true), id = Number((request.params as any).id);
    return audit.start(actor.id, '客户技术支持', accountTarget(id), request.ip).run('生成一次性支持链接',
      () => support.create(id, request.cookies[cookieName]!));
  });
  app.post('/api/support/redeem', async (request, reply) => {
    requireValue(audience === 'client', '接口不存在', 404);
    requireValue(typeof request.headers.origin === 'string' &&
      (!request.headers['sec-fetch-site'] || request.headers['sec-fetch-site'] === 'same-origin'), '请求来源不允许', 403);
    const result = support.redeem((request.body as { token?: unknown } | undefined)?.token, (actor, customer) => {
      audit.start(actor, '客户技术支持', accountTarget(customer), request.ip).record('通过一次性链接登录客户工作台', 'succeeded');
      activity.record(String(customer), 'support_login', '', undefined, undefined, request.ip);
    });
    return setSession(request, reply, result);
  });
  const provisioningAccounts = new Set<number>();
  app.get('/api/admin/accounts/:id/model-catalog', async request => {
    auth(request, true);
    const id = Number((request.params as any).id);
    requireValue(accounts.get(id), '客户账号不存在', 404);
    const environment = usableEnvironments(id)[0];
    requireValue(environment, '请先绑定可用运行环境以读取 Codex 模型列表', 409);
    const worker = await registered(environment.uid);
    return jsonUpstream(worker.socket, 'GET', '/models', undefined, { 'x-codex-environment': environment.id });
  });
  app.put('/api/admin/accounts/:id/model-policy', async request => {
    const actor = auth(request, true), id = Number((request.params as any).id);
    return audit.start(actor.id, 'Web 客户账号管理', accountTarget(id), request.ip).run('修改模型限制', () => accounts.setModelPolicy(id, request.body));
  });
  app.put('/api/admin/accounts/:id/binding', async request => {
    const actor = auth(request, true), uid = (request.body as any)?.uid;
    requireValue(uid === null || Number.isSafeInteger(uid), '绑定UID无效');
    const id = Number((request.params as any).id);
    const group = audit.start(actor.id, 'Linux 环境绑定', { ...accountTarget(id), uid: uid ?? accounts.get(id)?.worker_uid ?? undefined }, request.ip);
    await group.run(uid === null ? '解除 Web 客户与 Linux 用户的绑定' : '绑定 Web 客户与 Linux 用户', async () => {
      if (uid !== null) {
        requireValue(!provisioningAccounts.has(id), '此账号正在创建运行环境', 409);
        const user = (await identities()).find(u => u.uid === uid && managedCustomer(u));
        requireValue(user, '只允许绑定本系统创建的普通 Linux 客户', 403);
        group.identify({ linuxUser: user.username });
        await health(uid);
        requireValue(!deletingCustomers.has(uid), '该 Linux 客户正在清理，暂不能绑定', 409);
      }
      accounts.bind(id, uid);
    });
    return { ok: true };
  });
  app.post('/api/admin/accounts/:id/environments', async request => {
    const actor = auth(request, true), id = Number((request.params as any).id), uid = (request.body as any)?.uid;
    requireValue(Number.isSafeInteger(uid), '绑定 UID 无效');
    const user = (await identities()).find(u => u.uid === uid && managedCustomer(u));
    requireValue(user, '只允许绑定本系统创建的普通 Linux 客户', 403);
    const group = audit.start(actor.id, 'Linux 环境绑定', { ...accountTarget(id), uid, linuxUser: user.username }, request.ip);
    await group.run('绑定 Web 客户与 Linux 用户', async () => {
      await health(uid);
      requireValue(!deletingCustomers.has(uid), '该 Linux 客户正在清理，暂不能绑定', 409);
      requireValue(!provisioningAccounts.has(id), '此账号正在创建运行环境', 409);
      accounts.addEnvironment(id, uid, true);
    });
    return { ok: true };
  });
  app.delete('/api/admin/accounts/:id/environments/:environment', async request => {
    const actor = auth(request, true), { id, environment } = request.params as { id: string; environment: string };
    const accountId = Number(id), binding = accounts.environments(accountId).find(item => item.id === environment);
    requireValue(binding, '运行环境未绑定', 404);
    const group = audit.start(actor.id, 'Linux 环境绑定', { ...accountTarget(accountId), uid: binding.uid }, request.ip);
    await group.run('解除 Web 客户与 Linux 用户的绑定', async () => {
      await collectLogins(accountId, binding).catch(() => {});
      accounts.removeEnvironment(accountId, environment);
    });
    return { ok: true };
  });
  app.get('/api/admin/workers', async request => {
    auth(request, true); const result = [], users = await identities();
    const registeredNames = new Set(await readdir(config.workerRegistry));
    const candidates = users.filter(user => managedCustomer(user) && registeredNames.has(user.uid + '.json'));
    for (let i = 0; i < candidates.length; i += 8) {
      result.push(...await Promise.all(candidates.slice(i, i + 8).map(async user => {
        const uid = user.uid, entry = { uid, username: user.username, label: accounts.environmentLabel(uid), bound: accounts.bound(uid) };
        try { await health(uid, 1800); return { ...entry, ready: true }; }
        catch { return { ...entry, ready: false }; }
      })));
    }
    return { workers: result };
  });
  app.get('/api/admin/linux-users', async request => {
    auth(request, true);
    const states = tasks.webStates();
    return { users: (await identities()).filter(managedCustomer).map(u => ({ ...u, bound: accounts.bound(u.uid), label: accounts.environmentLabel(u.uid), webState: states.get(u.uid) || '已离线' })) };
  });
  app.get('/api/admin/tasks', async (request, reply) => {
    auth(request, true);
    const began = performance.now();
    const report = tasks.overview();
    const spend = finance.todaySpend(report.now);
    const limits = Object.fromEntries(accounts.db.prepare(`SELECT b.id,COALESCE(l.slots,2) AS slots
      FROM environment_bindings b LEFT JOIN account_base_task_slots l ON b.account_id=l.account`).all()
      .map(row => [String(row.id), Number(row.slots)]));
    reply.header('Server-Timing', 'tasks;dur=' + (performance.now() - began).toFixed(1));
    return { ...report, accounts: report.accounts.map(row => ({ ...row, todayMilk: spend.get(Number(row.id)) ?? 0 })), limits, public: paidSlots.publicUsage() };
  });
  app.get('/api/admin/linux-users/:uid/codex-status', async (request, reply) => {
    auth(request, true);
    const uid = Number((request.params as any).uid);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once('close', cancel);
    try {
      requireValue((await identities()).some(u => u.uid === uid && managedCustomer(u)), '受管 Linux 客户不存在', 404);
      const w = await health(uid, 1800, controller.signal);
      const { status } = await jsonUpstream(w.socket, 'GET', '/codex/inspect', undefined, undefined, 4000, controller.signal);
      requireValue(['stopped', 'signed_in', 'signed_out'].includes(status), 'Codex 状态不可用', 502);
      return { status };
    } finally { reply.raw.off('close', cancel); }
  });
  app.patch('/api/admin/linux-users/:uid/label', async request => {
    const actor = auth(request, true), uid = Number((request.params as any).uid);
    const user = (await identities()).find(u => u.uid === uid && managedCustomer(u));
    requireValue(user, '受管 Linux 客户不存在', 404);
    const group = audit.start(actor.id, 'Linux 环境管理', { uid, linuxUser: user.username }, request.ip);
    await group.run('修改运行环境备注', () => accounts.setEnvironmentLabel(uid, (request.body as any)?.label));
    return { ok: true };
  });
  const terminalLeases = new Map<string, { uid: number; owner: string; touched: number }>();
  const expireTerminals = setInterval(() => {
    for (const [id, lease] of terminalLeases) if (Date.now() - lease.touched > 35_000) terminalLeases.delete(id);
  }, 5000).unref();
  app.post('/api/admin/linux-users/:uid/terminal', async request => {
    const actor = auth(request, true), uid = Number((request.params as any).uid);
    const user = (await identities()).find(u => u.uid === uid && managedCustomer(u));
    requireValue(user && !deletingCustomers.has(uid), '目标受管 Linux 客户不可用', 404);
    const group = audit.start(actor.id, '管理客户终端', { uid, linuxUser: user.username }, request.ip);
    return group.run('打开客户终端', async () => {
      const worker = await health(uid, 8000);
      requireValue(!deletingCustomers.has(uid), '该 Linux 客户正在清理', 409);
      const response = await jsonUpstream(worker.socket, 'POST', '/terminal', {
        owner: createHash('sha256').update(actor.csrf).digest('hex'),
        replace: (request.body as any)?.replace === true,
      }, undefined, 12_000);
      requireValue(typeof response.id === 'string' && /^[a-f0-9]{32}$/.test(response.id), 'Worker 终端标识无效', 502);
      terminalLeases.set(response.id, { uid, owner: actor.csrf, touched: Date.now() });
      return { id: response.id };
    });
  });
  for (const method of ['GET', 'POST', 'DELETE'] as const) app.route({ method, url: '/api/admin/terminals/:id', handler: async request => {
    const actor = auth(request, true), id = (request.params as any).id;
    const lease = terminalLeases.get(id);
    requireValue(lease && equal(lease.owner, actor.csrf), '终端已关闭，请重新打开', 404);
    const w = await registered(lease.uid);
    requireValue(!deletingCustomers.has(lease.uid), '该 Linux 客户正在清理', 409);
    lease.touched = Date.now();
    let route = '/terminal/' + id;
    if (method === 'GET') {
      const cursor = (request.query as any).cursor ?? '0';
      requireValue(typeof cursor === 'string' && /^\d{1,16}$/.test(cursor), '终端读取位置无效');
      route += '?cursor=' + cursor;
    }
    if (method === 'DELETE') terminalLeases.delete(id);
    return jsonUpstream(w.socket, method, route, method === 'POST' ? request.body : undefined, undefined, 8000);
  } });
  app.get('/api/admin/linux-users/operations/:id', async request => {
    auth(request, true);
    const id = (request.params as any).id;
    requireValue(typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id), '操作标识无效');
    return jsonUpstream(config.managerSocket, 'GET', '/customers/progress/' + id);
  });
  app.post('/api/admin/linux-users/:uid/scan', async request => {
    auth(request, true);
    const uid = Number((request.params as any).uid);
    requireValue((await identities()).some(u => u.uid === uid && managedCustomer(u)), '只管理本系统创建的普通客户Linux账号', 403);
    return jsonUpstream(config.managerSocket, 'POST', '/customers/scan', { uid, progressId: (request.body as any)?.progressId });
  });
  app.post('/api/admin/linux-users/:uid/stop-process', async request => {
    const actor = auth(request, true), uid = Number((request.params as any).uid);
    const user = (await identities()).find(u => u.uid === uid && managedCustomer(u));
    requireValue(user, '只管理本系统创建的普通客户Linux账号', 403);
    requireValue(!accounts.bound(uid) && !deletingCustomers.has(uid), '请先解除 Web 绑定或等待清理完成', 409);
    const group = audit.start(actor.id, '客户 Linux 残留管理', { uid, linuxUser: user.username }, request.ip);
    deletingCustomers.add(uid);
    try { return await group.run('请求停止客户会话进程', () => jsonUpstream(config.managerSocket, 'POST', '/customers/stop', { uid, process: (request.body as any)?.process })); }
    finally { deletingCustomers.delete(uid); }
  });
  app.post('/api/admin/linux-users/:uid/delete', async request => {
    const actor = auth(request, true), uid = Number((request.params as any).uid);
    const user = (await identities()).find(u => u.uid === uid && managedCustomer(u));
    requireValue(user, '只管理本系统创建的普通客户Linux账号', 403);
    requireValue(!deletingCustomers.has(uid), '该 Linux 客户正在清理', 409);
    const group = audit.start(actor.id, '删除客户 Linux 环境', { uid, linuxUser: user.username }, request.ip);
    if (accounts.bound(uid)) {
      group.record('删除 Linux 用户', 'failed');
      group.record('清理 Linux 用户残留', 'skipped');
      throw new AppError(409, '请先解除该Linux环境的Web绑定');
    }
    deletingCustomers.add(uid);
    try {
      const result = await group.run('删除 Linux 用户', async () => {
        const value = await jsonUpstream(config.managerSocket, 'POST', '/customers/delete', { uid, confirmation: (request.body as any)?.confirmation, progressId: (request.body as any)?.progressId });
        requireValue(value.deleted === true && value.uid === uid && value.username === user.username, '清理结果未确认，请核对客户状态', 502);
        return value;
      }, 'unconfirmed');
      group.record('清理 Linux 用户残留', 'succeeded');
      accounts.setEnvironmentLabel(uid, '');
      accounts.clearTaskSlots(uid);
      return result;
    } catch (error) {
      group.record('清理 Linux 用户残留', 'unconfirmed');
      throw error;
    } finally { deletingCustomers.delete(uid); }
  });
  app.post('/api/admin/provision', async request => {
    const actor = auth(request, true), b = request.body as any;
    requireValue(Number.isSafeInteger(b?.accountId) && b.accountId > 0, '账号 ID 无效');
    const target = accounts.get(b.accountId);
    requireValue(target && !target.admin, '请选择普通 Web 客户账号');
    requireValue(typeof b.linuxUser === 'string' && /^codex-user-[a-z][a-z0-9-]{0,20}$/.test(b.linuxUser), '受管Linux用户名无效');
    const group = audit.start(actor.id, '创建客户 Linux 环境', { ...accountTarget(target.id), linuxUser: b.linuxUser }, request.ip);
    requireValue(!provisioningAccounts.has(target.id), '此账号正在创建运行环境', 409);
    runtimeSlots.checkSpace(target.id);
    provisioningAccounts.add(target.id);
    try {
      const bindAction = '绑定 Web 客户与 Linux 用户';
      let created;
      try { created = await group.run('创建 Linux 用户', async () => {
        const result = await jsonUpstream(config.managerSocket, 'POST', '/provision', { linuxUser: b.linuxUser, password: b.password });
        requireValue(result.linuxUser === b.linuxUser && Number.isInteger(result.uid) && result.uid >= 1000 && result.uid < 65534, 'Linux 创建结果未确认', 502);
        return result;
      }, 'unconfirmed'); }
      catch (error) { group.record(bindAction, 'skipped'); throw error; }
      group.identify({ uid: created.uid });
      if (!created.workerPrepared) {
        group.record(bindAction, 'skipped');
        return { ...created, bound: false, error: 'Linux账号已创建，Worker准备未完成；保留UID，请勿重复创建' };
      }
      try { await group.run(bindAction, async () => {
        await health(created.uid);
        requireValue(!deletingCustomers.has(created.uid), '该 Linux 客户正在清理，暂不能绑定', 409);
        const worker = await registered(created.uid);
        await group.run('安装产物路径规则', () => jsonUpstream(worker.socket, 'POST', '/internal/install-output-rule', {}));
        accounts.addEnvironment(target.id, created.uid, true);
      }); }
      catch { return { ...created, bound: false, error: 'Linux账号已创建，但环境初始化或绑定未完成；保留结果，请勿重复创建' }; }
      return { ...created, bound: true };
    } finally { provisioningAccounts.delete(target.id); }
  });
  app.addContentTypeParser(/^multipart\/form-data/, (request, payload, done) => {
    try { auth(request); done(null, payload); } catch (error) { done(error as Error); }
  });
  app.addContentTypeParser('application/octet-stream', (request, payload, done) => {
    try { auth(request); done(null, payload); } catch (error) { done(error as Error); }
  });
  const mappings: [string, string, string][] = [
    ['GET', '/api/storage', '/storage'],
    ['GET', '/api/rules', '/rules'], ['POST', '/api/rules', '/rules'],
    ['GET', '/api/files', '/files'], ['GET', '/api/files/changes', '/files/changes'], ['POST', '/api/files/folder', '/files/folder'], ['POST', '/api/files/rename', '/files/rename'],
    ['POST', '/api/files/trash', '/files/trash'], ['GET', '/api/files/download', '/files/download'], ['POST', '/api/uploads', '/uploads'],
    ['POST', '/api/uploads/chunks', '/uploads/chunks'], ['PUT', '/api/uploads/chunks/:transfer', '/uploads/chunks/:transfer'],
    ['POST', '/api/uploads/chunks/:transfer/finish', '/uploads/chunks/:transfer/finish'],
    ['GET', '/api/files/preview', '/files/preview'], ['GET', '/api/files/folder-download', '/files/folder-download'],
    ['POST', '/api/files/preview-pairs', '/files/preview-pairs'],
    ['GET', '/api/files/reference', '/files/reference'],
    ['GET', '/api/files/text', '/files/text'], ['PUT', '/api/files/text', '/files/text'],
    ['GET', '/api/files/media', '/files/media'], ['GET', '/api/files/capacity', '/files/capacity'], ['POST', '/api/files/batch', '/files/batch'],
    ['PUT', '/api/files/content', '/files/content'],
    ['GET', '/api/files/local-content', '/files/download'], ['PUT', '/api/files/local-content', '/files/content'],
    ['DELETE', '/api/files/item', '/files/item'],
    ['GET', '/api/trash', '/trash'], ['POST', '/api/trash/restore', '/trash/restore'], ['POST', '/api/trash/empty', '/trash/empty'],
    ['POST', '/api/files/directory-sizes', '/files/directory-sizes'], ['GET', '/api/sessions', '/sessions'],
    ['GET', '/api/sessions/:id/events', '/sessions/:id/events'],
    ['GET', '/api/sessions/:id/subagents', '/sessions/:id/subagents'],
    ['GET', '/api/sessions/:id/log', '/sessions/:id/log'],
    ['GET', '/api/session-artifacts', '/session-artifacts'],
    ['GET', '/api/session-artifacts/:id/manifest', '/session-artifacts/:id/manifest'],
    ['GET', '/api/session-artifacts/:id/file', '/session-artifacts/:id/file'],
    ['POST', '/api/sessions/:id/hide', '/sessions/:id/hide'],
    ['POST', '/api/sessions', '/sessions'], ['DELETE', '/api/sessions/:id', '/sessions/:id'], ['PUT', '/api/sessions/:id/pin', '/sessions/:id/pin'],
    ['PUT', '/api/sessions/:id/title', '/sessions/:id/title'],
    ['POST', '/api/sessions/:id/messages', '/sessions/:id/messages'], ['GET', '/api/sessions/:id/live', '/sessions/:id/live'], ['POST', '/api/sessions/:id/stop', '/sessions/:id/stop'],
    ['GET', '/api/sessions/:id/operations/:operation', '/sessions/:id/operations/:operation'],
    ['POST', '/api/sessions/:id/queue', '/sessions/:id/queue'],
    ['GET', '/api/models', '/models'], ['GET', '/api/quota', '/quota'], ['POST', '/api/quota/reset-card', '/quota/reset-card'],
    ['GET', '/api/desktop/manifest', '/desktop/manifest'], ['PUT', '/api/desktop/directory', '/desktop/directory'],
    ['GET', '/api/desktop/directory-size', '/desktop/directory-size'],
    ['GET', '/api/desktop/file', '/desktop/file'], ['PUT', '/api/desktop/file', '/desktop/file'],
    ['GET', '/api/codex/account', '/codex/account'], ['GET', '/api/codex/binding', '/codex/binding'], ['POST', '/api/codex/login', '/codex/login'],
    ['GET', '/api/codex/bindings', '/codex/bindings'],
    ['POST', '/api/codex/bindings/login', '/codex/bindings/login'], ['GET', '/api/codex/bindings/login', '/codex/bindings/login'],
    ['DELETE', '/api/codex/bindings/login', '/codex/bindings/login'], ['POST', '/api/codex/bindings/callback', '/codex/bindings/callback'],
    ['POST', '/api/codex/skills', '/codex/skills'], ['GET', '/api/codex/skills', '/codex/skills'],
    ['DELETE', '/api/codex/skills/:name', '/codex/skills/:name'],
    ['DELETE', '/api/codex/login', '/codex/login'], ['POST', '/api/codex/callback', '/codex/callback'],
    ['GET', '/api/sessions/:id/preferences', '/sessions/:id/preferences'], ['PUT', '/api/sessions/:id/preferences', '/sessions/:id/preferences'],
    ['PUT', '/api/sessions/:id/output-directory', '/sessions/:id/output-directory'],
    ['GET', '/api/sessions/workspace-tree', '/sessions/workspace-tree'], ['POST', '/api/sessions/workspace-tree', '/sessions/workspace-tree'],
    ['GET', '/api/sessions/:id/workspace', '/sessions/:id/workspace'], ['PUT', '/api/sessions/:id/workspace', '/sessions/:id/workspace'],
    ['GET', '/api/sessions/:id/workspace-files', '/sessions/:id/workspace-files'],
    ['POST', '/api/sessions/:id/approvals', '/sessions/:id/approvals'], ['POST', '/api/sessions/:id/compact', '/sessions/:id/compact'],
    ['POST', '/api/sessions/:id/questions', '/sessions/:id/questions'],
  ];
  function requireNoPaidReservation(environment: string) {
    requireValue(!accounts.db.prepare(
      "SELECT 1 FROM paid_slots WHERE environment=? AND state IN ('waiting','starting','active')").get(environment), '请先结束或取消本环境的预约任务', 409);
  }
  app.post('/api/codex/logout', async request => {
    const a = auth(request), environment = clientEnvironment(a.id, (request.query as any).environment);
    requireValue(!changingCodex.has(environment.id), '该环境正在变更 Codex 账号', 409, 'CODEX_ACCOUNT_SWITCHING');
    changingCodex.add(environment.id);
    try {
      const w = await registered(environment.uid);
      requireValue(accounts.environments(a.id).some(row => row.id === environment.id && row.uid === environment.uid), '运行环境已变更', 409);
      requireNoPaidReservation(environment.id);
      accounts.verifyCodexUnbind(a.id, (request.body as { totp?: unknown } | undefined)?.totp);
      await observeBinding(environment).catch(() => {});
      const result = await jsonUpstream(w.socket, 'POST', '/codex/logout', {}, { 'x-codex-environment': environment.id }, 75_000);
      await observeBinding(environment).catch(() => {});
      return result;
    } finally { changingCodex.delete(environment.id); }
  });
  for (const action of ['switch', 'unbind'] as const) app.post('/api/codex/bindings/' + action, async request => {
    const a = auth(request), environment = clientEnvironment(a.id, (request.query as any).environment);
    const { id, generation, totp } = (request.body ?? {}) as Record<string, unknown>;
    requireValue(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) && typeof generation === 'string' && generation.length === 36,
      '账号或认证代次无效');
    requireValue(!changingCodex.has(environment.id), '该环境正在变更 Codex 账号', 409, 'CODEX_ACCOUNT_SWITCHING');
    changingCodex.add(environment.id);
    try {
      const w = await registered(environment.uid);
      requireValue(accounts.environments(a.id).some(row => row.id === environment.id && row.uid === environment.uid), '运行环境已变更', 409);
      const active = await jsonUpstream(w.socket, 'GET', '/codex/bindings', undefined, { 'x-codex-environment': environment.id });
      const changesActive = action === 'switch' || active.current === id;
      if (changesActive) requireNoPaidReservation(environment.id);
      if (action === 'unbind') accounts.verifyCodexUnbind(a.id, totp);
      if (action === 'unbind') await observeBinding(environment).catch(() => {});
      const result = await jsonUpstream(w.socket, 'POST', '/codex/bindings/' + action, { id, generation },
        { 'x-codex-environment': environment.id }, 75_000);
      await observeBinding(environment).catch(() => {});
      return result;
    } finally { changingCodex.delete(environment.id); }
  });
  for (const [method, url, target] of mappings) app.route({ method: method as any, url,
    ...(method === 'PUT' && target === '/files/text' && { bodyLimit: 20 * 1024 * 1024 }), handler: async (request, reply) => {
    const a = auth(request), environment = clientEnvironment(a.id, (request.query as any).environment);
    const localContent = url === '/api/files/local-content';
    requireValue(!localContent && target !== '/files/item' || request.headers['x-codex-service-credential'], '须使用服务身份', 403);
    requireValue(environment, '账号尚未绑定可用运行环境', 409);
    const w = await registered(environment.uid);
    auth(request);
    let route = target;
    if (target.includes(':id')) { const id = (request.params as any).id; requireValue(/^[a-f0-9]{64}$/.test(id), '会话ID无效'); route = target.replace(':id', id); }
    if (target.includes(':operation')) {
      const operation = (request.params as any).operation;
      requireValue(isPaidOperation(operation), '消息标识无效');
      route = route.replace(':operation', (request.query as any).reservation === '1' ? paidMessageOperation(operation) : operation);
    }
    if (target.includes(':transfer')) { const id = (request.params as any).transfer; requireValue(/^[a-f0-9-]{36}$/.test(id), '上传标识无效'); route = target.replace(':transfer', id); }
    if (target === '/codex/skills/:name') route = `/codex/skills/${encodeURIComponent((request.params as { name: string }).name)}`;
    const qs = new URLSearchParams(); const query = request.query as any;
    const artifactFile = target === '/session-artifacts/:id/file';
    if (artifactFile) for (const key of ['directory', 'verify']) {
      if (query[key] !== undefined) { requireValue(typeof query[key] === 'string', '产物查询参数无效'); qs.set(key, query[key]); }
    }
    for (const key of ['path', 'offset', 'cursor', 'generation', 'timeline', 'newest', 'before', 'since', 'folder', 'expected', 'sha256', 'source', 'download', 'thumbnail', 'imageHistory', 'line', 'session', 'file', 'child', 'names']) if (query[key] !== undefined) { requireValue(typeof query[key] === 'string', '查询参数无效'); qs.set(key, query[key]); }
    if (target === '/files/download' && query.length !== undefined) {
      requireValue(typeof query.length === 'string', '文件下载范围无效');
      qs.set('length', query.length);
    }
    const watchingWorkspace = target === '/sessions/:id/workspace-files' && query.after !== undefined;
    if ((target === '/files/changes' || target === '/session-artifacts' || watchingWorkspace) && query.after !== undefined) {
      requireValue(typeof query.after === 'string', '目录变更游标无效');
      qs.set('after', query.after);
    }
    if (qs.size) route += '?' + qs;
    const binaryUpload = method === 'PUT' && ['/desktop/file', '/files/content', '/uploads/chunks/:transfer'].includes(target);
    const uploading = target === '/uploads' || binaryUpload;
    if (binaryUpload) requireValue(request.headers['content-type'] === 'application/octet-stream' && request.body, '缺少文件数据');
    const length = request.headers['content-length'];
    const chunkStart = target === '/uploads/chunks';
    const chunkFinish = target === '/uploads/chunks/:transfer/finish';
    const chunkPart = target === '/uploads/chunks/:transfer';
    const download = method === 'GET' && (['/files/download', '/desktop/file', '/files/folder-download'].includes(target) ||
      artifactFile && query.verify !== '1');
    const zipPrices = target === '/files/folder-download' ? milkBilling.prices().prices : undefined;
    function notifyDownloadShortage(error: unknown) {
      if (!download || target === '/desktop/file' || typeof query.downloadSocket !== 'string' ||
          !(error instanceof AppError) || error.code !== 'MILK_INSUFFICIENT') return false;
      const socket = io.sockets.sockets.get(query.downloadSocket);
      if (!socket || socket.data.token !== request.cookies[cookieName] || socket.data.id !== a.id ||
          socket.data.environment !== environment.id) return false;
      socket.emit('download.insufficient', error.message);
      return true;
    }
    const chunkFile = chunkStart ? (request.body as any)?.id : (request.params as any)?.transfer;
    const explicitTask = query.transferTask ?? (chunkStart ? (request.body as any)?.transferTask : undefined);
    let transfer: MeteredTransfer | undefined;
    let part = typeof query.path === 'string' ? query.path : target;
    let meteredUpload = uploading ? request.body as Readable : undefined;
    if (chunkStart) {
      requireValue(isPaidOperation(chunkFile), '上传标识无效');
      const bound = transfers.taskFor(chunkFile);
      transfer = explicitTask === undefined ? bound ? transfers.check(bound, a.id, environment.id, 'up') : undefined
        : transfers.check(explicitTask, a.id, environment.id, 'up');
    } else if (chunkFinish || chunkPart) {
      const taskId = transfers.taskFor(chunkFile);
      if (taskId) transfer = transfers.check(taskId, a.id, environment.id, 'up');
      part = chunkFile;
      if (chunkPart && transfer) {
        transfers.requireOpen(transfer);
        requireValue(/^\d+$/.test(query.offset), '分片位置无效');
        meteredUpload = (request.body as Readable).pipe(transfers.stream(transfer, part + ':' + query.offset));
      }
    } else if (!localContent && (uploading || download)) {
      try {
        transfer = explicitTask === undefined ? transfers.start(randomUUID(), a.id, environment.id, download ? 'down' : 'up', 1)
          : transfers.check(explicitTask, a.id, environment.id, download ? 'down' : 'up');
      } catch (error) {
        // Keep the initiating workspace open when it receives the native download error.
        if (notifyDownloadShortage(error)) return reply.code(204).send();
        throw error;
      }
      transfers.requireOpen(transfer);
      if (binaryUpload) meteredUpload = (request.body as Readable).pipe(transfers.stream(transfer, part));
    }
    const submission = method === 'POST' && target === '/sessions/:id/messages';
    const queueSubmission = method === 'POST' && target === '/sessions/:id/queue' && ['retry', 'steer'].includes((request.body as any)?.operation);
    const quotaPermit = submission || queueSubmission
      ? await admitDailyQuota(w.socket, environment.id) : undefined;
    if (quotaPermit) {
      requireValue(auth(request).id === a.id && clientEnvironment(a.id, environment.id)?.uid === environment.uid &&
        !changingCodex.has(environment.id), '运行环境或 Codex 账号正在变更', 409);
    }
    const key = (request.body as any)?.operationId;
    requireValue(!submission || key === undefined || isPaidOperation(key), '消息标识无效');
    const operation = submission ? key ?? randomUUID() : undefined;
    if (operation) {
      tasks.connect(a.id, environment.id, environment.uid);
      requireValue(milkBilling.holdMessage(a.id, operation) === 'open', '这条消息已处理，请查看会话', 409);
    }
    if (method !== 'GET' || target === '/files/download' || target === '/desktop/file') tasks.touch(environment.id);
    const headers = { 'x-codex-environment': environment.id, 'x-codex-task-slots': String(taskSlots.base(a.id)),
      'x-codex-client-ip': request.ip,
      'x-codex-storage-quota': String(a.storage_quota),
      'x-codex-model-policy': JSON.stringify(accounts.modelPolicy(a.id)),
      ...(quotaPermit ? { 'x-codex-quota-permit': quotaPermit } : {}),
      ...(operation ? { 'x-codex-billing-operation': operation } : {}),
      ...(uploading ? { 'content-type': request.headers['content-type']!, ...(length ? { 'content-length': length } : {}) } : {}) };
    let response: Awaited<ReturnType<typeof upstream>>;
    const quotaReadStarted = Date.now();
    let rented = false;
    const accountRead = method === 'GET' && ['/quota', '/codex/binding', '/codex/account', '/codex/bindings'].includes(target);
    const longRequest = accountRead || watchingWorkspace || ['/desktop/directory-size', '/files/changes', '/session-artifacts'].includes(target) ? new AbortController() : undefined;
    const abortLongRequest = () => longRequest?.abort();
    if (longRequest) reply.raw.once('close', abortLongRequest);
    try {
      response = await upstream(w.socket, method, route, uploading ? undefined : request.body, headers, meteredUpload, accountRead ? 28_000 : undefined, longRequest?.signal);
      if (operation && response.statusCode === 429 && taskSlots.claim(a.id, environment.id, operation)) {
        response.resume();
        rented = true;
        response = await upstream(w.socket, method, route, request.body, { ...headers, 'x-codex-rented-task-slot': '1' });
      }
    }
    catch (error) {
      if (transfer && explicitTask === undefined && !chunkPart && !chunkFinish && !chunkStart) transfers.finish(transfer);
      throw error;
    } finally { if (longRequest) reply.raw.off('close', abortLongRequest); }
    if (operation && response.statusCode && response.statusCode >= 400 && response.statusCode < 500) {
      if (rented) taskSlots.release(a.id, environment.id, operation);
      milkBilling.release(a.id, operation);
    }
    else if (operation && response.statusCode && response.statusCode < 400) void collectTasks().catch(() => {});
    const current = accounts.get(a.id);
    if (!current || unavailableReason(current) || !usableEnvironments(a.id).some(item => item.id === environment.id)) {
      response.resume();
      throw new AppError(403, current && unavailableReason(current) || '该运行环境已解绑', current && unavailableReason(current) ? 'ACCOUNT_UNAVAILABLE' : undefined);
    }
    reply.code(response.statusCode || 502);
    const kinds: Record<string, ActivityKind> = {
      'GET /files/download': 'download', 'GET /files/folder-download': 'download', 'GET /desktop/file': 'download',
      ...(download && artifactFile ? { 'GET /session-artifacts/:id/file': 'download' } : {}),
      'POST /files/folder': 'create_folder', 'PUT /desktop/directory': 'create_folder', 'POST /files/rename': 'rename_file',
      'POST /files/trash': 'trash_file', 'POST /trash/restore': 'restore_file', 'POST /sessions': 'create_session',
      'POST /sessions/:id/messages': 'question', 'PUT /sessions/:id/title': 'rename_session', 'DELETE /sessions/:id': 'delete_session',
    };
    const uploadFinished = target === '/uploads/chunks/:transfer/finish' && !response.headers['x-codex-upload-replayed'] ||
      uploading && target !== '/uploads/chunks/:transfer';
    const resetApplied = target === '/quota/reset-card' && response.headers['x-codex-reset-applied'] === '1';
    const kind = uploadFinished ? 'upload' : resetApplied ? 'consume_reset_card' : kinds[method + ' ' + target];
    const transferSuccess = response.statusCode! >= 200 && response.statusCode! < 300;
    if (target === '/files/folder-download' && transferSuccess) {
      const operation = randomUUID();
      try {
        const inventory = response.headers['x-codex-zip-inventory'];
        const counts = typeof inventory === 'string' && /^\d+,\d+,\d+$/.test(inventory) ? inventory.split(',').map(Number) : [];
        const [bytes, files, directories] = counts;
        const hasInventory = counts.length === 3 && bytes <= folderDownloadLimit && files + directories >= 1 && files + directories <= 4000;
        const price = hasInventory ? zipPrice(bytes, files, directories, zipPrices) :
          zipPrices?.zipBytes === 1 && zipPrices.zipFiles === 1 && zipPrices.zipDirs === 1 ? Number(response.headers['x-codex-zip-price']) : NaN;
        requireValue(Number.isSafeInteger(price) && price > 0, 'ZIP 打包报价无法确认', 502);
        milkBilling.hold(a.id, operation, 'zip_pack', price);
        try { milkBilling.settle(a.id, operation, price); }
        catch (error) { milkBilling.release(a.id, operation); throw error; }
      } catch (error) {
        response.destroy();
        if (transfer) transfers.finish(transfer);
        if (notifyDownloadShortage(error)) return reply.code(204).send();
        throw error;
      }
    }
    if (chunkStart && transferSuccess) {
      try {
        transfer ??= transfers.start(chunkFile, a.id, environment.id, 'up', 1);
        transfers.bind(chunkFile, transfer);
      } catch (error) { response.resume(); throw error; }
    } else if (transfer && !download) {
      if (transferSuccess && (uploading && !chunkPart || chunkFinish)) {
        if (target === '/uploads') {
          const bytes = Number(response.headers['x-codex-file-bytes']);
          if (Number.isSafeInteger(bytes)) transfers.progress(transfer, part, bytes);
        }
        transfers.finishPart(transfer, part);
        if (uploadFinished) milkBilling.rewardActivity(a.id);
      } else if (!transferSuccess && explicitTask === undefined && !chunkPart && !chunkFinish && !chunkStart) transfers.finish(transfer);
    }
    if (kind && response.statusCode && response.statusCode >= 200 && response.statusCode < 300) {
      reply.raw.once('finish', () => {
        try {
          if (accounts.session(request.cookies[cookieName])?.id === a.id) activity.record(String(a.id), kind, environment.id, undefined, undefined, request.ip);
        }
        catch { request.log.error('Customer activity record failed'); }
      });
    }
    const quotaAccount = response.headers['x-codex-quota-account'];
    if (response.statusCode === 200 && typeof quotaAccount === 'string' && /^[a-f0-9]{64}$/.test(quotaAccount)) {
      if (target === '/quota') {
        const data = await readUpstreamJson(response);
        if (data.signedIn && (isDailyQuotaPlan(data.officialPlan) || dailyQuota.lastAttempt(quotaAccount))) {
          const before = dailyQuota.view(quotaAccount);
          dailyQuota.sample(quotaAccount, { plan: data.officialPlan, windows: data.windows }, data.sampledAt ?? quotaReadStarted);
          if (!before?.limited && dailyQuota.view(quotaAccount)?.limited) void pollDailyQuota(true);
        }
        reply.header('Cache-Control', 'private, no-store');
        const official = data.signedIn && isDailyQuotaPlan(data.officialPlan) && dailyQuota.official(quotaAccount);
        return { ...data, ...(official && { ...official, available: true }),
          dailyQuota: dailyQuota.configured(quotaAccount) ? dailyQuota.view(quotaAccount) : undefined };
      }
      if (target === '/quota/reset-card' && response.headers['x-codex-reset-applied'] === '1') {
        dailyQuota.noteReset(quotaAccount, Date.now());
        void quotaWorker(w.socket, environment.id).then((current: QuotaContext) => {
          if (current.account === quotaAccount) return sampleWorker(w.socket, environment.id, current);
        }).catch(() => {});
      }
    }
    if (target === '/codex/account' && response.statusCode === 200 && Date.now() - (loginImports.get(environment.id) ?? 0) > 15_000) {
      loginImports.set(environment.id, Date.now());
      void collectLogins(a.id, environment).catch(() => {});
    }
    if (response.statusCode === 200 && ['/codex/bindings/login', '/codex/bindings/callback', '/codex/callback', '/codex/login'].includes(target)) {
      reply.raw.once('finish', () => { if (!closing) void observeBinding(environment).catch(() => {}); });
    }
    for (const name of ['content-type', 'content-disposition', 'content-security-policy', 'content-length', 'content-range', 'cache-control', 'x-content-type-options', 'x-codex-preview-source']) if (response.headers[name]) reply.header(name, response.headers[name]!);
    if (target === '/files/folder-download' && response.statusCode === 303) reply.header('Location', '/desktop-download');
    if (download && transfer) {
      const metered = transfer;
      if (!transferSuccess) { if (explicitTask === undefined) transfers.finish(metered); }
      else {
        let finished = false;
        const stream = transfers.stream(metered, part);
        stream.on('error', notifyDownloadShortage);
        response.on('error', error => stream.destroy(error));
        reply.raw.once('finish', () => {
          if (!stream.readableEnded) return;
          finished = true;
          try { transfers.finishPart(metered, part); milkBilling.rewardActivity(a.id); }
          catch { request.log.error('Download settlement requires reconciliation'); }
        });
        reply.raw.once('close', () => {
          response.destroy();
          try {
            if (!finished && explicitTask === undefined) transfers.finish(metered);
          } catch { request.log.error('Download metering requires reconciliation'); }
        });
        return reply.send(response.pipe(stream));
      }
    }
    return reply.send(response);
  } });
  const io = new SocketServer(app.server, { serveClient: false, maxHttpBufferSize: 16 * 1024,
    allowRequest: (request, callback) => callback(null, audience === 'client' && (!request.headers.origin || (config.allowedOrigins ?? [(directLoopback({ raw: request, headers: request.headers }) ? 'http://' : 'https://') + request.headers.host]).includes(request.headers.origin))),
  });
  io.use((socket, next) => {
    const a = accounts.session(app.parseCookie(socket.handshake.headers.cookie || '').session);
    if (!a || a.admin || a.audience !== 'client' || unavailableReason(a)) return next(new Error('账号不可用'));
    socket.data.token = app.parseCookie(socket.handshake.headers.cookie || '').session;
    try { socket.data.environment = clientEnvironment(a.id, socket.handshake.auth.environment)?.id; }
    catch { return next(new Error('运行环境无效或已解绑')); }
    socket.data.id = a.id; next();
  });
  io.on('connection', socket => {
    let last = '', busy = false, wallet = '';
    const initial = usableEnvironments(socket.data.id).find(item => item.id === socket.data.environment);
    if (initial) tasks.presence(socket.id, initial.id, initial.uid, false);
    socket.on('workspace.active', () => { if (initial) tasks.touch(initial.id); });
    const timer = setInterval(async () => {
      if (busy) return; busy = true;
      try {
        const a = accounts.session(socket.data.token);
        if (!a || a.id !== socket.data.id || unavailableReason(a)) { socket.disconnect(true); return; }
        const environment = usableEnvironments(a.id).find(item => item.id === socket.data.environment);
        if (!environment) { socket.disconnect(true); return; }
        tasks.presence(socket.id, environment.id, environment.uid, false);
        const balance = milkBilling.wallet(a.id), nextWallet = JSON.stringify(balance);
        if (wallet !== nextWallet) { wallet = nextWallet; socket.emit('wallet.changed', balance); }
        const w = await registered(environment.uid), result = await jsonUpstream(w.socket, 'GET', '/sessions?names=1', undefined,
          { 'x-codex-environment': environment.id });
        const refreshed = accounts.session(socket.data.token);
        if (!refreshed || unavailableReason(refreshed) || !usableEnvironments(refreshed.id).some(item => item.id === environment.id)) { socket.disconnect(true); return; }
        const fingerprint = createHash('sha256').update(JSON.stringify(result)).digest('hex');
        if (fingerprint !== last) { last = fingerprint; socket.emit('sessions.changed', result); }
      } catch { socket.emit('worker.unavailable'); } finally { busy = false; }
    }, 3000);
    socket.on('disconnect', () => { clearInterval(timer); tasks.removePresence(socket.id); });
  });
  let web: FileGuard | undefined;
  try { web = await new FileGuard(webRoot).init(); } catch { /* 未构建时API仍可测试，不能冒充已交付UI */ }
  const usageAbort = new AbortController();
  let usageCollection: Promise<void> | undefined;
  type UsageBinding = { environment: string; uid: number; customer: number; username: string; since: number };
  const usageInFlight = new Map<string, Promise<void>>();
  function collectEnvironmentUsage(binding: UsageBinding, profile: string, pages = 1) {
    const existing = usageInFlight.get(binding.environment);
    if (existing) return existing;
    const work = (async () => {
      try {
        const w = await registered(binding.uid);
        for (let page = 0; page < pages && !usageAbort.signal.aborted; page++) {
          const result = await jsonUpstream(w.socket, 'GET', '/internal/codex-usage?after=' + usageLedger.after(binding.environment),
            undefined, { 'x-codex-environment': binding.environment }, 5000, usageAbort.signal);
          if (!Array.isArray(result.records) || !result.records.length) break;
          if (!accounts.environments(binding.customer).some(row => row.id === binding.environment && row.uid === binding.uid)) break;
          usageLedger.importBatch({ ...binding, since: binding.since || Number.MAX_SAFE_INTEGER }, profile, result.records);
          if (result.records.length < 300) break;
        }
      } catch { /* Leave the durable cursor unchanged on a disconnected Worker. */ }
    })().finally(() => { usageInFlight.delete(binding.environment); });
    usageInFlight.set(binding.environment, work);
    return work;
  }
  const usageBindingQuery = `SELECT b.id AS environment,b.uid,a.id AS customer,a.username,b.usage_bound_at AS since
    FROM environment_bindings b JOIN accounts a ON a.id=b.account_id WHERE a.admin=0`;
  async function collectCodexUsage() {
    const release = await webRelease().catch(() => undefined);
    const profile = typeof release?.profile === 'string' && /^[\w.-]{1,64}$/.test(release.profile) ? release.profile : '未标记';
    const bindings = accounts.db.prepare(usageBindingQuery + ' ORDER BY b.uid').all() as unknown as UsageBinding[];
    for (let index = 0; index < bindings.length; index += 4) {
      if (usageAbort.signal.aborted) return;
      await Promise.all(bindings.slice(index, index + 4).map(binding => collectEnvironmentUsage(binding, profile, 4)));
    }
  }
  const pollUsage = () => { usageCollection ??= collectCodexUsage().catch(() => {}).finally(() => { usageCollection = undefined; }); };
  const usageStart = audience === 'client' ? setTimeout(pollUsage, 5000).unref() : undefined;
  const usagePoll = audience === 'client' ? setInterval(pollUsage, 30_000).unref() : undefined;
  app.get('/api/codex/usage', async request => {
    const account = auth(request), query = (request.query ?? {}) as Record<string, unknown>;
    const environment = clientEnvironment(account.id, query.environment);
    // Give fresh Worker rows a bounded chance to reach the ledger before rendering.
    if (audience === 'client' && !usageAbort.signal.aborted && Number(query.to ?? Date.now()) >= Date.now() - 60_000) {
      const binding = accounts.db.prepare(usageBindingQuery + ' AND b.id=?').get(environment.id) as unknown as UsageBinding | undefined;
      if (binding) {
        const pending = webRelease().catch(() => undefined).then(release => collectEnvironmentUsage(binding, release?.profile || '未标记', 4));
        let timer: ReturnType<typeof setTimeout> | undefined;
        try { await Promise.race([pending, new Promise<void>(resolve => { timer = setTimeout(resolve, 1600); })]); }
        finally { clearTimeout(timer); }
        requireValue(auth(request).id === account.id && clientEnvironment(account.id, environment.id)?.uid === environment.uid, '运行环境已变更', 409);
      }
    }
    return usageLedger.query(query, { environment: environment.id, account: account.id });
  });
  app.get('/api/admin/codex-usage', async request => {
    auth(request, true);
    const query = (request.query ?? {}) as Record<string, unknown>;
    const report = usageLedger.query(query);
    const alias = accounts.db.prepare('SELECT l.label FROM environment_bindings b JOIN environment_labels l ON b.uid=l.uid WHERE b.id=?');
    for (const row of report.rows) {
      if (query.group === 'environment') Object.assign(row, { environmentAlias: alias.get(String(row.key))?.label });
      if (query.group === 'account') Object.assign(row, { accountLabel: usageLedger.accountLabel(String(row.key)) });
    }
    return report;
  });
  let usageCatalog: { at: number; filters: string; models: Promise<{ model: string; label: string }[]> } | undefined;
  app.get('/api/admin/codex-usage/models', async request => {
    auth(request, true);
    const { customer, environment } = (request.query ?? {}) as { customer?: string; environment?: string };
    requireValue((!customer || /^[1-9]\d{0,14}$/.test(customer)) && (!environment || /^[a-f0-9]{32}$/.test(environment)), '模型查询范围无效');
    const filters = (customer ?? '') + ':' + (environment ?? '');
    if (usageCatalog?.filters === filters && usageCatalog.at > Date.now() - 60_000) return { models: await usageCatalog.models };
    const bindings = accounts.db.prepare(`SELECT id,uid FROM environment_bindings WHERE (?='' OR account_id=?)
      AND (?='' OR id=?) ORDER BY uid LIMIT 6`).all(customer ?? '', Number(customer) || 0, environment ?? '', environment ?? '');
    const models = Promise.allSettled(bindings.map(async binding => {
      const worker = await registered(Number(binding.uid));
      const result = await jsonUpstream(worker.socket, 'GET', '/models', undefined, { 'x-codex-environment': String(binding.id) }, 6000);
      return (Array.isArray(result.models) ? result.models : []) as { model: string; label: string }[];
    })).then(rows => {
      const names = new Map<string, { model: string; label: string }>();
      for (const row of rows) if (row.status === 'fulfilled')
        for (const item of row.value) if (typeof item.model === 'string' && typeof item.label === 'string') names.set(item.model,item);
      return [...names.values()];
    });
    usageCatalog = { at: Date.now(), filters, models };
    return { models: await models };
  });
  app.get('/api/admin/codex-usage/official', async request => {
    auth(request, true); return usageLedger.official((request.query ?? {}) as Record<string, unknown>);
  });
  app.get('/api/admin/codex-usage/rates', async request => {
    auth(request, true); return { rates: usageLedger.rates() };
  });
  app.post('/api/admin/codex-usage/rates', async request => {
    const administrator = auth(request, true);
    const group = audit.start(administrator.id, '新增 Codex 官方费率版本', {}, request.ip);
    return group.run('保存估算费率', async () => usageLedger.addRate(request.body));
  });
  const homeAlerts = audience === 'client' ? new HomeStorageAlerts(accounts.db, async () => {
    const release = await webRelease().catch(() => undefined);
    return typeof release?.profile === 'string' && /^[\w.-]{1,64}$/.test(release.profile) ? release.profile : '未标记';
  }, async ({ environment, uid }, signal) => {
    if (deletingCustomers.has(uid)) return;
    const worker = await registered(uid);
    const identity = (await identities()).find(user => user.uid === uid && user.home === worker.homeDir);
    if (!identity) return;
    const result = await jsonUpstream(worker.socket, 'GET', '/internal/home-storage/usage', undefined,
      { 'x-codex-environment': environment }, 25_000, signal);
    if (deletingCustomers.has(uid)) return;
    return { allocated: result.allocated, complete: result.complete === true, linuxUser: identity.username };
  }) : undefined;
  const checkHomeAlerts = () => { void homeAlerts?.check().catch(() => {}); };
  const firstHomeAlert = homeAlerts ? setTimeout(checkHomeAlerts, 60_000).unref() : undefined;
  const homeAlertTimer = homeAlerts ? setInterval(checkHomeAlerts, homeStorageAlertInterval).unref() : undefined;
  if (audience === 'client') addWebviewRoutes(app, { webviews, auth, clientEnvironment, registered, upstream, readUpstreamJson, web });
  async function desktopPackage() {
    const root = path.join(path.dirname(webRoot), 'desktop');
    const guard = await new FileGuard(root).init().catch(() => { throw new AppError(404, '桌面客户端尚未发布'); });
    try {
      const handle = await guard.read('CodexCH.exe').catch(() => { throw new AppError(404, '桌面客户端尚未发布'); });
      try {
        const metadata = await guard.read('desktop-update.json').catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!metadata) return { handle, manifest: undefined };
        const manifest = await (async () => {
          try {
            requireValue((await metadata.stat()).size < 4096, '桌面更新信息无效', 503);
            return JSON.parse(await metadata.readFile('utf8'));
          } finally { await metadata.close(); }
        })();
        const { profile, build, sha256, size, signature } = manifest;
        const release = await webRelease();
        requireValue(profile === release.profile && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(profile) &&
          /^\d{8}\.\d{6}\.\d{3}$/.test(build) && /^[0-9a-f]{64}$/.test(sha256) &&
          typeof signature === 'string' && /^[A-Za-z0-9+/]{512}$/.test(signature) &&
          size > 0 && size === (await handle.stat()).size, '桌面更新包与发布信息不一致', 503);
        return { handle, manifest: { profile, build, sha256, size, signature } };
      } catch (error) {
        await handle.close();
        throw error;
      }
    } finally { await guard.close(); }
  }
  app.get('/api/desktop/update', async request => {
    auth(request);
    const { handle, manifest } = await desktopPackage();
    await handle.close();
    requireValue(manifest, '当前安装包没有编译版本信息', 404);
    return manifest;
  });
  app.get('/api/desktop/download', async (request, reply) => {
    auth(request);
    const { handle, manifest } = await desktopPackage();
    const expected = (request.query as { sha256?: string }).sha256;
    if (expected !== undefined && expected !== manifest?.sha256) {
      await handle.close();
      throw new AppError(409, '桌面客户端版本已更新，请重新下载');
    }
    if (manifest) reply.header('Content-Length', manifest.size).header('X-Desktop-Build', manifest.build);
    return reply.header('Content-Disposition', 'attachment; filename="CodexCH.exe"')
      .header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff')
      .type('application/octet-stream').send(handle.createReadStream());
  });
  let extensionClose: (() => Promise<void>) | undefined;
  let extensionPage = '';
  if (extension && extensionCredential) {
    try {
      const feature = await extension();
      const storage = path.join(config.stateDir, 'extensions', feature.prefix);
      requireValue(/^[a-z][a-z0-9-]{1,40}$/.test(feature.prefix), '模块前缀无效');
      await privateDirectory(storage);
      const loaded = await feature.open({ storage, api: 'http://localhost:' + config.port + '/api', credential: extensionCredential, audience });
      extensionClose = loaded.close;
      extensionPage = feature.prefix;
      app.register(async module => {
        module.addHook('preHandler', async (request, reply) => {
          reply.header('Cache-Control', 'private, no-store');
          requireValue(!request.headers['x-codex-service-credential'], '此入口需要用户会话', 403);
          const account = auth(request, audience === 'admin');
          request[extensionViewer] = { id: account.id, admin: !!account.admin };
        });
        try { loaded.routes(module); }
        catch { console.warn('可选模块路由未完整载入'); }
      }, { prefix: '/' + feature.prefix + '/api' });
    } catch {
      console.warn('可选模块未载入');
    }
  }
  app.get('/*', async (request, reply) => {
    if (request.url.startsWith('/api/')) return reply.code(404).send({ error: '接口不存在' });
    const route = String((request.params as any)['*'] || 'index.html');
    const customerPage = route === 'desktop-download' || route === 'file-reference';
    if (customerPage) {
      auth(request);
      requireValue(audience === 'client', '页面不存在', 404);
    }
    requireValue(web, '前端尚未构建', 503);
    const supportPage = route === 'support' || route === 'support/';
    if (supportPage) {
      requireValue(audience === 'client', '页面不存在', 404);
    }
    const extensionLanding = audience === 'client' && extensionPage && [extensionPage, extensionPage + '/'].includes(route);
    const name = customerPage || supportPage || extensionLanding ? 'index.html' : route;
    if (['service-worker.js', 'manifest.webmanifest', 'web-release.json'].includes(name))
      requireValue(audience === 'client', '页面不存在', 404);
    const handle = await web.read(name);
    if (['index.html', 'testtest.html', 'service-worker.js', 'manifest.webmanifest', 'web-release.json'].includes(name)) {
      reply.header('Cache-Control', 'no-store');
    } else if (/^assets\/[A-Za-z0-9_][A-Za-z0-9_.-]*-[A-Za-z0-9_-]{8}\.(?:js|css|svg|png|woff2)$/.test(name)) {
      // Vite 发布产物按内容命名。下一次导航读取新 HTML 并使用新的资源 URL。
      reply.header('Cache-Control', 'public, max-age=31536000, immutable');
    }
    const ext = path.extname(name), types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };
    reply.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    reply.type(types[ext] || 'application/octet-stream'); return reply.send(handle.createReadStream());
  });
  app.addHook('preClose', async () => { closing = true; io.engine.close(); });
  app.addHook('onClose', async () => {
    clearInterval(quotaTimer);
    clearInterval(uploadCleanup); clearInterval(expireTerminals); clearInterval(paidTimer); clearInterval(transferTimer);
    clearInterval(compressionTimer); clearInterval(runtimeBilling); clearInterval(ticketNotify); clearInterval(previewCleanup);
    clearTimeout(firstHomeAlert); clearInterval(homeAlertTimer);
    clearTimeout(usageStart); clearInterval(usagePoll);
    usageAbort.abort();
    io.removeAllListeners();
    await usageCollection; await Promise.all(usageInFlight.values());
    await quotaPoll; await Promise.allSettled(quotaChecks.values()); await pool.close();
    await homeAlerts?.close(); await compression.close(); await generalTickets.close();
    await backupManager?.then(manager => manager.close(), () => {});
    await extensionClose?.().catch(() => {});
    accounts.close(); await web?.close();
  });
  return app;
}
