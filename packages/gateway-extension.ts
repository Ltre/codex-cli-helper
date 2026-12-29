import type { FastifyInstance, FastifyRequest } from 'fastify';

export const extensionViewer: unique symbol = Symbol.for('codexch.gateway-extension.viewer') as any;
export type ExtensionViewer = { id: number; admin: boolean };
declare module 'fastify' {
  interface FastifyRequest {
    [extensionViewer]?: ExtensionViewer;
  }
}
export type GatewayExtension = {
  prefix: string;
  open(options: { storage: string; api: string; credential: string; audience: 'client' | 'admin' }): Promise<{
    routes(app: FastifyInstance): void;
    close(): Promise<void>;
  }>;
};

export function viewer(request: FastifyRequest) {
  const value = request[extensionViewer];
  if (!value) throw Object.assign(new Error('请先登录'), { statusCode: 401 });
  return value;
}
