import multipart from '@fastify/multipart';
import path from 'node:path';
import { readFile, readlink, readdir, realpath, rm, stat, statfs } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { server } from './http.js';
import { checkVersion, Files, previewLimit, textContent, webUploadLimit } from './files.js';
import { DirectoryChanges } from './directory-changes.js';
import { SessionArtifacts } from './session-artifacts.js';
import { ChunkUploads } from './chunk-uploads.js';
import { Rollouts } from './rollouts.js';
import { AppError, requireValue, type WorkerConfig } from './common.js';
import { Conversations } from './conversations.js';
import { createSessionWorkspace, listSessionWorkspaces } from './session-workspaces.js';
import { Codex } from './codex.js';
import { isIP } from 'node:net';
import { CodexAccount } from './codex-account.js';
import { CodexCredentials } from './codex-credentials.js';
import { CustomerTerminal } from './customer-terminal.js';
import { ClientActivity } from './client-activity.js';
import { DesktopFiles } from './desktop-files.js';
import { readModelPolicy } from './model-policy.js';
import { FileGuard, parts } from './guard.js';
import { fileTypeFromBuffer } from 'file-type';
import sharp from 'sharp';
import { folderArchive } from './folder-archive.js';
import { Readable } from 'node:stream';
import { defaultStorageQuota } from './storage-quota.js';
import { defaultOutputRule, Rules } from './rules.js';
import { installSkill, installedSkills, reviewSkill, uninstallSkill } from './skills.js';
import { PaidTurns } from './paid-turns.js';
import { isPaidOperation, paidMessageOperation } from './paid-slots.js';
import { WorkMeter } from './work-meter.js';
import { HomeStorage } from './home-storage.js';
import { GeneratedImages } from './generated-images.js';
import { WorkerBackupSources } from './backup-sources.js';
import { addWorkerWebviewRoute } from './webview-routes.js';
import { isDailyQuotaPlan } from './pro-quota.js';
import { compressionSpec, ImageCompression } from './image-compression.js';
import { generatedPreviewRoot, PreviewPairs } from './preview-pairs.js';
import { WorkerCodexUsage } from './codex-usage-source.js';
async function hasUidCodex(uid: number) {
  if (process.platform !== 'linux') return false;
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    const base = '/proc/' + pid;
    try {
      if ((await stat(base)).uid !== uid) continue;
      if ((await readFile(base + '/comm', 'utf8')).trim() === 'codex' || path.basename(await readlink(base + '/exe')) === 'codex') return true;
    }
    catch (error) {
      if (!['ENOENT', 'EACCES', 'EPERM', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return false;
}
export async function worker(config: WorkerConfig, openCodex = (cwd: string, credentialHome?: string) =>
  new Codex(config.homeDir, cwd, undefined, undefined, credentialHome)) {
  if (process.getuid) requireValue(process.getuid() === config.uid && config.uid >= 1000, 'Worker身份不匹配', 500);
  const app = server(), files = await Files.create(config), rollouts = new Rollouts(config.sessionsDir);
  const chunks = new ChunkUploads(files);
  const rules = new Rules(config.homeDir, config.uid);
  await rules.initializeGuide().catch(() => { app.log.warn('Rule directory could not be initialized'); });
  const installOutputRule = async () =>
    rules.installDefaultOutputRule(await readFile(new URL('./' + defaultOutputRule, import.meta.url), 'utf8'));
  await installOutputRule().catch(error => { app.log.warn({ err: error }, 'Default output rule migration could not be completed'); });
  const loginDb = new DatabaseSync(path.join(config.stateDir, 'client-activity.sqlite'));
  const meter = new WorkMeter(loginDb);
  const compression = new ImageCompression(files, loginDb);
  meter.recover();
  const credentials = new CodexCredentials(config.homeDir, path.join(config.stateDir, 'codex-accounts'));
  await credentials.initialize();
  const nativeClients = new Set<Codex>();
  function nativeClient(cwd: string, credentialHome?: string, identityRead = false) {
    requireValue(identityRead || !conversations.changingAccount, '正在切换 Codex 账号，请稍后重试', 409, 'CODEX_ACCOUNT_SWITCHING');
    const cli = openCodex(cwd, credentialHome);
    if (!credentialHome) {
      nativeClients.add(cli);
      cli.once('disconnect', () => void cli.waitForClose().finally(() => nativeClients.delete(cli)));
    }
    return cli;
  }
  const conversations = new Conversations(config, rollouts, nativeClient, rules, meter, async value => {
    const segments = parts(value, true);
    try {
      const expected = path.join(files.upload.root, ...segments);
      return await files.upload.directory(segments.join('/'), async directory => {
        requireValue(await realpath(directory) === expected, '指定的基准目录已变化，请重新选择', 409);
        return expected;
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(409, '指定的基准目录不存在或无法访问，请重新选择');
    }
  });
  const codexUsage = new WorkerCodexUsage(config, loginDb, turn => conversations.historicalTurnOwner(turn));
  await conversations.recoverWorkspaceMoves();
  conversations.usage = codexUsage;
  const paidTurns = new PaidTurns(loginDb);
  const activity = new ClientActivity(loginDb);
  const loginIP = (request: { headers: Record<string, unknown> }) => {
    const ip = request.headers['x-codex-client-ip'];
    return typeof ip === 'string' && isIP(ip) ? ip : undefined;
  };
  const codexAccount = new CodexAccount(() => nativeClient(config.homeDir), (owner, ip) => {
    if (/^[a-f0-9]{32}$/.test(owner)) activity.record(owner, 'codex_login', owner, undefined, undefined, ip);
  });
  const terminal = new CustomerTerminal(config);
  let staged: { owner: string; path: string; login: CodexAccount; ip?: string; expected?: string; expires?: ReturnType<typeof setTimeout>; checking?: Promise<any> } | undefined;
  async function readIdentity(credentialHome?: string, refreshToken = false) {
    const cli = nativeClient(config.homeDir, credentialHome, true);
    try { await cli.ready; return await cli.request('account/read', { refreshToken }); }
    finally { await cli.waitForClose(); }
  }
  async function clearStaged() {
    const attempt = staged;
    staged = undefined;
    if (!attempt) return;
    clearTimeout(attempt.expires);
    await attempt.login.cancel(attempt.owner).catch(() => {});
    await attempt.login.shutdown();
    await rm(attempt.path, { recursive: true, force: true });
  }
  async function changeActive<T>(work: () => Promise<T>) {
    return conversations.logout(async () => {
      requireValue(!codexAccount.loginPending, '请先完成或取消当前 Codex 登录', 409);
      codexAccount.refreshBinding();
      await Promise.all([...nativeClients].map(cli => cli.waitForClose()));
      requireValue(!terminal.isRunning() && !await hasUidCodex(config.uid), '此运行环境还有打开的终端或原生 Codex 进程，请正常退出后重试', 409);
      return work();
    });
  }
  const validateGeneration = (value: unknown) => {
    requireValue(value === credentials.view().generation, 'Codex 账号状态已变化，请刷新后重试', 409);
  };
  function validateActiveGeneration(value: unknown) {
    requireValue(value === credentials.activeGeneration(), '当前 Codex 账号已变化，请刷新后重试', 409, 'CODEX_CREDENTIAL_CHANGED');
  }
  conversations.verifyAuthGeneration = validateActiveGeneration;
  let planObservation: { generation: string; plan: string } | undefined;
  function quotaIdentity() {
    const state = credentials.view(), generation = credentials.activeGeneration();
    const account = state.accounts.find(row => row.id === state.current && row.type === 'chatgpt');
    return { account: account?.id, generation, plan: account &&
      (planObservation?.generation === generation ? planObservation.plan : account.plan) };
  }
  function rememberQuotaPlan(plan: unknown) {
    if (typeof plan === 'string') planObservation = { generation: credentials.activeGeneration(), plan };
  }
  conversations.deferQuotaQueue = () => isDailyQuotaPlan(quotaIdentity().plan);
  conversations.authorizeQuota = (permit, officialPlan) => {
    rememberQuotaPlan(officialPlan);
    const current = quotaIdentity();
    if (typeof permit === 'string') requireValue(permit === current.generation, '当前 Codex 账号已变化，请刷新后重试', 409);
    requireValue(!isDailyQuotaPlan(current.plan ?? officialPlan) || typeof permit === 'string' && current.account,
      '此 Codex 账号需要先核对官方周额度', 503);
  };
  const desktop = new DesktopFiles(config);
  const homeFiles = await new FileGuard(config.homeDir).init();
  const previewRoot = generatedPreviewRoot(config);
  const previewPairs = new PreviewPairs(loginDb, homeFiles, files.upload, previewRoot, (reference, absolute) => rollouts.generatedImage(reference, absolute));
  app.post('/files/preview-pairs', async request => {
    owner(request);
    return previewPairs.check(request.body);
  });
  const backupSources = new WorkerBackupSources(config, homeFiles, () => files.trashBackupRevision());
  const homeStorage = new HomeStorage(config, homeFiles, conversations, files, loginDb, () => hasUidCodex(config.uid));
  const generatedImages = new GeneratedImages(loginDb, homeFiles, files.upload, config.uid,
    owner => conversations.deletedNativeThreads(owner), () => conversations.imageHistory());
  conversations.beforeNativeDelete = threads => generatedImages.rememberBeforeDelete(threads);
  conversations.retainUsageBeforeDelete = async threads => codexUsage.retainBeforeDelete(await rollouts.filesForNative(threads));
  conversations.onNativeDeleted = (thread, environment) => codexUsage.markDeleted(thread, environment);
  for (const row of conversations.confirmedDeletions()) {
    for (const thread of [String(row.native_id), ...JSON.parse(String(row.descendants))])
      codexUsage.markDeleted(thread, String(row.owner));
  }
  await app.register(multipart, { limits: { fileSize: webUploadLimit + 1, files: 1, fields: 0, parts: 1 }, throwFileSizeLimit: false });
  app.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));
  app.get('/health', async () => ({ ok: true, uid: config.uid }));
  app.post('/internal/install-output-rule', async () => {
    await installOutputRule();
    return { ok: true };
  });
  let scanningCompression = false;
  app.post('/internal/compression/quote', async request => {
    owner(request);
    requireValue(!scanningCompression, '正在核对其他图片目录，请稍后重试', 429);
    scanningCompression = true;
    try { return await compression.quote(compressionSpec(request.body)); }
    finally { scanningCompression = false; }
  });
  app.post<{ Params: { id: string } }>('/internal/compression/:id', async request => {
    const { spec, total, quota } = request.body as any;
    return compression.start(owner(request), request.params.id, compressionSpec(spec), total, quota);
  });
  app.get<{ Params: { id: string } }>('/internal/compression/:id', async request => compression.status(owner(request), request.params.id));
  app.delete<{ Params: { id: string } }>('/internal/compression/:id', async request => compression.cancel(owner(request), request.params.id));
  const owner = (request: { headers: Record<string, string | string[] | undefined> }) => String(request.headers['x-codex-environment'] ?? '');
  const storageLimit = (request: { headers: Record<string, string | string[] | undefined> }) => Number(request.headers['x-codex-storage-quota'] ?? defaultStorageQuota);
  const contentBytes = (value: unknown) => typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0;
  app.addHook('preHandler', async request => {
    const environment = owner(request);
    if (environment && /^\/(?:codex|quota|models|sessions|internal\/(?:paid-turns|codex-quota))(?:[/?]|$)/.test(request.url)) credentials.validateOwner(environment);
    if (conversations.changingAccount) {
      requireValue(!/^\/(?:codex|quota|models|terminal|sessions|internal\/paid-turns)(?:[/?]|$)/.test(request.url),
        '正在切换 Codex 账号，请稍后重试', 409, 'CODEX_ACCOUNT_SWITCHING');
    }
    if (conversations.inMaintenance) {
      const native = /^\/(?:codex|quota|models|terminal|internal\/paid-turns)(?:[/?]|$)/.test(request.url) || request.url.startsWith('/sessions?names=1');
      const writes = !['GET', 'HEAD'].includes(request.method) && /^\/(?:sessions|files|uploads|trash|desktop|rules)(?:[/?]|$)/.test(request.url);
      requireValue(!native && !writes, '该运行环境正在维护，请稍后重试', 409);
    }
    const value = request.headers['x-codex-task-slots'];
    if (value !== undefined) conversations.setSlotLimit(Number(value));
    const rules = request.headers['x-codex-model-policy'];
    if (typeof rules === 'string') conversations.setModelPolicy(owner(request), readModelPolicy(JSON.parse(rules)));
  });
  app.get('/internal/home-storage', async () => homeStorage.scan());
  app.get('/internal/home-storage/usage', async () => homeStorage.quotaUsage());
  app.get<{ Params: { id: string } }>('/internal/backup/:id', async (request, reply) => {
    async function* inventory() {
      try {
        for await (const item of backupSources.inventory(request.params.id)) yield JSON.stringify(item) + '\n';
        yield '{"complete":true}\n';
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        yield JSON.stringify({ error: error.message }) + '\n';
      }
    }
    return reply.type('application/x-ndjson').send(Readable.from(inventory()));
  });
  app.get<{ Params: { id: string; index: string }; Querystring: { offset: string; length: string } }>(
    '/internal/backup/:id/file/:index', async (request, reply) => {
      const { id, index } = request.params, { offset, length } = request.query;
      const data = await backupSources.read(id, Number(index), Number(offset), Number(length));
      return reply.type('application/octet-stream').header('Content-Length', data.length).send(data);
    });
  app.delete<{ Params: { id: string } }>('/internal/backup/:id', async request => {
    await backupSources.close(request.params.id);
    return { ok: true };
  });
  app.get('/internal/home-storage/history', async request => homeStorage.history(owner(request)));
  app.get('/internal/home-storage/images', async request => generatedImages.scan(owner(request)));
  app.post('/internal/home-storage/images/plan', async request => generatedImages.prepare(owner(request), (request.body as any)?.images));
  app.post('/internal/home-storage/images/execute', async request => {
    const actor = owner(request), { id, confirmation } = (request.body ?? {}) as any;
    requireValue(typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) && confirmation === '清理生图副本', '请确认生图副本清理');
    return homeStorage.runImageCleanup(actor, id, save => files.quota.run(() =>
      generatedImages.clean(actor, id, () => terminal.isRunning() ? Promise.resolve(true) : hasUidCodex(config.uid), save)));
  });
  app.post('/internal/home-storage/plan', async request => homeStorage.prepare(owner(request), (request.body as any)?.sessions));
  app.post('/internal/home-storage/execute', async request => {
    const { id, confirmation } = (request.body as any) ?? {};
    requireValue(typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id), '清理计划标识无效');
    return homeStorage.execute(owner(request), id, confirmation);
  });
  app.post('/internal/home-storage/database', async (request, reply) => {
    const { id, name, confirmation } = (request.body ?? {}) as Record<string, unknown>;
    const backup = await homeStorage.prepareDatabase(owner(request), id, name, confirmation, () => terminal.isRunning());
    return reply.header('Content-Length', backup.size).header('x-codex-backup-sha256', backup.digest)
      .header('x-codex-backup-key', backup.key).type('application/octet-stream').send(backup.stream);
  });
  app.post('/internal/home-storage/database/:id/finish', async request => {
    const { id } = request.params as { id: string };
    const { key, archived } = (request.body ?? {}) as Record<string, unknown>;
    return homeStorage.finishDatabase(owner(request), id, key, archived);
  });
  app.get('/codex/account', async request => codexAccount.status(owner(request)));
  async function bindings(environment: string) {
    credentials.validateOwner(environment);
    if (!credentials.view().current && !staged && !codexAccount.loginPending) {
      try { return await credentials.exclusive(environment, () => credentials.adopt(() => readIdentity())); }
      catch { return { ...credentials.view(), unmanaged: true }; }
    }
    return credentials.view();
  }
  app.get('/codex/bindings', request => bindings(owner(request)));
  app.get('/internal/codex-quota', async request => {
    const environment = owner(request);
    requireValue(/^[a-f0-9]{32}$/.test(environment) && !conversations.changingAccount, '运行环境或账号正在变更', 409);
    const current = quotaIdentity();
    if (!current.account && planObservation?.generation === current.generation && isDailyQuotaPlan(planObservation.plan))
      await bindings(environment);
    return { ...quotaIdentity(), ...conversations.quotaWork(environment) };
  });
  app.post('/internal/codex-quota/sample', async request => {
    const before = quotaIdentity(), body = request.body as any;
    requireValue(before.account && before.account === body?.account && before.generation === body?.generation,
      'Codex 账号已变化', 409);
    const result = await conversations.quota(owner(request), before.generation);
    validateActiveGeneration(before.generation);
    requireValue(result.signedIn && !conversations.changingAccount, 'Codex 登录不可用或正在更换账号', 409);
    rememberQuotaPlan(result.officialPlan);
    return { ...quotaIdentity(), windows: result.windows, sampledAt: result.sampledAt };
  });
  app.post('/internal/codex-quota/finish', async request => {
    const current = quotaIdentity(), body = request.body as any;
    requireValue(current.account && current.account === body?.account && current.generation === body?.generation,
      'Codex 账号已变化', 409);
    await conversations.finishQuotaTurns(owner(request));
    return { ok: true };
  });
  app.post('/internal/codex-quota/drain', async request => {
    const body = request.body as any, environment = owner(request);
    const current = quotaIdentity();
    requireValue(current.account && current.account === body?.account && current.generation === body?.generation &&
      conversations.quotaWork(environment).waiting.includes(body?.session), '排队消息或账号已变化', 409);
    return conversations.controlQueue(body.session, 'retry', environment, undefined, undefined, current.generation);
  });
  // Internal routes only. The Gateway never maps these to the public customer API.
  app.get('/internal/codex-pool', async request => {
    const environment = owner(request);
    requireValue(/^[a-f0-9]{32}$/.test(environment), '运行环境无效', 403);
    requireValue(!conversations.changingAccount && !conversations.inMaintenance, '当前运行环境正在变更或维护', 409);
    const state = await bindings(environment);
    requireValue(!('unmanaged' in state), '此环境的凭据需要人工核对', 409);
    return credentials.exclusive(environment, () => credentials.poolSnapshot());
  });
  app.post('/internal/codex-pool/export', async request => {
    const { id, generation, fingerprint } = (request.body ?? {}) as Record<string, string>;
    return credentials.exclusive(owner(request), () => {
      validateGeneration(generation);
      return credentials.poolExport(id, fingerprint);
    });
  });
  app.post('/internal/codex-pool/refresh', async request => {
    const { id, generation, expected } = (request.body ?? {}) as Record<string, string>;
    return changeActive(() => credentials.exclusive(owner(request), async () => {
      validateGeneration(generation);
      requireValue(!staged, '请等待登录结束', 409);
      return credentials.refreshActive(id, expected, refresh => readIdentity(undefined, refresh));
    }));
  });
  app.post('/internal/codex-pool/install', async request => {
    const { id, generation, data, expected } = (request.body ?? {}) as Record<string, string>;
    const install = () => credentials.exclusive(owner(request), () => {
      validateGeneration(generation);
      requireValue(!staged && !codexAccount.loginPending && !conversations.inMaintenance, '请等待登录或维护结束', 409);
      return credentials.poolInstall(id, data, expected, stage => readIdentity(stage));
    });
    if (!credentials.view().current || credentials.view().current === id) return changeActive(install);
    return install();
  });
  app.post('/codex/logout', async request => changeActive(() => credentials.exclusive(owner(request), async () => {
    const { current } = await credentials.adopt(() => readIdentity());
    requireValue(current, '当前没有可解绑的文件账号', 409);
    await clearStaged();
    await credentials.remove(current, () => readIdentity());
    return { status: 'required' };
  })));
  app.post('/codex/bindings/switch', async request => {
    const { id, generation } = (request.body ?? {}) as Record<string, unknown>;
    validateGeneration(generation);
    requireValue(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) && id !== credentials.view().current && !staged,
      '请选择另一个已绑定账号，并先结束待处理登录', 409);
    return changeActive(() => credentials.exclusive(owner(request), async () => {
      validateGeneration(generation);
      return credentials.activate(id, refresh => readIdentity(undefined, refresh));
    }));
  });
  app.post('/codex/bindings/unbind', async request => {
    const { id, generation } = (request.body ?? {}) as Record<string, unknown>;
    validateGeneration(generation);
    requireValue(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id), '账号标识无效');
    requireValue(!staged?.checking, '等待当前登录校验结束后重试', 409);
    if (id !== credentials.view().current) {
      if (staged?.expected === id) await clearStaged();
      return credentials.exclusive(owner(request), () => {
        validateGeneration(generation);
        return credentials.remove(id, () => readIdentity());
      });
    }
    return changeActive(() => credentials.exclusive(owner(request), async () => {
      validateGeneration(generation);
      await clearStaged();
      return credentials.remove(id, () => readIdentity());
    }));
  });
  async function checkStaged(requestOwner: string) {
    const attempt = staged;
    requireValue(attempt?.owner === requestOwner, '没有属于当前运行环境的登录请求', 409);
    return attempt.checking ??= (async () => {
      const state = await attempt.login.status(requestOwner);
      if (state.status !== 'ready') return state;
      const identity = await readIdentity(attempt.path);
      const fresh = await credentials.exclusive(requestOwner, () => credentials.store(attempt.path, identity, attempt.expected));
      const current = credentials.view().current;
      if (!current || fresh.account.id === current) {
        // Close the staging process before touching the active authentication file.
        await clearStaged();
        await changeActive(() => credentials.exclusive(requestOwner, () => {
          validateGeneration(fresh.next.generation);
          return credentials.activate(fresh.account.id, refresh => readIdentity(undefined, refresh), fresh);
        }));
      } else await clearStaged();
      activity.record(requestOwner, 'codex_login', requestOwner, undefined, undefined, attempt.ip);
      return { status: 'ready' as const };
    })().catch(async error => {
      if (staged === attempt) await clearStaged();
      throw error;
    }).finally(() => { attempt.checking = undefined; });
  }
  app.post('/codex/bindings/login', async request => {
    const { mode, apiKey, expected, generation } = (request.body ?? {}) as Record<string, unknown>;
    validateGeneration(generation);
    requireValue(!staged && !codexAccount.loginPending, '当前运行环境已有一个绑定请求', 409);
    requireValue(expected === undefined || credentials.view().accounts.some(row => row.id === expected), '目标账号未绑定', 404);
    const stage = await credentials.stage();
    if (staged || generation !== credentials.view().generation || conversations.changingAccount) {
      await rm(stage, { recursive: true, force: true });
      throw new AppError(409, 'Codex 账号状态已变化，请重试');
    }
    const environment = owner(request);
    const login = new CodexAccount(() => nativeClient(config.homeDir, stage));
    staged = { owner: environment, path: stage, login, ip: loginIP(request), expected: expected as string | undefined };
    staged.expires = setTimeout(() => { if (!staged?.checking) void clearStaged().catch(() => {}); }, 16 * 60_000).unref();
    try {
      const state = await login.start(mode, apiKey, environment);
      return state.status === 'ready' ? checkStaged(environment) : state;
    } catch (error) { await clearStaged(); throw error; }
    finally { if (request.body && typeof request.body === 'object') delete (request.body as any).apiKey; }
  });
  app.get('/codex/bindings/login', request => checkStaged(owner(request)));
  app.post('/codex/bindings/callback', async request => {
    const environment = owner(request);
    requireValue(staged?.owner === environment, '绑定请求已结束', 409);
    await staged.login.submitCallback((request.body as any)?.url, environment);
    return checkStaged(environment);
  });
  app.delete('/codex/bindings/login', async request => {
    requireValue(staged?.owner === owner(request) && !staged.checking, '绑定正在校验或已结束', 409);
    await clearStaged();
    return { status: 'required' };
  });
  app.post('/codex/skills', async request => conversations.runAuxiliary(async () => {
    requireValue((await codexAccount.status(owner(request))).status === 'ready', '请先在当前运行环境登录 Codex', 409);
    return installSkill(config.homeDir, (request.body as any)?.text, (home, text) => reviewSkill(home, text, () => conversations.models()));
  }));
  app.get('/codex/skills', async () => installedSkills(config.homeDir));
  app.delete('/codex/skills/:name', async request => uninstallSkill(config.homeDir, (request.params as { name: string }).name));
  app.get('/codex/inspect', async () => ({ status: await codexAccount.inspect(() => hasUidCodex(config.uid), conversations.activeClient()) }));
  app.get('/codex/binding', async request => ({ ...await codexAccount.bindingStatus(owner(request)), credentialGeneration: credentials.activeGeneration() }));
  app.get('/activity/logins', async request => {
    const environment = owner(request), query = request.query as { occurred?: string; id?: string };
    requireValue(/^[a-f0-9]{32}$/.test(environment), '运行环境无效');
    const occurred = Number(query.occurred);
    const cursor = query.id && /^[a-f0-9]{32}$/.test(query.id) && Number.isSafeInteger(occurred) && occurred > 0
      ? { occurred, id: query.id } : undefined;
    return { records: activity.list(environment, cursor) };
  });
  app.post('/codex/login', async request => {
    const body = request.body as any;
    requireValue(!credentials.view().current && !staged, '请到设置完成已绑定账号或正在进行的登录', 409);
    try { return await codexAccount.start(body?.mode, body?.apiKey, owner(request), loginIP(request)); }
    finally { if (body && typeof body === 'object') delete body.apiKey; }
  });
  app.post('/codex/callback', async request => codexAccount.submitCallback((request.body as any)?.url, owner(request)));
  app.delete('/codex/login', async request => codexAccount.cancel(owner(request)));
  app.post('/terminal', async request => {
    const body = request.body as { owner?: string; replace?: boolean } | undefined;
    requireValue(typeof body?.owner === 'string' && /^[a-f0-9]{64}$/.test(body.owner), '终端会话无效');
    return terminal.open(body.owner, body.replace === true);
  });
  app.get('/terminal/:id', async request => terminal.read((request.params as any).id, (request.query as any).cursor));
  app.post('/terminal/:id', async request => terminal.write((request.params as any).id, request.body));
  app.delete('/terminal/:id', async request => terminal.end((request.params as any).id));
  app.get('/desktop/manifest', async request => desktop.list((request.query as any).folder));
  app.put('/desktop/directory', async request => desktop.directory((request.body as any)?.path));
  app.get('/desktop/file', async (request, reply) => {
    const file = await desktop.download((request.query as any).path);
    return reply.type('application/octet-stream').header('Content-Length', file.size)
      .header('Content-Disposition', 'attachment').header('Content-Security-Policy', "sandbox; default-src 'none'").send(file.stream);
  });
  app.put('/desktop/file', async (request, reply) => {
    const { path, expected, sha256 } = request.query as any;
    requireValue(request.headers['content-type'] === 'application/octet-stream' && request.body, '缺少文件数据');
    const result = await desktop.upload(path, expected, sha256, request.body as Readable, files.quota, storageLimit(request), contentBytes(request.headers['content-length']));
    reply.header('X-Codex-File-Bytes', result.size);
    return result;
  });
  app.get('/files', async request => {
    const query = request.query as { path?: string; offset?: string };
    const offset = Number(query.offset ?? 0);
    requireValue(Number.isSafeInteger(offset) && offset >= 0, '无效的目录分页位置');
    return { files: await files.list(query.path || '', offset), limit: 2000, uploadRoot: config.uploadDir };
  });
  const directoryChanges = new DirectoryChanges(files.upload);
  const workspaceChanges = new DirectoryChanges(homeFiles);
  const sessionArtifacts = new SessionArtifacts(files.upload, conversations);
  app.get('/session-artifacts', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const abort = new AbortController();
    const cancel = () => abort.abort();
    reply.raw.once('close', cancel);
    try { return await sessionArtifacts.listing(owner(request), (request.query as { after?: string }).after, abort.signal); }
    finally { reply.raw.off('close', cancel); }
  });
  app.get<{ Params: { id: string } }>('/session-artifacts/:id/manifest', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return sessionArtifacts.manifest(request.params.id, owner(request));
  });
  app.get<{ Params: { id: string }; Querystring: { path?: string; directory?: string; expected?: string; verify?: string } }>(
    '/session-artifacts/:id/file', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { handle, stat } = await sessionArtifacts.openFile(request.params.id, owner(request), request.query);
      if (request.query.verify === '1') { await handle.close(); return { ok: true }; }
      const name = request.query.path!.split('/').at(-1)!;
      return reply.type('application/octet-stream').header('Content-Length', stat.size).header('X-Content-Type-Options', 'nosniff')
        .header('Content-Security-Policy', "sandbox; default-src 'none'")
        .header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name))
        .send(handle.createReadStream({ autoClose: true }));
    });
  app.get('/files/changes', async (request, reply) => {
    const query = request.query as { path?: string; after?: string };
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once('close', cancel);
    try { return await directoryChanges.wait(query.path ?? '', query.after, controller.signal); }
    finally { reply.raw.off('close', cancel); }
  });
  app.addHook('preClose', async () => {
    sessionArtifacts.close();
    workspaceChanges.close();
    directoryChanges.close();
  });
  app.get('/storage', async request => ({ bytes: await files.quota.usage(), limit: storageLimit(request) }));
  app.get('/rules', async request => {
    const query = request.query as { session?: string; file?: string };
    const session = await conversations.ruleSession(query.session);
    const result = await rules.view(session, query.file);
    if (!session || !('effective' in result) || !Array.isArray(result.effective)) return result;
    const current = new Map(result.effective.map(rule => [rule.filename, rule.contentHash]));
    const changedRules = conversations.lastAppliedRules(session, owner(request))
      .filter(rule => current.get(rule.filename) !== rule.contentHash).map(rule => rule.filename);
    return { ...result, changedRules };
  });
  app.post('/rules', async request => {
    const query = request.query as { session?: string };
    return rules.change(request.body, await conversations.ruleSession(query.session));
  });
  app.post('/files/folder', async request => files.mkdir((request.body as any)?.path));
  app.post('/files/rename', async request => files.rename((request.body as any)?.source, (request.body as any)?.destination, (request.body as any)?.expected));
  app.post('/files/trash', async request => files.remove((request.body as any)?.path, (request.body as any)?.expected));
  app.delete('/files/item', async request => {
    const { path, expected } = (request.body ?? {}) as { path?: string; expected?: string };
    const removed = await files.remove(path!, expected);
    return files.emptyTrash(removed.id);
  });
  app.post('/files/batch', async request => {
    const { operation, items, target } = (request.body ?? {}) as any;
    return files.batch(operation, items, target, storageLimit(request));
  });
  app.get('/files/text', async request => files.readText((request.query as any).path));
  addWorkerWebviewRoute(app, files.upload);
  app.post('/files/directory-sizes', async request => files.directorySizes((request.body as any)?.paths));
  app.get('/desktop/directory-size', async (request, reply) => {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once('close', cancel);
    try { return await files.desktopDirectorySize((request.query as { path?: string }).path, controller.signal); }
    finally { reply.raw.off('close', cancel); }
  });
  app.put('/files/text', { bodyLimit: 20 * 1024 * 1024 }, async request => {
    const { text, version } = (request.body ?? {}) as any;
    return files.writeText((request.query as any).path, text, version, storageLimit(request));
  });
  app.get('/files/media', async (request, reply) => {
    const names = parts((request.query as any).path);
    requireValue(names.every(name => !name.startsWith('.')), '隐藏文件不可预览', 403);
    const handle = await files.upload.read(names.join('/'));
    try {
      const size = (await handle.stat()).size;
      requireValue(size > 0 && size < previewLimit, '文件大小超出预览范围', 413);
      const header = Buffer.alloc(Math.min(size, 4100));
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      const format = await fileTypeFromBuffer(header.subarray(0, bytesRead));
      requireValue(format?.mime.match(/^(?:image\/(?:jpeg|png|gif|webp|avif|bmp)|audio\/[a-z\d.+-]+|video\/[a-z\d.+-]+)$/i), '该媒体格式无法预览', 415);
      reply.type(format!.mime).header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "sandbox; default-src 'none'");
      return reply.send(handle.createReadStream({ start: 0, end: size - 1, autoClose: true }));
    } catch (error) { await handle.close(); throw error; }
  });
  app.get('/trash', async () => ({ entries: files.deleted() }));
  app.post('/trash/empty', async () => files.emptyTrash());
  app.post('/trash/restore', async request => files.restore((request.body as any)?.id, storageLimit(request)));
  app.post('/uploads', async (request, reply) => {
    const item = await request.file(); requireValue(item, '请选择文件');
    const result = await files.save(item.file, item.filename, item.mimetype, webUploadLimit, undefined, undefined, storageLimit(request));
    reply.header('X-Codex-File-Bytes', result.size);
    return result;
  });
  app.post('/uploads/chunks', async request => chunks.start(owner(request), request.body, storageLimit(request)));
  app.put('/uploads/chunks/:transfer', async request => {
    requireValue(request.headers['content-type'] === 'application/octet-stream' && request.body, '缺少分片数据');
    return chunks.append(owner(request), (request.params as any).transfer, Number((request.query as any).offset), request.body as Readable);
  });
  app.post('/uploads/chunks/:transfer/finish', async (request, reply) => {
    const result = await chunks.finish(owner(request), (request.params as any).transfer, storageLimit(request));
    if (result.replayed) reply.header('X-Codex-Upload-Replayed', '1');
    reply.header('X-Codex-File-Bytes', result.size);
    return result;
  });
  app.post('/internal/uploads/cleanup', async () => { await chunks.cleanExpired(); return { ok: true }; });
  let storageSample: Promise<number> | undefined;
  let storageSampleAt = 0;
  async function sampledStorage() {
    if (!storageSample || Date.now() > storageSampleAt + 60_000) {
      storageSampleAt = Date.now();
      storageSample = files.quota.usage().catch(error => { storageSample = undefined; throw error; });
    }
    return await storageSample;
  }
  app.get('/internal/storage-usage', async () => ({ bytes: await sampledStorage() }));
  app.get('/internal/storage-room', async () => {
    const space = await statfs(config.homeDir);
    return { free: space.bavail * space.bsize };
  });
  app.get('/files/capacity', async request => ({ used: await sampledStorage(), total: storageLimit(request) }));
  app.put('/files/content', async (request, reply) => {
    requireValue(request.headers['content-type'] === 'application/octet-stream' && request.body, '缺少文件数据');
    const result = await files.saveAt(request.body as Readable, (request.query as any).path, storageLimit(request), contentBytes(request.headers['content-length']));
    reply.header('X-Codex-File-Bytes', result.size);
    return result;
  });
  app.get('/files/download', async (request, reply) => {
    const handle = await files.upload.read((request.query as any).path);
    let start = 0, end: number | undefined;
    try {
      const stat = await handle.stat(), query = request.query as { expected?: string; offset?: string; length?: string };
      checkVersion(stat, query.expected);
      if (query.offset !== undefined || query.length !== undefined) {
        start = Number(query.offset ?? 0);
        const length = Number(query.length ?? (stat.size - start));
        requireValue(Number.isSafeInteger(start) && start >= 0 && start < stat.size &&
          Number.isSafeInteger(length) && length > 0, '文件下载范围无效', 416);
        end = Math.min(start + length, stat.size) - 1;
        reply.code(206).header('Content-Range', `bytes ${start}-${end}/${stat.size}`).header('Content-Length', end - start + 1);
      }
    }
    catch (error) { await handle.close(); throw error; }
    const name = String((request.query as any).path).split('/').pop()!;
    reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name));
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "sandbox; default-src 'none'");
    reply.type('application/octet-stream');
    return reply.send(handle.createReadStream({ start, end, autoClose: true }));
  });
  let archiveJobs = 0;
  app.get('/files/folder-download', async (request, reply) => {
    requireValue(archiveJobs < 2, '目录打包任务较多，请稍后重试', 429);
    archiveJobs++;
    try {
      const result = await folderArchive(files.upload, (request.query as any).path);
      if (!result) return reply.redirect('/desktop-download', 303);
      return reply.type('application/zip').header('Cache-Control', 'private, no-store')
        .header('X-Codex-Zip-Price', result.price)
        .header('X-Codex-Zip-Inventory', [result.total, result.files, result.directories].join(','))
        .header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(result.name)).send(result.data);
    } finally { archiveJobs--; }
  });
  app.get('/files/reference', async request => {
    const query = request.query as { path?: string; source?: string; line?: string };
    requireValue(['upload', 'workspace', 'home'].includes(query.source ?? ''), '文件来源无效');
    const names = parts(query.path);
    requireValue(names.every(name => !name.startsWith('.')), '隐藏文件不可预览', 403);
    const line = Number(query.line ?? 1);
    requireValue(Number.isSafeInteger(line) && line > 0, '行号无效');
    const handle = query.source === 'upload' ? await files.upload.read(names.join('/'))
      : await homeFiles.read((query.source === 'workspace' ? 'mydir/codex/workspace/' : '') + names.join('/'));
    try {
      const size = (await handle.stat()).size;
      const name = names.at(-1)!;
      if (query.source === 'upload' && size > 0 && size < previewLimit) {
        const header = Buffer.alloc(Math.min(size, 4100));
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        const format = await fileTypeFromBuffer(header.subarray(0, bytesRead)).catch(() => undefined);
        const media = /^(image|video|audio)\//.exec(format?.mime ?? '')?.[1];
        if (media && (media !== 'image' || /^(?:jpg|png|gif|webp|avif|bmp)$/.test(format!.ext))) return { name, media };
        if (format) return { name, unsupported: true };
      }
      if (size > 2 * 1024 ** 2) return { name, unsupported: true };
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buffer, 0, size, 0);
      let text: string;
      try { text = textContent(buffer.subarray(0, bytesRead)); }
      catch (error) {
        if (error instanceof AppError && error.message === '仅支持 UTF-8 文本') return { name, unsupported: true };
        throw error;
      }
      const lines = text.split(/\r?\n/);
      requireValue(line <= lines.length, '文件已变化，行号超出范围', 416);
      const first = Math.max(1, line - 35), last = Math.min(lines.length, line + 220);
      return { name: names.at(-1), line, first, lines: lines.slice(first - 1, last).map(value => value.slice(0, 2000)), total: lines.length };
    } finally { await handle.close(); }
  });
  app.get('/files/preview', async (request, reply) => {
    const query = request.query as { path?: string; source?: string; download?: string; thumbnail?: string; imageHistory?: string };
    requireValue(query.source === 'upload' || query.source === 'generated' || query.source === 'workspace', '无效的图片来源');
    const names = parts(query.path);
    if (query.source === 'workspace') requireValue(names.every(name => !name.startsWith('.')), '隐藏文件不可预览', 403);
    const guard = query.source === 'upload' ? files.upload : homeFiles;
    const relative = (query.source === 'upload' ? '' : query.source === 'workspace' ? 'mydir/codex/workspace/' : previewRoot + '/') + names.join('/');
    const handle = await guard.read(relative).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' && typeof query.imageHistory === 'string' && query.thumbnail !== '1') {
        const image = await rollouts.generatedImage(query.imageHistory, path.join(guard.root, relative));
        const type = image && await fileTypeFromBuffer(image.subarray(0, 4100)).catch(() => undefined);
        if (image && type && ['png', 'jpg', 'webp', 'gif', 'avif', 'bmp'].includes(type.ext)) {
          reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').header('X-Codex-Preview-Source', 'history')
            .header('Content-Security-Policy', "sandbox; default-src 'none'")
            .header('Content-Disposition', (query.download === '1' ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(names.at(-1)!))
            .type(type.mime).send(image);
          return;
        }
      }
      throw error;
    });
    if (!handle) return reply;
    try {
      const size = (await handle.stat()).size;
      requireValue(size > 0 && size <= 100 * 1024 ** 2, '图片大小超出预览范围', 415);
      const buffer = Buffer.alloc(Math.min(size, 4100));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const type = await fileTypeFromBuffer(buffer.subarray(0, bytesRead));
      requireValue(type && ['png', 'jpg', 'webp', 'gif', 'avif', 'bmp'].includes(type.ext), '仅支持常用位图格式', 415);
      reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
      reply.header('Content-Security-Policy', "sandbox; default-src 'none'");
      if (query.thumbnail === '1') {
        requireValue(query.source === 'upload' && size <= 16 * 1024 ** 2, '图片超出缩略图范围', 415);
        const input = Buffer.alloc(size);
        requireValue((await handle.read(input, 0, size, 0)).bytesRead === size, '图片已变化，请刷新', 409);
        const thumbnail = await sharp(input, { limitInputPixels: 40_000_000 })
          .rotate().resize({ width: 192, height: 192, fit: 'inside', withoutEnlargement: true }).webp({ quality: 76 }).toBuffer();
        await handle.close();
        return reply.type('image/webp').send(thumbnail);
      }
      reply.header('Content-Disposition', (query.download === '1' ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(names.at(-1)!));
      return reply.type(type.mime).send(handle.createReadStream({ start: 0, autoClose: true }));
    } catch (error) { await handle.close(); throw error; }
  });
  app.get('/sessions', async request => ({ sessions: await conversations.list((request.query as any)?.names === '1', owner(request)), adapter: 'G0_NOT_VERIFIED' }));
  app.get('/sessions/workspace-tree', async request => listSessionWorkspaces(config.homeDir, (request.query as { path?: string }).path ?? ''));
  app.post('/sessions/workspace-tree', async request => createSessionWorkspace(config.homeDir, (request.body as { path?: unknown })?.path));
  app.get<{ Params: { id: string } }>('/sessions/:id/workspace', async request => conversations.getWorkspace(request.params.id));
  app.get<{ Params: { id: string }; Querystring: { path?: string; after?: string } }>('/sessions/:id/workspace-files',
    async (request, reply) => {
      const { path = '', after } = request.query;
      if (after === undefined) return conversations.workspaceFiles(request.params.id, path);
      requireValue(typeof after === 'string', '目录变更游标无效');
      const controller = new AbortController();
      const cancel = () => controller.abort();
      reply.raw.once('close', cancel);
      try {
        return await conversations.workspaceFiles(request.params.id, path, { changes: workspaceChanges, after, signal: controller.signal });
      } finally { reply.raw.off('close', cancel); }
    });
  app.put<{ Params: { id: string }; Body: { path?: unknown; confirmation?: unknown } }>('/sessions/:id/workspace', async request =>
    conversations.setWorkspace(request.params.id, request.body?.path, request.body?.confirmation));
  app.get('/sessions/:id/subagents', async request => {
    const { child, before, generation } = request.query as { child?: string; before?: string; generation?: string };
    requireValue(child === undefined || typeof child === 'string' && /^[a-f0-9]{64}$/.test(child), '子代理标识无效');
    requireValue(before === undefined || !!child && /^\d+$/.test(before) && /^\d+:\d+$/.test(generation ?? ''), '子代理历史游标无效');
    return conversations.subagents((request.params as any).id, child, before === undefined ? undefined : Number(before), generation);
  });
  app.get('/sessions/:id/subagent-marker', async request => {
    const { child } = request.query as { child?: string };
    requireValue(typeof child === 'string' && /^[a-f0-9]{64}$/.test(child), '子代理标识无效');
    return conversations.subagentReadMarker((request.params as any).id, child);
  });
  app.post('/sessions', async request => {
    const { preferences, requestId, baseOutputDir } = (request.body ?? {}) as Record<string, unknown>;
    requireValue(requestId === undefined || isPaidOperation(requestId), '会话创建标识无效');
    return conversations.create(preferences, owner(request), requestId as string | undefined, baseOutputDir);
  });
  app.delete('/sessions/:id', async request => conversations.remove((request.params as any).id, owner(request)));
  app.post('/sessions/:id/hide', async request => conversations.hide((request.params as any).id));
  app.put('/sessions/:id/pin', async request => { requireValue(typeof (request.body as any)?.pinned === 'boolean', '置顶状态无效'); return conversations.pin((request.params as any).id, (request.body as any).pinned); });
  app.put('/sessions/:id/title', async request => conversations.rename((request.params as any).id, (request.body as any)?.title));
  app.get('/sessions/:id/events', async request => {
    const { cursor, generation, timeline, newest, before } = request.query as { cursor?: string; generation?: string; timeline?: string; newest?: string; before?: string };
    requireValue(generation === undefined || /^\d+:\d+$/.test(generation), '历史版本无效');
    return conversations.events((request.params as any).id, Number(cursor || 0), generation, timeline === '1', owner(request), newest === undefined ? undefined : Number(newest), before === undefined ? undefined : Number(before));
  });
  app.get('/sessions/:id/log', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return conversations.log((request.params as any).id);
  });
  app.get('/sessions/:id/live', async (request, reply) => {
    const revision = Number((request.query as any).since ?? -1);
    requireValue(Number.isSafeInteger(revision) && revision >= -1, '实时更新位置无效');
    const abort = new AbortController();
    const cancel = () => abort.abort();
    reply.raw.once('close', cancel);
    try { return await conversations.waitLive((request.params as any).id, owner(request), revision, abort.signal); }
    finally { reply.raw.off('close', cancel); }
  });
  app.get<{ Params: { id: string; operation: string } }>('/sessions/:id/operations/:operation', async request => {
    const { id, operation } = request.params;
    requireValue(isPaidOperation(operation), '消息标识无效');
    return meter.receipt(owner(request), id, operation);
  });
  app.get('/sessions/:id/preferences', async request => conversations.getPreferences((request.params as any).id, owner(request)));
  app.put<{ Params: { id: string }; Body: { path?: unknown; expected?: unknown } }>('/sessions/:id/output-directory', async request =>
    conversations.setOutput(request.params.id, owner(request), request.body?.path, request.body?.expected));
  app.post('/sessions/:id/compact', async request => {
    conversations.setSlotLimit(Number(request.headers['x-codex-task-slots'] ?? 2));
    return conversations.compact((request.params as any).id, owner(request));
  });
  app.put('/sessions/:id/preferences', async request => conversations.savePreferences((request.params as any).id, request.body));
  app.post('/sessions/:id/approvals', async request => conversations.answerApproval((request.params as any).id, request.body, owner(request)));
  app.post('/sessions/:id/questions', async request => conversations.answerQuestion((request.params as any).id, request.body, owner(request)));
  app.post('/sessions/:id/stop', async request => conversations.stop((request.params as any).id, owner(request)));
  app.post('/sessions/:id/queue', async request => {
    const body = request.body as any;
    return conversations.controlQueue((request.params as any).id, body?.operation, owner(request), body?.entryId, body?.expectedTurnId, request.headers['x-codex-quota-permit']);
  });
  async function sendMessage(id: string, b: any, environment: string, paid: boolean | 'rented' = false) {
    requireValue(b && (b.images === undefined || Array.isArray(b.images) && b.images.length <= 8 && b.images.every((i: unknown) => typeof i === 'string')), '图片附件无效');
    const images = [];
    for (const image of b.images || []) {
      const handle = await files.upload.read(image);
      try { requireValue(/\.(png|jpe?g|webp|gif|bmp)$/i.test(image), '只允许已上传的图片'); images.push(path.join(config.uploadDir, image)); } finally { await handle.close(); }
    }
    const references = [];
    requireValue(b.files === undefined || Array.isArray(b.files) && b.files.length <= 20 && b.files.every((i: unknown) => typeof i === 'string'), '文件附件无效');
    for (const reference of b.files || []) {
      const handle = await files.upload.read(reference);
      await handle.close();
      references.push(path.join(config.uploadDir, reference));
    }
    const text = references.length && typeof b.text === 'string' ? b.text + '\n\n引用文件（按选择顺序）：\n' + references.map(item => JSON.stringify(item)).join('\n') : b.text;
    return conversations.send(id, { ...b, text, messageText: b.text, references }, images, environment, undefined, paid);
  }
  app.post('/sessions/:id/messages', async request => {
    const operation = request.headers['x-codex-billing-operation'];
    const { authGeneration } = (request.body ?? {}) as Record<string, unknown>;
    if (authGeneration !== undefined) validateActiveGeneration(authGeneration);
    requireValue(operation === undefined || isPaidOperation(operation), '消息计费标识无效');
    return sendMessage((request.params as any).id, { ...(request.body as any), operation, quotaPermit: request.headers['x-codex-quota-permit'] }, owner(request),
      request.headers['x-codex-rented-task-slot'] === '1' ? 'rented' : false);
  });
  app.get('/internal/work-events', async request => {
    const after = Number((request.query as any)?.after ?? 0);
    requireValue(Number.isSafeInteger(after) && after >= 0, '事件位置无效');
    return { records: meter.list(owner(request), after) };
  });
  app.get('/internal/codex-usage', async request => {
    owner(request);
    return { records: await codexUsage.pull(Number((request.query as { after?: string }).after ?? 0)) };
  });
  app.put('/internal/paid-turns/:id', async request => {
    const id = (request.params as any).id, body = request.body as any;
    requireValue(isPaidOperation(id) && typeof body?.session === 'string' && /^[a-f0-9]{64}$/.test(body.session) &&
      body.message && typeof body.message.text === 'string' && body.message.text.length <= 32_000, '预约消息无效');
    if (body.message.authGeneration !== undefined) validateActiveGeneration(body.message.authGeneration);
    return paidTurns.prepare(owner(request), id, body.session, body.message);
  });
  app.get('/internal/paid-turns/:id', async request => {
    const id = (request.params as any).id, environment = owner(request);
    requireValue(isPaidOperation(id), '预约标识无效');
    return paidTurns.status(environment, id, (session, turn) => conversations.paidTurnRunning(session, environment, turn));
  });
  app.post('/internal/paid-turns/:id', async request => {
    const id = (request.params as any).id, environment = owner(request);
    requireValue(isPaidOperation(id), '预约标识无效');
    return paidTurns.start(environment, id, (session, body) => sendMessage(session, { ...body, mode: undefined, operation: paidMessageOperation(id),
      quotaPermit: request.headers['x-codex-quota-permit'] }, environment, true),
      (session, turn) => conversations.paidTurnRunning(session, environment, turn));
  });
  app.get('/models', async request => conversations.models(owner(request)));
  app.get('/quota', async (request, reply) => {
    const credentialGeneration = credentials.activeGeneration();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once('close', cancel);
    try {
      const result = await conversations.quota(owner(request), credentialGeneration, controller.signal);
      validateActiveGeneration(credentialGeneration);
      requireValue(!conversations.changingAccount, '正在切换 Codex 账号，请稍后重试', 409, 'CODEX_ACCOUNT_SWITCHING');
      if (result.signedIn) rememberQuotaPlan(result.officialPlan);
      const { account: quotaAccount } = quotaIdentity();
      if (quotaAccount) reply.header('x-codex-quota-account', quotaAccount);
      reply.header('Cache-Control', 'private, no-store');
      return { ...result, credentialGeneration, bindingGeneration: codexAccount.observeBinding(result.signedIn) };
    } finally { reply.raw.off('close', cancel); }
  });
  app.post('/quota/reset-card', async (request, reply) => {
    const before = quotaIdentity();
    const result = await conversations.consumeResetCard(request.body);
    if (result.outcome === 'reset') reply.header('X-Codex-Reset-Applied', '1');
    if (result.outcome === 'reset' && before.account && before.generation === quotaIdentity().generation)
      reply.header('x-codex-quota-account', before.account);
    return result;
  });
  app.addHook('onClose', async () => { terminal.close(); codexAccount.close(); await clearStaged(); await codexUsage.close(); conversations.close(); await compression.close(); loginDb.close(); await backupSources.close(); await rules.close(); await chunks.close(); await files.close(); await rollouts.close(); await desktop.close(); await homeFiles.close(); });
  return app;
}
