import { init, parse as parseModule } from 'es-module-lexer/js';
import postcss from 'postcss';
import values, { type Node as ValueNode } from 'postcss-value-parser';
import { webviewPath, webviewVirtualUrl } from './webview-path';

type FileData = { bytes: ArrayBuffer; mime: string };
type ReadFile = (path: string) => Promise<FileData>;
const readText = ({ bytes }: FileData) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const messageOf = (error: unknown) => error instanceof Error ? error.message : '无法加载预览';
const pageType = /^text\/html\b|^image\/svg\+xml\b/i;
const scriptType = /^(?:text|application)\/(?:java|ecma)script$/i;

function launchShell() {
  const frame = document.createElement('iframe');
  frame.title = '文件预览';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.src = '/_webview/frame';
  frame.hidden = true;
  const prefix = location.pathname.match(/^\/[^/]+\/webview\/[0-9a-f]{32}\//)?.[0];
  if (!prefix) return;
  const base = prefix;
  const entry = document.body.dataset.entry!;
  const status = document.querySelector('p')!;
  const channel = new MessageChannel();
  let requests = 0, pending = 0, total = 0;
  const stop = new AbortController();
  window.addEventListener('pagehide', () => { stop.abort(); channel.port1.close(); });
  frame.addEventListener('load', () => {
    frame.contentWindow?.postMessage({ entry, fragment: location.hash }, '*', [channel.port2]);
  }, { once: true });
  channel.port1.onmessage = async ({ data }) => {
    if (data?.kind === 'ready') { status.remove(); frame.hidden = false; return; }
    if (data?.kind === 'error') { status.textContent = String(data.error).slice(0, 300); return; }
    if (typeof data?.path !== 'string' || data.path.length > 4096) return;
    try {
      const { path, suffix } = webviewPath(data.path);
      if (data.kind === 'navigate') {
        if (/\.(?:html?|svg)$/i.test(path)) location.assign(base + path + suffix);
        return;
      }
      if (data.kind !== 'read' || !Number.isSafeInteger(data.id)) return;
      if (pending >= 10 || ++requests > 256 || total >= 48 * 1024 ** 2) throw new Error('本页预览资源超过读取限制');
      pending++;
      try {
        const response = await fetch(base + path, {
          cache: 'no-cache', redirect: 'error', headers: { 'X-Codex-WebView': 'read' },
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(15000)]),
        });
        if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || '预览资源不可用');
        const bytes = await response.arrayBuffer();
        total += bytes.byteLength;
        if (total > 48 * 1024 ** 2) throw new Error('本页预览资源超过读取限制');
        channel.port1.postMessage({ id: data.id, bytes, mime: response.headers.get('content-type') ?? '' }, [bytes]);
      } finally { pending--; }
    } catch (error) {
      if (data?.kind === 'read') channel.port1.postMessage({ id: data.id, error: messageOf(error) });
    }
  };
  document.body.append(frame);
}

function fileReader(port: MessagePort): ReadFile {
  let sequence = 0;
  const pending = new Map<number, { resolve(file: FileData): void; reject(error: Error): void }>();
  port.onmessage = ({ data }) => {
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.error) request.reject(new Error(data.error));
    else request.resolve(data);
  };
  return path => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    port.postMessage({ kind: 'read', id, path });
  });
}

function previewRenderer(read: ReadFile, nonce: string) {
  const rendered = new Map<string, Promise<string>>();
  const moduleSources = new Map<string, string>();
  const makeUrl = (body: BlobPart, mime: string) => URL.createObjectURL(new Blob([body], { type: mime }));

  function cssUrl(value: string, from: string, ancestry: ReadonlySet<string>) {
    if (/^\s*(?:#|data:)/i.test(value)) return Promise.resolve(value);
    return resource(value, from, ancestry);
  }
  async function cssValue(value: string, from: string, ancestry: ReadonlySet<string>, imported = false) {
    const parsed = values(value);
    const nodes: { node: ValueNode; input: string }[] = [];
    if (imported && parsed.nodes[0]?.type === 'string') nodes.push({ node: parsed.nodes[0], input: parsed.nodes[0].value });
    parsed.walk(node => {
      if (node.type !== 'function' || node.value.toLowerCase() !== 'url') return;
      const input = node.nodes.length === 1 ? node.nodes[0].value : values.stringify(node.nodes).trim();
      nodes.push({ node, input });
      return false;
    });
    for (const { node, input } of nodes) {
      const url = await cssUrl(input, from, ancestry).catch(() => 'about:invalid');
      if (node.type === 'function') {
        node.nodes = [{ type: 'string', value: url, quote: '"', sourceIndex: 0, sourceEndIndex: url.length }];
      } else node.value = url;
    }
    return parsed.toString();
  }
  async function css(text: string, from: string, ancestry: ReadonlySet<string>) {
    const sheet = postcss.parse(text);
    const edits: (() => Promise<void>)[] = [];
    sheet.walkDecls(node => { if (node.value.toLowerCase().includes('url('))
      edits.push(async () => { node.value = await cssValue(node.value, from, ancestry); }); });
    sheet.walkAtRules(/^import$/i, node => { edits.push(async () => { node.params = await cssValue(node.params, from, ancestry, true); }); });
    for (const edit of edits) await edit();
    return sheet.toString();
  }
  async function resource(ref: string, from: string, ancestry: ReadonlySet<string> = new Set()): Promise<string> {
    const { path, suffix } = webviewPath(ref, from);
    if (ancestry.has(path) || ancestry.size >= 16) throw new Error('预览样式存在循环引用或嵌套过深');
    let loading = rendered.get(path);
    if (!loading) {
      loading = (async () => {
        const file = await read(path);
        if (file.mime.startsWith('text/css')) return makeUrl(await css(readText(file), path, new Set([...ancestry, path])), file.mime);
        return makeUrl(file.bytes, file.mime);
      })();
      rendered.set(path, loading);
    }
    return loading.then(url => url + (suffix.startsWith('#') ? suffix : ''));
  }
  async function prepareModule(key: string, text: string, from: string) {
    if (moduleSources.has(key)) return;
    await init;
    moduleSources.set(key, '');
    const [imports] = parseModule(text);
    let rewritten = text;
    for (const item of [...imports].sort((a, b) => b.start - a.start)) {
      if (item.type === 'import-meta') {
        rewritten = rewritten.slice(0, item.start) + '({url:' + JSON.stringify(webviewVirtualUrl(from)) + '})' + rewritten.slice(item.end);
        continue;
      }
      if (!item.specifier || (item.type === 'dynamic' && item.glob)) continue;
      if (!/^(?:\/|\.\.?\/)/.test(item.specifier)) throw new Error('预览模块须使用目录内路径');
      const { path } = webviewPath(item.specifier, from);
      const name = webviewVirtualUrl(path);
      if (!moduleSources.has(name)) {
        const dep = await read(path);
        if (!dep.mime.startsWith('text/javascript')) throw new Error('预览模块不是 JavaScript');
        await prepareModule(name, readText(dep), path);
      }
      const spec = item.type === 'dynamic' ? JSON.stringify(name) : name;
      rewritten = rewritten.slice(0, item.start) + spec + rewritten.slice(item.end);
    }
    moduleSources.set(key, makeUrl(rewritten, 'text/javascript'));
  }
  async function render(entry: string, html: string, svg: boolean, navigate: (path: string) => void, ready: () => void) {
    const page = new DOMParser().parseFromString(html, 'text/html');
    page.querySelectorAll('base, iframe, frame, object, embed, form[method], meta[http-equiv], link:not([rel~=stylesheet])')
      .forEach(el => { if (el.localName === 'form') el.removeAttribute('action'); else el.remove(); });
    const originalScripts = [...page.querySelectorAll('script')];
    const scripts: { key?: string; url?: string }[] = [];
    for (const [index, script] of originalScripts.entries()) {
      const type = script.getAttribute('type') || '';
      if (type && type !== 'module' && !scriptType.test(type)) {
        if (type === 'importmap' || type === 'speculationrules') script.remove();
        continue;
      }
      try {
        const src = script.getAttribute('src') || script.getAttribute('href') || script.getAttribute('xlink:href');
        const path = src ? webviewPath(src, entry).path : entry;
        const file = src ? await read(path) : undefined;
        if (file && !file.mime.startsWith('text/javascript')) throw new Error('脚本类型无效');
        const text = file ? readText(file) : script.textContent || '';
        if (type === 'module') {
          const key = webviewVirtualUrl(src ? path : entry + '#inline-' + index);
          await prepareModule(key, text, path);
          scripts.push({ key });
        } else scripts.push({ url: makeUrl(text, 'text/javascript') });
      } catch (error) { console.warn('WebView:', messageOf(error)); }
      script.remove();
    }
    for (const element of page.querySelectorAll('a, area, [src], [poster], [srcset], [href], [xlink\\:href], [style], style')) {
      if (element.localName === 'a' || element.localName === 'area') {
        const href = element.getAttribute('href') ?? element.getAttribute('xlink:href');
        element.removeAttribute('target');
        if (href && !href.startsWith('#')) {
          element.removeAttribute('xlink:href');
          element.setAttribute('href', '#');
          try { const { path, suffix } = webviewPath(href, entry); element.setAttribute('data-webview-link', path + suffix); }
          catch { element.removeAttribute('href'); }
        }
      } else {
        for (const attr of ['src', 'poster', 'href', 'xlink:href']) {
          const value = element.getAttribute(attr);
          if (!value || /^(?:#|data:)/i.test(value)) continue;
          try { element.setAttribute(attr, await resource(value, entry)); }
          catch { element.removeAttribute(attr); }
        }
      }
      if (element.hasAttribute('srcset')) {
        const set = element.getAttribute('srcset')!;
        if (!set.includes('data:')) {
          const converted: string[] = [];
          for (const item of set.split(',')) {
            const [src, descriptor] = item.trim().split(/\s+/);
            if (src) try { converted.push([await resource(src, entry), descriptor].filter(Boolean).join(' ')); } catch { /* Ignore unavailable sizes. */ }
          }
          element.setAttribute('srcset', converted.join(', '));
        }
      }
      const inline = element.getAttribute('style');
      if (inline) element.setAttribute('style', await cssValue(inline, entry, new Set()));
      if (element.localName === 'style' && element.textContent) {
        try { element.textContent = await css(element.textContent, entry, new Set()); }
        catch { element.remove(); }
      }
    }
    const attributes = (source: Element, target: Element) => {
      for (const { name, value } of source.attributes) if (name !== 'nonce') target.setAttribute(name, value);
    };
    const imports = Object.fromEntries([...moduleSources].filter(([, url]) => url));
    if (Object.keys(imports).length) {
      const map = document.createElement('script');
      map.type = 'importmap';
      map.nonce = nonce;
      map.textContent = JSON.stringify({ imports });
      document.head.append(map);
      map.remove();
    }
    attributes(page.documentElement, document.documentElement);
    attributes(page.body, document.body);
    document.head.append(...page.head.childNodes);
    document.body.replaceChildren(...page.body.childNodes);
    if (svg) document.body.style.margin = '0';
    document.addEventListener('click', event => {
      const link = event.target instanceof Element ? event.target.closest('[data-webview-link]') : null;
      const path = link?.getAttribute('data-webview-link');
      if (path) { event.preventDefault(); navigate(path); }
    }, { capture: true });
    const localFetch: typeof fetch = async (input, options) => {
      const method = options?.method ?? (input instanceof Request ? input.method : 'GET');
      if (method.toUpperCase() !== 'GET') throw new TypeError('预览只支持读取资源');
      const { path } = webviewPath(input instanceof Request ? input.url : String(input), entry);
      const file = await read(path);
      return new Response(file.bytes, { headers: { 'Content-Type': file.mime } });
    };
    window.fetch = localFetch;
    ready();
    for (const script of scripts) {
      const element = document.createElement('script');
      if (script.key) { element.type = 'module'; element.src = moduleSources.get(script.key)!; }
      else if (script.url) element.src = script.url;
      await new Promise<void>(resolve => {
        element.addEventListener('load', () => resolve(), { once: true });
        element.addEventListener('error', () => resolve(), { once: true });
        document.body.append(element);
      });
    }
  }
  return render;
}

function launchFrame(nonce: string) {
  window.addEventListener('message', function ready(event) {
    if (event.source !== parent || event.origin !== new URL(location.href).origin || !event.ports[0]) return;
    window.removeEventListener('message', ready);
    const port = event.ports[0], read = fileReader(port);
    void (async () => {
      const entry = webviewPath(String(event.data?.entry ?? '')).path;
      const file = await read(entry);
      if (!pageType.test(file.mime)) throw new Error('预览入口必须是 HTML、HTM 或 SVG');
      const navigate = (path: string) => port.postMessage({ kind: 'navigate', path });
      await previewRenderer(read, nonce)(entry, readText(file), file.mime.startsWith('image/svg+xml'), navigate,
        () => port.postMessage({ kind: 'ready' }));
      if (typeof event.data.fragment === 'string' && event.data.fragment.startsWith('#')) {
        document.getElementById(decodeURIComponent(event.data.fragment.slice(1)))?.scrollIntoView();
      }
    })().catch(error => port.postMessage({ kind: 'error', error: messageOf(error) }));
  });
}

const bootstrap = document.currentScript as HTMLScriptElement | null;
const nonce = bootstrap?.nonce ?? '';
bootstrap?.remove();
if (document.body.dataset.view === 'shell') launchShell();
else launchFrame(nonce);
