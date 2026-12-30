import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { ClientRequest } from 'node:http';
import { AppError } from './common.js';

export function endJson(request: ClientRequest, body: unknown) {
  const bytes = Buffer.from(JSON.stringify(body));
  request.setHeader('content-type', 'application/json');
  request.setHeader('content-length', bytes.length);
  request.end(bytes);
}
export function server(trustProxy = false): FastifyInstance {
  const app = Fastify({ logger: false, trustProxy: trustProxy ? '127.0.0.1' : false, bodyLimit: 1024 * 1024, requestTimeout: 120_000 });
  app.setErrorHandler((error: any, _request, reply) => {
    const known = error instanceof AppError;
    const filesystem: Record<string, [number, string]> = {
      ENOENT: [404, '文件或目录不存在，请刷新列表'], EEXIST: [409, '目标已存在，未覆盖'], EACCES: [403, '当前Linux用户没有该文件或目录的操作权限'],
      EPERM: [403, '系统权限禁止本次文件操作'], EROFS: [403, '目标目录为只读挂载，无法写入'], EXDEV: [409, '源目录与回收站处于不同挂载，无法安全移动；请更新Worker挂载配置'],
      ENOTEMPTY: [409, '目标目录非空，未覆盖'], ENOSPC: [507, '磁盘空间不足'], EDQUOT: [507, '该Linux用户的磁盘配额已用尽'], ELOOP: [400, '拒绝符号链接路径'], ENOTDIR: [400, '路径中的一项不是目录'],
    };
    const mapped = filesystem[error.code], status = known ? error.statusCode : mapped?.[0] ?? (error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500);
    reply.code(status).send({ error: known ? error.message : mapped?.[1] ?? (status < 500 ? '请求无效' : '服务未能完成本次操作，请重试或查看服务状态'), code: known || mapped ? error.code : undefined });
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
