import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parse, compileScript, compileTemplate } from '@vue/compiler-sfc';
import { build, transform, type Plugin } from 'esbuild';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import ElementPlus, { ID_INJECTION_KEY, ZINDEX_INJECTION_KEY } from 'element-plus';

const filename = process.env.CODEX_TEST_APP_SOURCE || path.resolve('apps/web/src/App.vue');
const { descriptor } = parse(await readFile(filename, 'utf8'), { filename });
const require = createRequire(import.meta.url);
function moduleValue(code: string): any {
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(require, module, module.exports);
  return module.exports;
}
const script = compileScript(descriptor, { id: 'entry-regression', inlineTemplate: true, templateOptions: { ssr: true } });
const vueSSR: Plugin = { name: 'vue-ssr-fixture', setup(builder) {
  builder.onResolve({ filter: /\?(raw|url)$/ }, args => {
    const [name, mode] = args.path.split('?');
    return { path: path.resolve(args.resolveDir, name), namespace: mode === 'raw' ? 'fixture-raw' : 'fixture-url' };
  });
  builder.onLoad({ filter: /.*/, namespace: 'fixture-url' }, args => ({ contents: JSON.stringify('/assets/' + path.basename(args.path)), loader: 'json' }));
  builder.onLoad({ filter: /.*/, namespace: 'fixture-raw' }, async args => ({ contents: await readFile(args.path, 'utf8'), loader: 'text' }));
  builder.onLoad({ filter: /\.vue$/ }, async args => {
    const { descriptor } = parse(await readFile(args.path, 'utf8'), { filename: args.path });
    return { contents: compileScript(descriptor, { id: args.path, inlineTemplate: true, templateOptions: { ssr: true } }).content, loader: 'ts', resolveDir: path.dirname(args.path) };
  });
} };
const bundle = { bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false, plugins: [vueSSR] } as const;
const compiled = await build({ ...bundle, plugins: [vueSSR], stdin: { contents: script.content, resolveDir: path.dirname(filename), loader: 'ts' } });
const App = moduleValue(compiled.outputFiles[0].text).default;
const login = await build({ ...bundle, plugins: [vueSSR], entryPoints: [path.resolve('apps/web/src/CustomerLogin.vue')] });
const CustomerLogin = moduleValue(login.outputFiles[0].text).default;
const template = compileTemplate({ source: descriptor.template!.content, filename, id: 'entry-template', ssr: true, ssrCssVars: [] });
assert.deepEqual(template.errors, []);
const ssrRender = moduleValue((await transform(template.code, { format: 'cjs', loader: 'ts' })).code).ssrRender;
async function render(state: object) {
  return renderToString(configure(createSSRApp({ ssrRender, components: { CustomerLogin }, data: () => ({ account: undefined, surface: undefined, initializing: false, error: '', bootstrap: false, enrollmentAllowed: false, totp: '', username: '', password: '', busy: false, showingTrash: false, desktopPage: false, initialize() {}, login() {}, ...state }) })));
}
function configure(app: ReturnType<typeof createSSRApp>) { return app.use(ElementPlus).provide(ID_INJECTION_KEY, { prefix: 100, current: 0 }).provide(ZINDEX_INJECTION_KEY, { current: 0 }); }
function noCredentials(html: string) {
  assert.doesNotMatch(html, /type="password"|autocomplete="username"|autocomplete="current-password"/);
}

test('真实App首帧在网络响应前不渲染账号密码表单', async () => {
  const html = await renderToString(configure(createSSRApp(App)));
  noCredentials(html); assert.match(html, /正在加载页面/);
});
test('入口初始化未完成时，慢响应不能显露客户凭据', async () => {
  for (const surface of [undefined, 'admin', 'client']) noCredentials(await render({ surface, initializing: true }));
});
test('初始化失败保持未知入口并提供重试，不降级到客户登录', async () => {
  const html = await render({ error: '页面加载失败', surface: undefined });
  noCredentials(html); assert.match(html, /重新加载/);
});
test('后台已绑定状态只显示TOTP动态码输入', async () => {
  const html = await render({ surface: 'admin' });
  noCredentials(html); assert.match(html, /TOTP动态码/); assert.match(html, /one-time-code/);
});
test('确认客户入口后仍提供客户账号密码登录', async () => {
  const html = await render({ surface: 'client' });
  assert.match(html, /autocomplete="username"/); assert.match(html, /type="password"/);
});
