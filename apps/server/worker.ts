import multipart from '@fastify/multipart';
import { server } from './http.js';
import { Files } from './files.js';
import { Rollouts } from './rollouts.js';
import { requireValue, type WorkerConfig } from './common.js';
export async function worker(config: WorkerConfig) {
  if (process.getuid) requireValue(process.getuid() === config.uid && config.uid >= 1000, 'Worker身份不匹配', 500);
  const app = server(), files = await Files.create(config), rollouts = new Rollouts(config.sessionsDir);
  await app.register(multipart, { limits: { fileSize: 100 * 1024 ** 2, files: 1, fields: 0, parts: 1 }, throwFileSizeLimit: true });
  app.get('/health', async () => ({ ok: true, uid: config.uid }));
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
  app.get('/sessions', async () => ({ sessions: await rollouts.list(), adapter: 'G0_NOT_VERIFIED' }));
  app.get('/sessions/:id/events', async request => rollouts.events((request.params as any).id, Number((request.query as any).cursor || 0)));
  app.addHook('onClose', async () => { await files.close(); await rollouts.close(); });
  return app;
}
