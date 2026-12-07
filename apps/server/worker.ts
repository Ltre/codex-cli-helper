import multipart from '@fastify/multipart';
import path from 'node:path';
import { readlink, readdir, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { server } from './http.js';
import { Files } from './files.js';
import { Rollouts } from './rollouts.js';
import { requireValue, type WorkerConfig } from './common.js';
import { Conversations } from './conversations.js';
import { Codex } from './codex.js';
import { CodexAccount } from './codex-account.js';
import { CustomerTerminal } from './customer-terminal.js';
import { ClientActivity } from './client-activity.js';
import { DesktopFiles } from './desktop-files.js';
import { FileGuard, parts } from './guard.js';
import { fileTypeFromBuffer } from 'file-type';
import type { Readable } from 'node:stream';
async function hasUidCodex(uid: number) {
  if (process.platform !== 'linux') return false;
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    const base = '/proc/' + pid;
    try { if ((await stat(base)).uid === uid && path.basename(await readlink(base + '/exe')) === 'codex') return true; }
    catch (error) {
      if (!['ENOENT', 'EACCES', 'EPERM', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return false;
}
export async function worker(config: WorkerConfig) {
  if (process.getuid) requireValue(process.getuid() === config.uid && config.uid >= 1000, 'Worker身份不匹配', 500);
  const app = server(), files = await Files.create(config), rollouts = new Rollouts(config.sessionsDir);
  const conversations = new Conversations(config, rollouts);
  const loginDb = new DatabaseSync(path.join(config.stateDir, 'client-activity.sqlite'));
  const activity = new ClientActivity(loginDb);
  const codexAccount = new CodexAccount(() => new Codex(config.homeDir, config.homeDir), owner => {
    if (/^[a-f0-9]{32}$/.test(owner)) activity.record(owner, 'codex_login', owner);
  });
  const terminal = new CustomerTerminal(config);
  const desktop = new DesktopFiles(config);
  const homeFiles = await new FileGuard(config.homeDir).init();
  await app.register(multipart, { limits: { fileSize: 100 * 1024 ** 2, files: 1, fields: 0, parts: 1 }, throwFileSizeLimit: true });
  app.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));
  app.get('/health', async () => ({ ok: true, uid: config.uid }));
  const owner = (request: { headers: Record<string, string | string[] | undefined> }) => String(request.headers['x-codex-environment'] ?? '');
  app.get('/codex/account', async request => codexAccount.status(owner(request)));
  app.get('/codex/inspect', async () => ({ status: await codexAccount.inspect(() => hasUidCodex(config.uid)) }));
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
    try { return await codexAccount.start(body?.mode, body?.apiKey, owner(request)); }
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
  app.put('/desktop/file', async request => {
    const { path, expected, sha256 } = request.query as any;
    requireValue(request.headers['content-type'] === 'application/octet-stream' && request.body, '缺少文件数据');
    return desktop.upload(path, expected, sha256, request.body as Readable);
  });
  app.get('/files', async request => {
    const query = request.query as { path?: string; offset?: string };
    const offset = Number(query.offset ?? 0);
    requireValue(Number.isSafeInteger(offset) && offset >= 0, '无效的目录分页位置');
    return { files: await files.list(query.path || '', offset), limit: 2000, uploadRoot: config.uploadDir };
  });
  app.post('/files/folder', async request => files.mkdir((request.body as any)?.path));
  app.post('/files/rename', async request => files.rename((request.body as any)?.source, (request.body as any)?.destination));
  app.post('/files/trash', async request => files.remove((request.body as any)?.path));
  app.get('/trash', async () => ({ entries: files.deleted() }));
  app.post('/trash/restore', async request => files.restore((request.body as any)?.id));
  app.post('/uploads', async request => {
    const item = await request.file(); requireValue(item, '请选择文件');
    return files.save(item.file, item.filename, item.mimetype);
  });
  app.put('/files/content', async request => {
    requireValue(request.headers['content-type'] === 'application/octet-stream' && request.body, '缺少文件数据');
    return files.saveAt(request.body as Readable, (request.query as any).path);
  });
  app.get('/files/download', async (request, reply) => {
    const handle = await files.upload.read((request.query as any).path);
    const name = String((request.query as any).path).split('/').pop()!;
    reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name));
    reply.header('Content-Security-Policy', "sandbox; default-src 'none'");
    reply.type('application/octet-stream');
    return reply.send(handle.createReadStream({ autoClose: true }));
  });
  app.get('/files/preview', async (request, reply) => {
    const query = request.query as { path?: string; source?: string; download?: string };
    requireValue(query.source === 'upload' || query.source === 'generated', '无效的图片来源');
    const names = parts(query.path);
    const guard = query.source === 'upload' ? files.upload : homeFiles;
    const handle = await guard.read(query.source === 'upload' ? names.join('/') : '.codex/generated_images/' + names.join('/'));
    try {
      const size = (await handle.stat()).size;
      requireValue(size > 0 && size <= 100 * 1024 ** 2, '图片大小超出预览范围', 415);
      const buffer = Buffer.alloc(Math.min(size, 4100));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const type = await fileTypeFromBuffer(buffer.subarray(0, bytesRead));
      requireValue(type && ['png', 'jpg', 'webp', 'gif', 'avif', 'bmp'].includes(type.ext), '仅支持常用位图格式', 415);
      reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
      reply.header('Content-Security-Policy', "sandbox; default-src 'none'");
      reply.header('Content-Disposition', (query.download === '1' ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(names.at(-1)!));
      return reply.type(type.mime).send(handle.createReadStream({ start: 0, autoClose: true }));
    } catch (error) { await handle.close(); throw error; }
  });
  app.get('/sessions', async () => ({ sessions: await conversations.list(), adapter: 'G0_NOT_VERIFIED' }));
  app.post('/sessions', async () => conversations.create());
  app.delete('/sessions/:id', async request => conversations.remove((request.params as any).id));
  app.post('/sessions/:id/hide', async request => conversations.hide((request.params as any).id));
  app.put('/sessions/:id/pin', async request => { requireValue(typeof (request.body as any)?.pinned === 'boolean', '置顶状态无效'); return conversations.pin((request.params as any).id, (request.body as any).pinned); });
  app.get('/sessions/:id/events', async request => {
    const { cursor, generation, timeline } = request.query as { cursor?: string; generation?: string; timeline?: string };
    requireValue(generation === undefined || /^\d+:\d+$/.test(generation), '历史版本无效');
    return conversations.events((request.params as any).id, Number(cursor || 0), generation, timeline === '1', owner(request));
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
  app.get('/sessions/:id/preferences', async request => conversations.getPreferences((request.params as any).id));
  app.put('/sessions/:id/preferences', async request => conversations.savePreferences((request.params as any).id, request.body));
  app.post('/sessions/:id/approvals', async request => conversations.answerApproval((request.params as any).id, request.body, owner(request)));
  app.post('/sessions/:id/stop', async request => conversations.stop((request.params as any).id, owner(request)));
  app.post('/sessions/:id/messages', async request => {
    const b = request.body as any; requireValue(b && (b.images === undefined || Array.isArray(b.images) && b.images.length <= 8 && b.images.every((i: unknown) => typeof i === 'string')), '图片附件无效');
    const images = [];
    for (const image of b.images || []) {
      const handle = await files.upload.read(image);
      try { requireValue(/\.(png|jpe?g|webp|gif|bmp)$/i.test(image), '只允许已上传的图片'); images.push(path.join(config.uploadDir, image)); } finally { await handle.close(); }
    }
    return conversations.send((request.params as any).id, b, images, owner(request));
  });
  app.get('/models', async () => conversations.models());
  app.get('/quota', async () => conversations.quota());
  app.addHook('onClose', async () => { terminal.close(); codexAccount.close(); loginDb.close(); conversations.close(); await files.close(); await rollouts.close(); await desktop.close(); await homeFiles.close(); });
  return app;
}
