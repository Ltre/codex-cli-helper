import multipart from '@fastify/multipart';
import path from 'node:path';
import { server } from './http.js';
import { Files } from './files.js';
import { Rollouts } from './rollouts.js';
import { requireValue, type WorkerConfig } from './common.js';
import { Conversations } from './conversations.js';
import { Codex } from './codex.js';
import { CodexAccount } from './codex-account.js';
import { CustomerTerminal } from './customer-terminal.js';
export async function worker(config: WorkerConfig) {
  if (process.getuid) requireValue(process.getuid() === config.uid && config.uid >= 1000, 'Worker身份不匹配', 500);
  const app = server(), files = await Files.create(config), rollouts = new Rollouts(config.sessionsDir);
  const conversations = new Conversations(config, rollouts);
  const codexAccount = new CodexAccount(() => new Codex(config.homeDir, config.homeDir));
  const terminal = new CustomerTerminal(config);
  await app.register(multipart, { limits: { fileSize: 100 * 1024 ** 2, files: 1, fields: 0, parts: 1 }, throwFileSizeLimit: true });
  app.get('/health', async () => ({ ok: true, uid: config.uid }));
  const owner = (request: { headers: Record<string, string | string[] | undefined> }) => String(request.headers['x-codex-environment'] ?? '');
  app.get('/codex/account', async request => codexAccount.status(owner(request)));
  app.post('/codex/login', async request => {
    const body = request.body as any;
    try { return await codexAccount.start(body?.mode, body?.apiKey, owner(request)); }
    finally { if (body && typeof body === 'object') delete body.apiKey; }
  });
  app.post('/codex/callback', async request => codexAccount.submitCallback((request.body as any)?.url, owner(request)));
  app.delete('/codex/login', async request => codexAccount.cancel(owner(request)));
  app.post('/terminal', async () => terminal.open());
  app.get('/terminal/:id', async request => terminal.read((request.params as any).id, (request.query as any).cursor));
  app.post('/terminal/:id', async request => terminal.write((request.params as any).id, request.body));
  app.delete('/terminal/:id', async request => terminal.end((request.params as any).id));
  app.get('/files', async request => ({ files: await files.list((request.query as any).path || ''), limit: 2000 }));
  app.post('/files/folder', async request => files.mkdir((request.body as any)?.path));
  app.post('/files/rename', async request => files.rename((request.body as any)?.source, (request.body as any)?.destination));
  app.post('/files/trash', async request => files.remove((request.body as any)?.path));
  app.get('/trash', async () => ({ entries: files.deleted() }));
  app.post('/trash/restore', async request => files.restore((request.body as any)?.id));
  app.post('/uploads', async request => {
    const item = await request.file(); requireValue(item, '请选择文件');
    return files.save(item.file, item.filename, item.mimetype);
  });
  app.get('/files/download', async (request, reply) => {
    const handle = await files.upload.read((request.query as any).path);
    const name = String((request.query as any).path).split('/').pop()!;
    reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name));
    reply.header('Content-Security-Policy', "sandbox; default-src 'none'");
    reply.type('application/octet-stream');
    return reply.send(handle.createReadStream({ autoClose: true }));
  });
  app.get('/sessions', async () => ({ sessions: await conversations.list(), adapter: 'G0_NOT_VERIFIED' }));
  app.post('/sessions', async () => conversations.create());
  app.delete('/sessions/:id', async request => conversations.remove((request.params as any).id));
  app.put('/sessions/:id/pin', async request => { requireValue(typeof (request.body as any)?.pinned === 'boolean', '置顶状态无效'); return conversations.pin((request.params as any).id, (request.body as any).pinned); });
  app.get('/sessions/:id/events', async request => conversations.events((request.params as any).id, Number((request.query as any).cursor || 0)));
  app.get('/sessions/:id/live', async request => conversations.live((request.params as any).id, owner(request)));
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
  app.addHook('onClose', async () => { terminal.close(); codexAccount.close(); conversations.close(); await files.close(); await rollouts.close(); });
  return app;
}
