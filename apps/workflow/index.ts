import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { join } from 'node:path';
import { posix } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { type GatewayExtension, viewer } from '../../packages/gateway-extension.js';
import { CoreHttp, CoreResponseError } from './core-http.js';
import { enabledFor, need, overrideKeys, settings, WorkflowError, type Settings, type Template } from './config.js';
import { WorkflowEngine } from './engine.js';
import { WorkflowStore } from './store.js';

const environmentPattern = /^[0-9a-f]{32}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function templateName(value: unknown) {
  need(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 80 && !/[\u0000-\u001f\u007f]/.test(value),
    '模板名称需为 1～80 个字符');
  return value.trim();
}
function clientRoutes(app: FastifyInstance, engine: WorkflowEngine) {
  const { store } = engine;
  app.get('/configuration', async request => {
    const account = viewer(request).id, config = store.settings();
    return {
      module: engine.images.definition, enabled: enabledFor(config, account), defaults: config.defaults,
      overrides: config.overrides, environments: await engine.environments(account),
    };
  });
  app.get<{ Querystring: { environment?: string } }>('/models', request => {
    const { environment } = request.query;
    need(typeof environment === 'string' && environmentPattern.test(environment), '请选择运行环境');
    return engine.models(viewer(request).id, environment);
  });
  app.get('/templates', request => {
    const account = viewer(request).id;
    engine.configuration(account);
    return { templates: store.templates(account) };
  });
  app.get<{ Querystring: { name?: string } }>('/templates/item', request => {
    const account = viewer(request).id;
    const policy = engine.configuration(account);
    const saved = store.template(account, templateName(request.query.name));
    need(saved, '工作流模板不存在', 404);
    return { config: engine.options(policy, saved, true) };
  });
  app.post<{ Body: { name: string; config: Partial<Template> } }>('/templates', request => {
    const account = viewer(request).id;
    const policy = engine.configuration(account);
    const name = templateName(request.body?.name);
    const proposed = request.body?.config;
    need(proposed && typeof proposed === 'object' && !Array.isArray(proposed), '工作流模板参数无效');
    need(store.saveTemplate(account, name, engine.options(policy, proposed, true)), '已存在同名模板，请使用其他名称', 409);
    return { name };
  });
  app.put<{ Body: { previous: string; name: string; config: Partial<Template> } }>('/templates/item', request => {
    const account = viewer(request).id;
    const policy = engine.configuration(account);
    const previous = templateName(request.body?.previous), name = templateName(request.body?.name);
    const saved = store.template(account, previous), proposed = request.body?.config;
    need(saved, '工作流模板不存在或已重命名，请刷新列表', 404);
    need(proposed && typeof proposed === 'object' && !Array.isArray(proposed), '工作流模板参数无效');
    const updated = engine.options(policy, { ...saved, ...proposed }, true);
    for (const key of overrideKeys) if (!policy.overrides.includes(key)) Object.assign(updated, { [key]: saved[key] });
    need(store.updateTemplate(account, previous, name, updated), '已存在同名模板，请使用其他名称', 409);
    return { name };
  });
  app.get('/instances', request => {
    const account = viewer(request).id;
    return { instances: store.batches(account), approvals: store.approvals(account), questions: store.questions(account) };
  });
  app.post<{ Body: { environment: string; config: Partial<Template> } }>('/quote', request => {
    const { environment, config } = request.body ?? {};
    need(typeof environment === 'string' && environmentPattern.test(environment) && config && typeof config === 'object', '请指定运行环境和工作流参数');
    return engine.quote(viewer(request).id, environment, config);
  });
  app.post<{ Body: { id: string; environment: string; config: Partial<Template> } }>('/instances', request => {
    const { id, environment, config } = request.body ?? {};
    need(typeof id === 'string' && uuidPattern.test(id) && typeof environment === 'string' && environmentPattern.test(environment) &&
      config && typeof config === 'object', '工作流实例参数无效');
    return engine.create(viewer(request).id, id, environment, config);
  });
  app.get<{ Params: { id: string } }>('/instances/:id', request => {
    const instance = store.batch(viewer(request).id, request.params.id);
    need(instance, '工作流不存在', 404);
    return { instance, tasks: store.tasks(instance.id), artifacts: store.artifactReports(instance) };
  });
  app.post<{ Params: { id: string }; Body: { action: string; task?: string; value?: string } }>('/instances/:id/actions', request => {
    const { action, task, value } = request.body ?? {};
    const account = viewer(request).id;
    if (action === 'resume') return engine.resume(account, request.params.id);
    if (action === 'reprocess-all') {
      need(typeof value === 'string' && uuidPattern.test(value), '图片处理请求标识无效');
      return engine.reprocessAll(account, request.params.id, value);
    }
    need(task && action, '请选择会话和操作');
    return engine.taskAction(account, request.params.id, task, action, value);
  });
  app.get<{ Querystring: { after?: string; wait?: string } }>('/deliveries', async (request, reply) => {
    const account = viewer(request).id;
    const after = Number(request.query.after ?? 0);
    need(Number.isSafeInteger(after) && after >= 0, '交付游标无效');
    if (request.query.wait === '1' && !store.deliveries(account, after).length) {
      await new Promise<void>(resolve => {
        const deadline = Date.now() + 10_000;
        const timer = setInterval(() => {
          if (Date.now() >= deadline || store.deliveries(account, after).length) done();
        }, 500).unref();
        const done = () => { clearInterval(timer); reply.raw.off('close', done); resolve(); };
        reply.raw.once('close', done);
      });
    }
    const items = store.deliveries(account, after);
    return { items, cursor: items.at(-1)?.cursor ?? after };
  });
  app.get<{ Params: { id: string }; Querystring: { offset?: string; digest?: string } }>('/deliveries/:id/file', async (request, reply) => {
    const account = viewer(request).id, item = store.delivery(account, request.params.id);
    need(item?.state === 'available', '服务器成品已不存在', 404);
    const offset = Number(request.query.offset ?? 0);
    need(Number.isSafeInteger(offset) && offset >= 0 && offset < item.bytes && item.digest === request.query.digest, '成品版本或断点已经变化', 409);
    const response = await engine.core.call(account, item.environment, '/files/download', 'GET', undefined, {
      path: item.path, expected: item.version, offset: String(offset),
    });
    const range = response.headers.get('content-range');
    need(response.status === 206 && response.body && range === `bytes ${offset}-${item.bytes - 1}/${item.bytes}`, '文件传输范围与交付记录不一致', 409);
    const stream = Readable.fromWeb(response.body as unknown as NodeReadableStream);
    reply.raw.once('close', () => stream.destroy());
    return reply.code(206).header('Content-Range', range).header('Content-Length', item.bytes - offset)
      .header('Content-Disposition', 'attachment').type('application/octet-stream').send(stream);
  });
  app.put<{ Params: { id: string }; Body: { receiver: string; digest: string; version?: string } }>('/deliveries/:id/receipt', request => {
    const account = viewer(request).id;
    const { receiver, digest, version } = request.body ?? {};
    need(typeof receiver === 'string' && uuidPattern.test(receiver), '无效的接收器 ID', 409);
    store.transaction(() => {
      const item = store.delivery(account, request.params.id);
      need(item?.state === 'available' && item.digest === digest && (version === undefined || item.version === version), '接收记录版本无效', 409);
      store.acknowledge(item, receiver);
    });
    return { ok: true };
  });
  app.delete<{ Params: { id: string }; Body: { path?: string; directory?: boolean; version?: string } }>('/deliveries/:id', request => {
    const account = viewer(request).id, item = store.delivery(account, request.params.id);
    const directory = request.body?.directory === true;
    need(item && (directory ? posix.dirname(item.path) : item.path) === request.body?.path, '服务器路径已变化，请重新确认', 409);
    return engine.deleteDelivery(account, item.id, directory, request.body?.version);
  });
}
const workflow: GatewayExtension = {
  prefix: 'workflow',
  async open({ storage, api, credential, audience }) {
    const abort = new AbortController();
    const store = new WorkflowStore(join(storage, 'workflow.sqlite'));
    const engine = new WorkflowEngine(new CoreHttp(api, credential, abort.signal), store, abort);
    return {
      routes(app) {
        const inheritedError = app.errorHandler;
        app.setErrorHandler((error, request, reply) => {
          if (error instanceof WorkflowError || error instanceof CoreResponseError)
            return reply.code(error.statusCode).send({ error: error.message, code: error instanceof CoreResponseError ? error.code : undefined });
          return inheritedError(error, request, reply);
        });
        if (audience === 'admin') {
          app.get('/settings', () => ({ config: store.settings(), module: engine.images.definition, active: store.active().length }));
          app.put<{ Body: Settings }>('/settings', request => {
            const config = settings(request.body);
            store.configure(config);
            return { config };
          });
        } else {
          clientRoutes(app, engine);
          engine.start();
        }
      },
      async close() { await engine.close(); store.db.close(); },
    };
  },
};
export default workflow;
