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
  if (process.argv.includes('--check-operations')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async()=>{
      const wait=ms=>new Promise(r=>setTimeout(r,ms));
      const inputs=[...document.querySelectorAll('.account-form input')];
      const set=(el,value)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}));};
      set(inputs[0],'charlie');set(inputs[1],'short');document.querySelector('.account-form button[type=submit]').click();await wait(450);
      const invalidFieldVisible=[...document.querySelectorAll('.account-form .el-form-item__error')].some(el=>el.textContent.includes('12'));
      const before=await fetch('/api/fixture-state').then(r=>r.json());
      set(inputs[1],'Fixture password 123');document.querySelector('.account-form button[type=submit]').click();await wait(500);
      const successLocal=document.querySelector('.operation-result')?.textContent.includes('已创建');
      await wait(3000);
      const notificationStillVisible=[...document.querySelectorAll('.el-notification')].some(el=>el.textContent.includes('charlie')&&el.textContent.includes('已创建'));
      const after=await fetch('/api/fixture-state').then(r=>r.json());
      const result={invalidFieldVisible,invalidPreventedRequest:before.accountPosts===0,successLocal,notificationStillVisible,oneSuccessfulRequest:after.accountPosts===1};
      document.documentElement.dataset.operationChecks=JSON.stringify(result);return result;
    })()` });
    if (!Object.values(result.result.value || {}).every(Boolean)) throw Error('Operation feedback regression: ' + JSON.stringify(result.result.value));
  }
  const image = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(screenshot, Buffer.from(image.data, 'base64'));
  const dom = await send('Runtime.evaluate', { expression: 'document.documentElement.outerHTML', returnByValue: true });
  process.stdout.write(dom.result.value);
  await send('Browser.close').catch(() => {});
} finally { socket?.close(); child.kill(); }
