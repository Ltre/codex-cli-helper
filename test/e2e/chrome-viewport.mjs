// 浏览器插件不可用时的现有Chrome测试入口；原生WebSocket，无新依赖。
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
const [browser, profile, url, widthText, heightText, screenshot] = process.argv.slice(2);
const width = Number(widthText), height = Number(heightText);
const child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-extensions', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let socket;
try {
  let port;
  for (let i = 0; i < 200; i++) {
    try { port = Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); break; } catch {}
    await wait(50);
  }
  if (!port) throw Error('Chrome DevTools startup timed out');
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let id = 0;
  const pending = new Map();
  socket.onmessage = event => { const value = JSON.parse(event.data); const task = pending.get(value.id); if (task) { pending.delete(value.id); value.error ? task.reject(Error(value.error.message)) : task.resolve(value.result); } };
  socket.onclose = () => { for (const task of pending.values()) task.reject(Error('Chrome closed')); pending.clear(); };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const current = ++id; pending.set(current, { resolve, reject }); socket.send(JSON.stringify({ id: current, method, params })); });
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 640 });
  await send('Page.navigate', { url });
  let metrics;
  for (let i = 0; i < 150; i++) {
    metrics = await send('Runtime.evaluate', { expression: 'document.documentElement.dataset.uiMetrics', returnByValue: true });
    if (metrics.result.value) break;
    await wait(50);
  }
  if (!metrics?.result.value) throw Error('UI metrics did not become ready');
  const image = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(screenshot, Buffer.from(image.data, 'base64'));
  const dom = await send('Runtime.evaluate', { expression: 'document.documentElement.outerHTML', returnByValue: true });
  process.stdout.write(dom.result.value);
  await send('Browser.close').catch(() => {});
} finally { socket?.close(); child.kill(); }
