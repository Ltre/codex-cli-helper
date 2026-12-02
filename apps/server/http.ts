import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { AppError } from './common.js';
export function server(trustProxy = false): FastifyInstance {
  const app = Fastify({ logger: false, trustProxy: trustProxy ? '127.0.0.1' : false, bodyLimit: 1024 * 1024, requestTimeout: 120_000 });
  app.setErrorHandler((error: any, _request, reply) => {
    const known = error instanceof AppError;
    const status = known ? error.statusCode : error.code === 'ENOENT' ? 404 : error.code === 'EEXIST' ? 409 : error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    reply.code(status).send({ error: known ? error.message : status === 404 ? '项目不存在' : status === 409 ? '目标已存在，未覆盖' : status < 500 ? '请求无效' : '操作失败，请检查服务状态' });
  });
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer');
    return payload;
  });
  return app;
}
export async function activated(app: FastifyInstance) {
  if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '1') throw new Error('必须由唯一systemd Socket激活');
  await app.ready();
  await new Promise<void>((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen({ fd: 3 }, () => { app.server.off('error', reject); resolve(); });
  });
}
