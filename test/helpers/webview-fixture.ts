import cookie from '@fastify/cookie';
import { request } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AppError, requireValue } from '../../apps/server/common.js';
import { server } from '../../apps/server/http.js';
import { FileGuard } from '../../apps/server/guard.js';
import { addWebviewRoutes, addWorkerWebviewRoute } from '../../apps/server/webview-routes.js';
import { Webviews } from '../../apps/server/webview.js';

const environment = 'demo-environment';
export const ownerHeaders = { cookie: 'session=owner', 'x-csrf-token': 'owner', 'x-codex-webview': 'read' };

export async function webviewFixture(browser = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'webview-fixture-'));
  const upload = path.join(root, 'upload'), album = path.join(upload, 'album');
  const put = async (file: string, data: string | Buffer) => {
    const target = path.join(album, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, data);
  };
  await put('entry.HTML', `<!doctype html><html lang="zh-CN"><head>
    <link rel="stylesheet" href="assets/css/main.css">
    </head><body><h1 id="greeting">准备中</h1><img id="picture" src="/assets/image.SvG">
    <a id="next" href="/pages/detail.htm">详情</a><a id="vector" href="/assets/image.SvG">矢量页</a>
    <script src="./assets/counter.js"></script><script type="module" src="/assets/main.mjs"></script>
    <script>document.body.dataset.inline = "ok"</script></body></html>`);
  await put('assets/css/main.css', "@import './nested/colors.css'; @font-face{font-family:PreviewFont;src:url('/assets/font.woff2')} h1{font-family:PreviewFont,sans-serif}");
  await put('assets/css/nested/colors.css', 'h1{ color: rgb(21, 70, 130); }');
  await put('assets/image.SvG', '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="20"><rect width="24" height="20" fill="navy"/><script>document.querySelector("svg").dataset.ran = "yes"</script></svg>');
  await put('assets/counter.js', `document.body.dataset.classic = "ok";
    const allowed = operation => { try { operation(); return true } catch { return false } };
    document.body.dataset.isolation = String([allowed(() => parent.document.body), allowed(() => document.cookie), allowed(() => localStorage.length)].every(value => !value));
    const request = new XMLHttpRequest();
    request.open("GET", "/fixture-outside");
    request.onerror = () => document.body.dataset.networkBlocked = "yes";
    request.send();`);
  await put('assets/main.mjs', `import { caption } from './nested/caption.mjs';
    document.querySelector('#greeting').textContent = caption;
    const result = await fetch('/assets/data.json').then(response => response.json());
    document.body.dataset.json = result.message;`);
  await put('assets/nested/caption.mjs', "export const caption = '模块就绪';");
  await put('assets/data.json', '{"message":"ok"}');
  await put('pages/detail.htm', '<!doctype html><p id="detail">目录内详情</p><a href="../entry.HTML#next">返回</a>');
  await writeFile(path.join(upload, 'outside.txt'), 'outside preview');
  if (browser) {
    await put('assets/font.woff2', await readFile('node_modules/katex/dist/fonts/KaTeX_Main-Regular.woff2'));
  }
  const uploadGuard = await new FileGuard(upload).init();
  const web = browser ? await new FileGuard(path.resolve('dist/web')).init() : undefined;
  const worker = server(), app = server();
  addWorkerWebviewRoute(worker, uploadGuard);
  const workerOrigin = await worker.listen({ host: '127.0.0.1', port: 0 });
  let clock = 0, outside = 0;
  const webviews = new Webviews(() => clock);
  const sessions = new Map([['owner', { id: 1, username: 'demo', csrf: 'owner' }],
    ['owner-other-session', { id: 1, username: 'demo', csrf: 'owner-other-session' }],
    ['other', { id: 2, username: 'other', csrf: 'other' }]]);
  await app.register(cookie);
  addWebviewRoutes(app, {
    webviews, web,
    auth(req) {
      const result = sessions.get(req.cookies.session ?? '');
      requireValue(result, '请先登录', 401);
      if (req.method === 'POST') requireValue(req.headers['x-csrf-token'] === result.csrf, '请求校验失败', 403);
      return result;
    },
    clientEnvironment(account, selected) { return { uid: account, id: String(selected ?? environment) }; },
    registered: async () => ({ socket: workerOrigin }),
    upstream: (origin, method, url, _body, headers) => new Promise((resolve, reject) => {
      request(origin + url, { method, headers }, resolve).on('error', reject).end();
    }),
    async readUpstreamJson(response) {
      let text = '';
      for await (const part of response) text += part;
      const value = JSON.parse(text);
      if (response.statusCode! >= 400) throw new AppError(response.statusCode!, value.error);
      return value;
    },
  });
  app.get('/fixture-outside', async () => { outside++; return { outside }; });
  app.get('/fixture-observed', async () => ({ outside }));
  const create = () => app.inject({ method: 'POST', url: '/api/files/webview?environment=' + environment,
    headers: ownerHeaders, payload: { path: 'album/entry.HTML' } });
  let handoffPath = '';
  if (browser) app.get('/fixture-open', async (req, reply) => {
    const result = await create();
    requireValue(result.statusCode === 200, result.body);
    reply.setCookie('session', 'owner', { path: '/', httpOnly: true, sameSite: 'strict' });
    if ((req.query as { handoff?: string }).handoff === '1') {
      handoffPath = result.json().url;
      const port = new URL('http://' + req.host).port;
      return reply.type('text/html').send('<a id="handoff" href="http://localhost:' + port + '/fixture-other-site">外部应用</a>');
    }
    return reply.redirect(result.json().url);
  });
  if (browser) app.get('/fixture-other-site', async (req, reply) => {
    const port = new URL('http://' + req.host).port;
    return reply.type('text/html').send('<a id="preview" href="http://127.0.0.1:' + port + handoffPath + '">预览</a>');
  });
  return { app, album, upload, create, advance: (ms: number) => { clock += ms; },
    logout: () => { sessions.delete('owner'); webviews.revoke('owner'); },
    close: async () => {
      await app.close(); await worker.close(); await uploadGuard.close(); await web?.close();
      await rm(root, { force: true, recursive: true });
    },
  };
}
