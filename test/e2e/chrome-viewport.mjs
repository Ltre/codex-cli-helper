// 浏览器插件不可用时的现有Chrome测试入口；原生WebSocket，无新依赖。
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
const [browser, profile, url, widthText, heightText, screenshot] = process.argv.slice(2);
const width = Number(widthText), height = Number(heightText);
const child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-extensions', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let socket;
let featureChecks;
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
  let traceComplete;
  const pending = new Map();
  socket.onmessage = event => {
    const value = JSON.parse(event.data), task = pending.get(value.id);
    if (task) { pending.delete(value.id); value.error ? task.reject(Error(value.error.message)) : task.resolve(value.result); }
    if (process.argv.includes('--check-webview') && value.method === 'Runtime.exceptionThrown')
      console.error(value.params.exceptionDetails.exception?.description ?? value.params.exceptionDetails.text);
    if (process.argv.includes('--check-webview') && value.method === 'Log.entryAdded' && value.params.entry.level === 'error')
      console.error(value.params.entry.text);
    if (value.method === 'Tracing.tracingComplete') traceComplete?.(value.params.stream);
  };
  socket.onclose = () => { for (const task of pending.values()) task.reject(Error('Chrome closed')); pending.clear(); };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const current = ++id;
    pending.set(current, { resolve, reject });
    socket.send(JSON.stringify({ id: current, method, params, sessionId }));
  });
  await send('Page.enable');
  if (process.argv.includes('--check-webview')) { await send('Runtime.enable'); await send('Log.enable'); }
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 640 });
  if (width < 640) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  const loginDesign = process.argv.find(arg => arg.startsWith('--check-q209-login='))?.split('=')[1];
  if (loginDesign) await send('Page.addScriptToEvaluateOnNewDocument', { source: `Math.random = () => ${loginDesign === 'split' ? .25 : .75}` });
  const storedTheme = process.argv.find(arg => arg.startsWith('--client-theme='))?.slice('--client-theme='.length);
  if (storedTheme) await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `localStorage.setItem('codex-web:client-theme', JSON.stringify(${JSON.stringify(storedTheme)}));`,
  });
  if (process.argv.includes('--check-webview') || process.argv.includes('--check-pwa-release')) await send('Page.addScriptToEvaluateOnNewDocument', {
    source: "addEventListener('DOMContentLoaded', () => { document.documentElement.dataset.uiMetrics = '{}'; });",
  });
  await send('Page.navigate', { url });
  let metrics;
  for (let i = 0; i < 150; i++) {
    metrics = await send('Runtime.evaluate', { expression: 'document.documentElement.dataset.uiMetrics', returnByValue: true });
    if (metrics.result.value) break;
    await wait(50);
  }
  if (!metrics?.result.value) throw Error('UI metrics did not become ready');
  if (process.argv.includes('--check-q261219-theme')) {
    const { checkClientTheme } = await import('./client-theme-browser.mjs');
    featureChecks = await checkClientTheme(send, screenshot);
  }
  if (process.argv.includes('--check-webview')) {
    const { checkWebview } = await import('./webview-browser.mjs');
    featureChecks = await checkWebview(send, process.argv.includes('--check-webview-handoff'));
  }
  if (process.argv.includes('--check-codex-first-binding')) {
    const run = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const until = async (find, message) => {
        for (let attempt = 0; attempt < 120; attempt++) {
          const value = find();
          if (value) return value;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw Error(message);
      };
      const findButton = (text, root = document) => [...root.querySelectorAll('button')].find(button =>
        button.getClientRects().length && !button.disabled && button.textContent.trim() === text);
      const settings = document.querySelector('.settings-overlay');
      await until(() => document.querySelector('main .codex-signin'), '工作台未进入待登录状态');
      document.querySelector('button[aria-label="设置"]').click();
      (await until(() => findButton('绑定新账号', settings), '没有账号时无法点击绑定')).click();
      (await until(() => {
        const dialog = [...document.querySelectorAll('.el-dialog')].find(el => el.querySelector('.el-dialog__title')?.textContent === '绑定 OpenAI 账号');
        return dialog && findButton('获取设备码', dialog);
      }, '首次绑定未打开设备码登录')).click();
      await until(() => document.querySelector('.el-dialog .device-code')?.textContent === 'FIXTURE-CODE', '未显示设备码');
      await fetch('/api/fixture/authorize-first-codex', { method: 'POST' });
      await until(() => settings.querySelector('.codex-binding-current')?.textContent.includes('first@example.test'), '首次绑定后没有当前账号');
      await until(() => settings.querySelectorAll('.quota-window progress').length === 2, '首次绑定后没有刷新额度');
      findButton('返回工作台', settings).click();
      await until(() => document.querySelector('.composer-editor textarea'), '绑定后未进入工作台输入状态');
      return { settingsFirstCodexAccount: true, quotaRefreshed: true, workspaceReady: true };
    })()` });
    if (run.exceptionDetails) throw Error(run.exceptionDetails.exception.description);
    featureChecks = run.result.value;
  }
  if (process.argv.includes('--check-q261225')) {
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description);
      return result.result.value;
    };
    const until = async expression => {
      const attempts = process.argv.includes('--quota-first-read') ? 480 : 70;
      for (let attempt = 0; attempt < attempts; attempt++) { const value = await evaluate(expression); if (value) return value; await wait(40); }
      throw Error(expression + ' not ready');
    };
    await until("document.querySelector('[data-tab=sessions]') !== null");
    await evaluate("document.querySelector('[data-tab=sessions]').click()");
    const point = await until(`(() => { const row=document.querySelector('.session'); if(!row)return;const r=row.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, ...point }] });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await until(`!document.querySelector('.conversation')?.inert && document.querySelector('[data-tab=conversation][aria-current=page]') !== null`);
    await evaluate(`document.querySelector('[aria-label="设置"]').click()`);
    await until(`document.querySelector('.codex-binding-current')?.textContent.includes('plus@example.test')`);
    const expectedPlus = process.argv.includes('--quota-first-read') ? '30,0' : '30,1';
    if (process.argv.includes('--quota-first-read')) {
      await until(`[...document.querySelectorAll('.settings-card .quota-window progress')].map(p=>p.value).join(',')==='90,9'`);
    }
    await until(`[...document.querySelectorAll('.settings-card .quota-window progress')].map(p=>p.value).join(',')==='${expectedPlus}'`);
    const aligned = await evaluate(`(() => {
      const actions=[...document.querySelectorAll('.codex-binding-actions')].at(-1), rects=[...actions.querySelectorAll('button')].map(button=>button.getBoundingClientRect());
      return rects.length===3 && rects.every(rect=>rect.top===rects[0].top && rect.right<=innerWidth) && Math.abs(rects[1].left-rects[0].right-(rects[2].left-rects[1].right))<1;
    })()`);
    await evaluate(`fetch('/api/fixture-delay-quota').then(() => [...document.querySelectorAll('.settings-card button')].find(button=>button.textContent.trim()==='刷新额度').click())`);
    await until(`document.querySelector('.quota-loading')?.getBoundingClientRect().height >= 140`);
    await wait(100);
    await evaluate(`[...document.querySelectorAll('.codex-binding-actions button')].find(button=>button.textContent.trim()==='切换使用').click()`);
    await until(`document.querySelector('.codex-binding-row:last-of-type .composer-glow.tracing') !== null`);
    await until(`!document.querySelector('.settings-card .quota-window progress')`);
    await until(`document.querySelector('.codex-binding-current')?.textContent.includes('当前使用：free@example.test')`);
    await until(`[...document.querySelectorAll('.settings-card .quota-window progress')].map(p=>p.value).join(',')==='90,9'`);
    await wait(650);
    if (await evaluate(`[...document.querySelectorAll('.settings-card .quota-window progress')].map(p=>p.value).join(',')`) !== '90,9')
      throw Error('Previous quota response overwrote the selected account');
    await evaluate(`[...document.querySelectorAll('.codex-binding-actions button')].find(button=>button.textContent.trim()==='切换使用').click()`);
    await until(`document.querySelector('.codex-binding-current')?.textContent.includes('当前使用：plus@example.test')`);
    await until(`[...document.querySelectorAll('.settings-card .quota-window progress')].map(p=>p.value).join(',')==='${expectedPlus}'`);
    const settled = await evaluate(`!document.querySelector('.codex-binding-row .composer-glow.tracing') && !document.querySelector('.codex-binding-current').parentElement.innerText.includes('正在切换 Codex')`);
    let quotaLifecycle = true;
    if (process.argv.includes('--q261229-quota-deadline')) {
      const refresh = `[...document.querySelectorAll('.settings-card button')].find(button=>button.textContent.trim()==='刷新额度')`;
      const returned = `!document.querySelector('.quota-loading') && [...document.querySelectorAll('.settings-card .quota-window progress')].map(p=>p.value).join(',')==='${expectedPlus}'`;
      await evaluate(`(() => { const timeout = AbortSignal.timeout.bind(AbortSignal); AbortSignal.timeout = ms => timeout(ms === 27000 ? 550 : ms); })()`);
      await evaluate(`fetch('/api/fixture-quota-state?stallAccount').then(()=>fetch('/api/fixture-delay-quota?stall')).then(()=>${refresh}.click())`);
      await until(`!!document.querySelector('.quota-loading')`);
      await until(`!document.querySelector('.quota-loading') && document.querySelector('.settings-card .el-alert')?.textContent.includes('刷新超时')`);
      const cancelled = await until(`fetch('/api/fixture-quota-state').then(res=>res.json()).then(state=>state.quotaClosed===1)`);
      await evaluate(`${refresh}.click()`);
      await until(returned);
      await evaluate(`fetch('/api/fixture-delay-quota?stall').then(()=>${refresh}.click())`);
      await until(`!!document.querySelector('.quota-loading')`);
      await evaluate(`${refresh}.click()`);
      await until(returned);
      await until(`fetch('/api/fixture-quota-state').then(res=>res.json()).then(state=>state.quotaClosed===2)`);
      await evaluate(`fetch('/api/fixture-delay-quota?stall').then(()=>${refresh}.click())`);
      await until(`!!document.querySelector('.quota-loading')`);
      await evaluate(`[...document.querySelectorAll('.client-settings button')].find(button=>button.textContent.trim()==='返回工作台').click()`);
      await until(`fetch('/api/fixture-quota-state').then(res=>res.json()).then(state=>state.quotaClosed===3)`);
      await evaluate(`document.querySelector('[aria-label="设置"]').click()`);
      await until(returned);
      quotaLifecycle = cancelled;
    }
    await evaluate(`(() => { history.replaceState(history.state,'',location.pathname+location.search+'#[env='+'a'.repeat(32)+']');
      [...document.querySelectorAll('header button')].find(button=>button.textContent.trim()==='退出').click(); })()`);
    await until(`!location.hash`);
    featureChecks = { aligned, firstTap: true, glow: true, settled, logoutClearsBinding: true, liveQuotaSwitch: true, quotaLifecycle };
    if (!Object.values(featureChecks).every(Boolean)) throw Error(JSON.stringify(featureChecks));
  }
  if (process.argv.includes('--check-q261225-followup')) {
    const { checkFollowup } = await import('./workspace-261225-browser.mjs');
    featureChecks = await checkFollowup(send, url);
  }
  if (process.argv.includes('--check-q261226-questions')) {
    const run = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const until = async (fn) => {
        for (let i = 0; i < 160; i++) {
          if (fn()) return;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw Error('Missing ' + fn + ' ' + document.querySelector('.codex-question')?.innerText + ' ' + (await (await fetch('/api/fixture-answer')).text()));
      };
      await until(() => document.querySelector('.session'));
      document.querySelector('.session').click();
      await until(() => document.querySelectorAll('.codex-question fieldset').length === 3);
      await until(() => document.querySelector('.composer')?.textContent.includes('GPT-6 Luna'));
      await until(() => document.querySelectorAll('.gallery-thumbnails img').length === 17);
      const buttons = [...document.querySelectorAll('.gallery-thumbnails button')];
      const boxes = buttons.map(button => button.getBoundingClientRect());
      if (!boxes.every((box,i) => box.height >= 35 && Math.abs(box.height - box.width) < 1 && (!i || box.top > boxes[i-1].bottom))) throw Error('Overlapping thumbnails');
      const strip = buttons[0].parentNode;
      strip.scrollTop = strip.scrollHeight;
      buttons.at(-1).click();
      if (strip.scrollTop === 0 || boxes.at(-1).height > strip.clientHeight) throw Error('Bad gallery scroll');
      const input = document.querySelector('.composer-editor textarea');
      input.value = '保留草稿';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const fields = [...document.querySelectorAll('.codex-question fieldset')];
      for (const field of fields) field.querySelectorAll('label')[1].click();
      await until(() => !document.querySelector('.codex-question button').disabled);
      document.querySelector('.codex-question button').click();
      await until(() => !document.querySelector('.codex-question') && document.querySelector('.conversation')?.textContent.includes('三组问题'));
      const reply = await (await fetch('/api/fixture-answer')).json();
      if (reply.mode !== 'steer' || reply.expectedTurnId !== 'question-turn' || reply.questionId !== 'question-item' ||
          !['茶','山里','电影'].every(value => reply.text.includes(value)) || input.value !== '保留草稿') throw Error('Answer mismatch');
      return { questions: 3, selected: 3, steer: true, draft: true, gallery: 17, model: 'GPT-6 Luna' };
    })()` });
    if (run.exceptionDetails) throw Error(run.exceptionDetails.exception.description);
    featureChecks = run.result.value;
  }
  if (process.argv.includes('--check-q261226-pool')) {
    const run = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const wait = async (find) => {
        for (let i=0; i<100; i++) {
          const hit = find();
          if (hit) return hit;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw Error('Missing: ' + find + ' ' + document.querySelector('.pool')?.innerText + ' ' + document.querySelector('.el-message-box')?.innerText);
      };
      const click = async (selector, text) => (await wait(() => [...document.querySelectorAll(selector)]
        .find(el => el.getClientRects().length && !el.disabled && el.textContent.includes(text)))).click();
      const track = document.querySelector('.admin-main-tabs .el-tabs__nav');
      const right = document.querySelector('.admin-main-tabs .el-tabs__nav-next');
      const left = document.querySelector('.admin-main-tabs .el-tabs__nav-prev');
      const hover = (arrow, type) => arrow.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse' }));
      const first = track.getBoundingClientRect().left;
      hover(right, 'pointerover');
      await wait(() => track.getBoundingClientRect().left < first - 15);
      hover(right, 'pointerout');
      await new Promise(resolve => setTimeout(resolve, 400));
      const moved = track.getBoundingClientRect().left;
      hover(left, 'pointerover');
      await wait(() => track.getBoundingClientRect().left > moved + 5);
      hover(left, 'pointerout');
      const pool = document.querySelector('#tab-codex-pool');
      if (pool?.nextElementSibling?.id !== 'tab-backups') throw Error('Wrong tab position');
      pool.click();
      await wait(() => document.querySelectorAll('.pool tbody tr').length === 2);
      const rows = [...document.querySelectorAll('.pool tbody tr')];
      const checks = [...document.querySelectorAll('.pool .el-checkbox input')];
      rows[0].querySelector('td:nth-child(2)').click();
      await wait(() => checks[0].checked);
      rows[0].click();
      await wait(() => !checks[0].checked);
      rows[1].querySelector('button').click();
      await wait(() => document.querySelector('.pool-bindings'));
      if (checks.some(input => input.checked)) throw Error('View toggled a row');
      document.querySelector('.pool-bindings .el-dialog__headerbtn').click();
      await wait(() => !document.querySelector('.pool-bindings'));
      for (const input of document.querySelectorAll('.pool .el-checkbox input')) {
        input.click();
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
      document.querySelector('.pool .el-select__wrapper').click();
      const target = await wait(() => [...document.querySelectorAll('.el-select-dropdown__item')].find(el =>
        el.getClientRects().length && el.textContent.includes('首次绑定环境')));
      if (target.classList.contains('is-disabled')) throw Error('First-bind environment was disabled after an unsuccessful scan');
      target.click();
      await click('.pool-actions button', '绑定所选账号（2）');
      await click('.el-message-box__btns .el-button--primary', '绑定');
      await wait(() => document.querySelector('.pool-result')?.textContent.includes('环境不可用，请刷新核对'));
      await wait(() => !document.querySelector('.el-message-box'));
      await click('.pool-actions button', '绑定所选账号（2）');
      await click('.el-message-box__btns .el-button--primary', '绑定');
      await wait(() => document.querySelector('.pool-actions small')?.textContent.includes('已绑定 2 个'));
      await click('.pool tbody tr:nth-child(2) button', '查看');
      if (!checks.every(input => input.checked)) throw Error('Lost checked row');
      await click('.pool-bindings button', '解绑');
      await click('.el-message-box__btns .el-button--primary', '解绑');
      await wait(() => document.querySelector('.pool-bindings')?.textContent.includes('暂无绑定'));
      document.querySelector('.pool-bindings .el-dialog__headerbtn').click();
      await wait(() => !document.querySelector('.pool-bindings'));
      document.querySelector('#tab-users').click();
      await wait(() => document.querySelector('#pane-users .el-table__body tr'));
      if (document.querySelector('#pane-users th')?.closest('thead').textContent.includes('HOME')) throw Error('HOME column remains');
      const shell = document.querySelector('#pane-users button[aria-label="打开客户终端"]');
      if (!shell.nextElementSibling.textContent.includes('Codex账号列表')) throw Error('Wrong account button position');
      shell.nextElementSibling.click();
      await wait(() => document.querySelector('.el-dialog .pool')?.textContent.includes('first@example.test'));
      if (document.querySelector('.el-dialog .pool').textContent.includes('second@example.test')) throw Error('Unbound account listed');
      await wait(() => !document.querySelector('.el-message-box'));
      await click('.el-dialog .pool button', '解绑');
      await wait(() => document.querySelector('.el-message-box')?.innerText.includes('first@example.test'));
      await click('.el-message-box__btns .el-button--primary', '解绑');
      await wait(() => document.querySelector('.el-dialog .pool')?.textContent.includes('已绑定 0 个账号'));
      document.querySelector('.el-dialog .pool').closest('.el-dialog').querySelector('.el-dialog__headerbtn').click();
      await wait(() => !document.querySelector('.el-dialog .pool'));
      document.querySelector('#tab-audit').click();
      await wait(() => document.querySelector('#pane-audit')?.innerText.includes('2001:db8::1'));
      document.querySelector('#tab-activity').click();
      await wait(() => document.querySelector('#pane-activity')?.innerText.includes('192.0.2.1'));
      document.querySelector('#tab-recharge').click();
      await click('#pane-recharge button', '查看');
      await click('.el-dialog button', '核算并代办运行环境槽位租用');
      await wait(() => document.querySelector('.el-dialog')?.innerText.includes('现按 11 个核算'));
      await click('.el-dialog button', '代办并行任务槽位租用');
      const input = await wait(() => [...document.querySelectorAll('.el-dialog input[type=number][step="0.01"]')].find(el =>
        el.closest('.el-form-item')?.innerText.includes('实收人民币')));
      input.value = '5.01';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      if (!input.checkValidity()) throw Error(input.validationMessage);
      await wait(() => [...document.querySelectorAll('.el-dialog button')].some(el => el.innerText.includes('确认到账并办理') && !el.disabled));
      return { pool: true, firstBindingAfterUnreachableScan: true, batch: true, duplicateSkipped: true, unbind: true, linuxUser: true, auditIP: true, rental: true, cents: true, hover: true };
    })()` });
    if (run.exceptionDetails) throw Error(run.exceptionDetails.exception.description);
    featureChecks = run.result.value;
  }
  if (process.argv.includes('--check-pwa-release')) {
    const { checkPwaRelease } = await import('./pwa-release-browser.mjs');
    featureChecks = await checkPwaRelease(send);
  }
  if (process.argv.includes('--check-q261223')) {
    const { checkQ261223 } = await import('./workspace-261223-browser.mjs');
    featureChecks = await checkQ261223(send, url);
  }
  if (process.argv.includes('--check-usage-client') || process.argv.includes('--check-usage-admin')) {
    const { checkQ261223Usage } = await import('./codex-usage-browser.mjs');
    featureChecks = await checkQ261223Usage(send, process.argv.includes('--check-usage-admin'));
  }
  if (process.argv.some(arg => arg.startsWith('--check-daily-quota-'))) {
    const { checkDailyQuota } = await import('./daily-quota-browser.mjs');
    featureChecks = await checkDailyQuota(send, process.argv.includes('--check-daily-quota-admin'),
      process.argv.includes('--check-daily-quota-configured') || process.argv.includes('--check-daily-quota-unverified'),
      process.argv.includes('--check-daily-quota-unverified'),
      Number(process.argv.find(arg => arg.startsWith('--quota-limit='))?.split('=')[1] ?? 16),
      Number(process.argv.find(arg => arg.startsWith('--quota-available='))?.split('=')[1] ?? 16));
  }
  if (process.argv.includes('--check-workflow') || process.argv.includes('--check-workflow-admin')) {
    const { checkWorkflow } = await import('./workflow-browser.mjs');
    featureChecks = await checkWorkflow(send, process.argv.includes('--check-workflow-admin'), process.argv.includes('--check-artifact-ui'));
  }
  if (process.argv.includes('--check-q261220-2')) {
    const { checkWorkspaceShortcuts } = await import('./workspace-shortcuts-browser.mjs');
    featureChecks = await checkWorkspaceShortcuts(send);
  }
  if (process.argv.includes('--check-q261220-3') || process.argv.includes('--check-q261220-3-admin')) {
    const { checkGeneralTickets } = await import('./general-tickets-browser.mjs');
    featureChecks = await checkGeneralTickets(send, process.argv.includes('--check-q261220-3-admin'));
  }
  if (process.argv.includes('--check-q261221-1')) {
    const { checkQ261221 } = await import('./workspace-261221-browser.mjs');
    featureChecks = await checkQ261221(send);
  }
  if (process.argv.includes('--check-composer-controls')) {
    const { checkComposerControls } = await import('./workspace-261221-browser.mjs');
    featureChecks = { ...featureChecks, composer: await checkComposerControls(send) };
  }
  if (process.argv.includes('--check-upload-batch-settlement')) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const until = async (read, message) => {
        const deadline = performance.now() + 6500;
        while (performance.now() < deadline) {
          const result = await read();
          if (result) return result;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw Error(message);
      };
      const state = () => fetch('/api/fixture/upload-batch').then(r => r.json());
      const input = document.querySelector('.files input[type=file]');
      const files = new DataTransfer();
      for (const name of ['one.txt','first.exe','bad-signature.png','second.exe','two.txt']) {
        files.items.add(new File(['example'], name, { type: name.endsWith('.png') ? 'image/png' : 'text/plain' }));
      }
      input.files = files.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      const beforeRetry = await until(async () => {
        const current = await state();
        return current.completed.length === 2 && current.rejected.length === 3 && current.endRequests === 2 && current.frozen === 0 && current;
      }, '混合成功和拒绝的上传批次未结算');
      const rows = [...document.querySelectorAll('.upload-result')];
      const allowedFinished = rows.filter(row => [...row.querySelectorAll('button')].some(btn => btn.textContent.trim() === '提示词')).length === 2;
      const rejected = rows.filter(row => row.textContent.includes('文件类型禁止上传'));
      if (rejected.length !== 3 || !allowedFinished) throw Error('分文件上传结果不正确');
      const button = [...rejected.find(row => row.textContent.includes('first.exe')).querySelectorAll('button')].find(btn => btn.textContent.trim() === '重试上传');
      button.click();
      const afterRetry = await until(async () => {
        const current = await state();
        return current.rejected.length === 4 && current;
      }, '拒绝文件无法独立重试');
      const latest = afterRetry.rejected.at(-1);
      const prior = beforeRetry.rejected.find(row => row.name === latest.name);
      if (!prior || latest.id === prior.id || latest.task || afterRetry.frozen !== 0) throw Error('重试复用了已结算批次');
      return { allowedFinished, rejected: rejected.length, endRequests: beforeRetry.endRequests, frozen: beforeRetry.frozen, independentRetry: true };
    })()` });
    if (exceptionDetails || !result.value) throw Error(exceptionDetails?.exception?.description || '上传批次验收失败');
    featureChecks = result.value;
  }
  if (process.argv.includes('--check-managed-admin-reads')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const sleep = () => new Promise(resolve => setTimeout(resolve, 35));
      const until = async (read, message) => {
        const deadline = performance.now() + 3000;
        while (performance.now() < deadline) { if (read()) return; await sleep(); }
        throw Error(message);
      };
      const pane = document.querySelector('#pane-users');
      const has = value => pane.textContent.includes(value);
      document.querySelector('#tab-users').click();
      await until(() => has('正在加载 Linux 客户'), '首次加载显示为空列表');
      await until(() => has('managed-fixture-2'), '首次 503 后没有自动恢复');
      [...pane.querySelectorAll('button')].find(button => button.textContent.trim() === '刷新').click();
      await until(() => has('managed-fixture-3'), '刷新等待了 Web 账号或 Codex 状态接口');
      const reads = await (await fetch('/api/fixture/managed-admin-reads')).json();
      document.querySelector('#tab-milk').click();
      document.querySelector('#tab-users').click();
      await until(() => has('managed-fixture-4'), '切回时没有重新获取列表');
      return { independent: reads.accounts === 1 && !reads.accountsReturned, refreshedList: true, revisit: true };
    })()` });
    featureChecks = result.result.value;
    if (result.exceptionDetails || !featureChecks || !Object.values(featureChecks).every(Boolean))
      throw Error('Managed Linux reads: ' + (result.exceptionDetails?.exception?.description || JSON.stringify(featureChecks)));
  }
  if (process.argv.includes('--check-admin-history')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const until = async (read, detail) => {
        const deadline = performance.now() + 5000;
        while (performance.now() < deadline) {
          if (read()) return;
          await new Promise(resolve => setTimeout(resolve, 35));
        }
        throw Error(detail);
      };
      const pane = name => document.querySelector('#pane-' + name);
      const rawData = () => fetch('/api/fixture/admin-history').then(response => response.json());
      document.querySelector('#tab-milk').click();
      await until(() => pane('milk').textContent.includes('fixture-milk-1'), '奶粉记录第一次 503 后没有恢复');
      const milkFirstRetry = (await rawData()).milk === 2 && !pane('milk').querySelector('.el-alert');
      pane('milk').querySelector('.btn-next').click();
      await until(() => pane('milk').textContent.includes('fixture-milk-2'), '第二页奶粉记录未显示');
      const milkNextPage = (await rawData()).milk === 3;
      document.querySelector('#tab-activity').click();
      await until(() => pane('activity').textContent.includes('fixture-activity'), '客户审计第一次 503 后没有恢复');
      const activityFirstRetry = (await rawData()).activity === 2 && !pane('activity').querySelector('.el-alert');
      const refresh = () => [...pane('activity').querySelectorAll('button')].find(button => button.textContent.trim() === '刷新').click();
      await fetch('/api/fixture/admin-history?block=1');
      refresh();
      await until(() => pane('activity').querySelector('.el-alert')?.textContent.includes('HTTP 503'), '持续失败未显示状态');
      const savedActivityRemains = pane('activity').textContent.includes('fixture-activity') && (await rawData()).activity === 4;
      await fetch('/api/fixture/admin-history?block=0');
      refresh();
      await until(() => !pane('activity').querySelector('.el-alert') && !pane('activity').querySelector('.is-loading'), '刷新恢复后失败提示仍存在');
      return { milkFirstRetry, milkNextPage, activityFirstRetry, savedActivityRemains, clearedFailure: (await rawData()).activity === 5 };
    })()` });
    featureChecks = result.result.value;
    if (result.exceptionDetails || Object.keys(featureChecks ?? {}).length !== 5 || !Object.values(featureChecks).every(Boolean))
      throw Error('Admin history: ' + (result.exceptionDetails?.exception?.description || JSON.stringify(featureChecks)));
  }
  if (process.argv.includes('--check-slow-backup')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const tab = [...document.querySelectorAll('[role=tab]')].find(tab => tab.textContent.trim() === '备份与还原');
      if (!tab) throw Error('备份选项卡未加载');
      tab.click();
      const until = async (selector, text) => {
        const deadline = performance.now() + 8000;
        while (performance.now() < deadline) {
          if (document.querySelector(selector)?.textContent.includes(text)) return true;
          await new Promise(resolve => setTimeout(resolve, 80));
        }
        return false;
      };
      const firstSlowResponseRendered = await until('.backup-progress', '示例文件 1');
      const secondSlowResponseRendered = await until('.backup-panel .el-table', '示例备份清单');
      const possibleOverlap = await (await fetch('/api/fixture/backup-reads')).json();
      return { firstSlowResponseRendered, secondSlowResponseRendered, noOverlappingPolls: possibleOverlap.peak === 1 };
    })()` });
    featureChecks = result.result.value;
    if (!featureChecks || !Object.values(featureChecks).every(Boolean)) throw Error('Slow backup polling: ' + (result.exceptionDetails?.exception?.description || JSON.stringify(featureChecks)));
  }
  const composerVariant = process.argv.find(arg => arg.startsWith('--check-composer='))?.split('=')[1];
  if (composerVariant && composerVariant !== 'admin-touch') {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const variant = ${JSON.stringify(composerVariant)};
      const viewportWidth = ${width};
      const query = selector => document.querySelector(selector);
      const visible = element => !!element?.getClientRects().length;
      const until = async (check, label) => {
        for (let i = 0; i < 100; i++) {
          const value = check();
          if (value) return value;
          await new Promise(resolve => setTimeout(resolve, 40));
        }
        throw Error(label);
      };
      const composer = await until(() => query('.composer'), 'composer');
      const submit = composer.querySelector('button[type=submit]');
      const menu = composer.querySelector('.composer-library-toggle');
      const direct = [...composer.querySelectorAll('.composer-attachments-tools > .composer-prompts')];
      const nav = query('.mobile-tabs');
      if (variant === 'desktop') return {
        desktopButtons: direct.length === 2 && direct.every(visible), desktopMenuHidden: !visible(menu), desktopTabsHidden: !visible(nav),
      };
      const busy = variant !== 'idle';
      const fileInMenu = variant === 'busy-menu';
      await until(() => submit.textContent.trim() === (busy ? '排队发送' : '发送'), 'expected send state');
      composer.scrollIntoView({ block: 'end' });
      const file = composer.querySelector('.composer-add-file');
      const controls = [...composer.querySelectorAll('.composer-turn-controls button')];
      const buttons = [menu, ...(fileInMenu ? [] : [file]), ...controls, submit];
      const tabs = [...nav.querySelectorAll('button')];
      const navRect = nav.getBoundingClientRect();
      const row = buttons.map(element => element.getBoundingClientRect());
      const sendRect = row.at(-1);
      const rect = composer.getBoundingClientRect();
      const style = getComputedStyle(composer);
      const bottom = rect.bottom - parseFloat(style.paddingBottom) - parseFloat(style.borderBottomWidth);
      const left = rect.left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth);
      const layout = {
        oneBottomRow: row.every(bounds => Math.abs(bounds.bottom - bottom) <= 1),
        leftMenu: Math.abs(row[0].left - left) <= 1 && (fileInMenu || row[1].left - row[0].right <= 8),
        containsButtons: buttons.every(visible) && row.every((bounds, index) =>
          bounds.left >= (row[index - 1]?.right ?? rect.left) && bounds.right <= rect.right),
        fileLocation: fileInMenu === !visible(file),
        sendLabelAndWidth: busy ? controls.map(button => button.textContent.trim()).join(',') === '停止,插队发送'
          : controls.length === 0 && submit.textContent.trim() === '发送' && sendRect.width <= 52,
        optionsAboveEditor: composer.querySelector('.composer-options').getBoundingClientRect().bottom <= composer.querySelector('textarea').getBoundingClientRect().top,
        noHorizontalOverflow: document.documentElement.scrollWidth <= innerWidth,
        directButtonsHidden: direct.length === 2 && direct.every(element => !visible(element)),
        bottomTabOrder: tabs.map(tab => tab.textContent.trim()).join(',') === '列表,会话,文件',
        allTabsFitViewport: Math.abs(navRect.left) <= 1 && Math.abs(navRect.right - viewportWidth) <= 1 &&
          tabs.every(tab => tab.getBoundingClientRect().right <= viewportWidth + 1),
        thinFixedTabs: getComputedStyle(nav).position === 'fixed' && Math.abs(navRect.height - 52.8) <= 0.1 &&
          Math.abs(navRect.bottom - innerHeight) <= 1,
        composerGapHalved: Math.abs(navRect.top - rect.bottom - 10) <= 0.1,
      };
      const editor = composer.querySelector('textarea');
      const initialEditorHeight = editor.getBoundingClientRect().height;
      const initialScrollHeight = document.documentElement.scrollHeight;
      const setDraft = text => {
        editor.value = text;
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setDraft(Array.from({ length: 120 }, (_, index) => '长文本示例 ' + index).join(String.fromCharCode(10)));
      await until(() => editor.getBoundingClientRect().height > initialEditorHeight, 'draft editor grows');
      const expandedHeight = editor.getBoundingClientRect().height;
      editor.scrollTop = editor.scrollHeight;
      layout.editorHeightCap = expandedHeight >= initialEditorHeight * 1.5 && expandedHeight <= initialEditorHeight * 1.6 + 1;
      layout.longDraftScrollsInside = editor.scrollTop > 0 && document.documentElement.scrollHeight <= initialScrollHeight + 1;
      layout.sendStaysPut = Math.abs(submit.getBoundingClientRect().bottom - sendRect.bottom) <= 1;
      setDraft('');
      await until(() => Math.abs(editor.getBoundingClientRect().height - initialEditorHeight) <= 1, 'draft editor shrinks');
      const input = composer.querySelector('.composer-attachments-tools input[type=file]');
      let fileRequested = false;
      input.addEventListener('click', event => { event.preventDefault(); fileRequested = true; }, { once: true });
      const openMenu = async () => {
        menu.click();
        return until(() => visible(query('.composer-library-popup')) && query('.composer-library-popup'), 'composer library opened');
      };
      if (fileInMenu) {
        const popup = await openMenu();
        const item = popup.querySelector('.composer-file-menu-item');
        if (!visible(item)) throw Error('missing file action from compact menu');
        item.click();
        await until(() => !visible(query('.composer-library-popup')), 'file menu closed');
      } else file.click();
      for (const [name, selector] of [['提示词', '.snippet-list'], ['规则', '.rules-page']]) {
        const popup = await openMenu();
        if (visible(popup.querySelector('.composer-file-menu-item')) !== fileInMenu) throw Error('incorrect file action visibility');
        const option = [...popup.querySelectorAll('[role=menuitem]')].find(element => element.textContent.trim() === name);
        await until(() => {
          const { x, y, width, height } = option.getBoundingClientRect();
          return option.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }, name + ' menu item');
        option.click();
        const dialogContent = await until(() => visible(query(selector)) && query(selector), name + ' dialog');
        dialogContent.closest('.el-dialog').querySelector('.el-dialog__headerbtn').click();
        await until(() => !visible(query(selector)), name + ' closed');
      }
      for (const [id, selector] of [['sessions', '.session-list'], ['files', '.files'], ['conversation', '.conversation']]) {
        const tab = tabs.find(button => button.dataset.tab === id);
        tab.click();
        await until(() => {
          const shown = [...document.querySelectorAll('.workspace > .panel')].filter(panel => visible(panel) && !panel.inert);
          return tab.getAttribute('aria-current') === 'page' && shown.length === 1 && shown[0].matches(selector);
        }, id + ' tab panel');
      }
      composer.scrollIntoView({ block: 'end' });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const painted = tabs.every(tab => {
        const { x, y, width, height } = tab.getBoundingClientRect();
        return tab.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      });
      const viewport = window.visualViewport;
      const tabsClickableAtBottom = painted && Math.abs(nav.getBoundingClientRect().bottom - viewport.offsetTop - viewport.height) <= 1;
      return {
        ...layout, bothDialogs: true, fileRequested, allTabsSwitch: query('.composer') === composer,
        tabsClickableAtBottom,
        ...(tabsClickableAtBottom ? {} : { debugTabs: JSON.stringify({
          window: [innerWidth, innerHeight], viewport: [viewport.offsetTop, viewport.width, viewport.height, viewport.scale],
          nav: [nav.getBoundingClientRect().top, nav.getBoundingClientRect().bottom], scrollY,
          overflow: [...document.querySelectorAll('#app *')].map(element => [element, element.getBoundingClientRect().right])
            .filter(([, right]) => right > viewportWidth + 1).slice(0, 8).map(([element, right]) => [element.className, right]),
        }) }),
      };
    })()` });
    featureChecks = result.result.value;
    if (!featureChecks || !Object.values(featureChecks).every(Boolean)) throw Error('Composer check: ' + JSON.stringify(featureChecks || result.exceptionDetails));
  }
  if (composerVariant === 'busy-inline' || composerVariant === 'admin-touch') {
    const client = composerVariant !== 'admin-touch';
    const touch = await send('Runtime.evaluate', { returnByValue: true, expression: `(() => {
      const target = document.querySelector(${JSON.stringify(client ? '.conversation-history' : '.app-header')});
      const finger = identifier => new Touch({ identifier, target });
      const dispatch = (type, touches) => target.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches }));
      const gestures = ['gesturestart', 'gesturechange'].every(type =>
        target.dispatchEvent(new Event(type, { bubbles: true, cancelable: true })) === ${!client});
      return {
        coarsePointer: matchMedia('(any-pointer: coarse)').matches,
        surfaceScoped: document.documentElement.classList.contains('client-touch-surface') === ${client},
        singleFingerAllowed: dispatch('touchmove', [finger(1)]),
        multiTouchScoped: dispatch('touchmove', [finger(1), finger(2)]) === ${!client},
        safariGestureScoped: gestures,
      };
    })()` });
    const before = (await send('Page.getLayoutMetrics')).cssVisualViewport.scale;
    const center = Math.round(width / 2);
    const fingers = distance => [
      { id: 1, x: center - distance, y: 175 }, { id: 2, x: center + distance, y: 175 },
    ];
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(30) });
    for (const distance of [45, 60, 75, 90, 105]) {
      await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(distance) });
      await wait(20);
    }
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await wait(100);
    const after = (await send('Page.getLayoutMetrics')).cssVisualViewport.scale;
    featureChecks = { ...featureChecks, ...touch.result.value, nativePinchScoped: client ? Math.abs(after - before) < 0.01 : after > before + 0.1 };
    if (!touch.result.value || !Object.values(featureChecks).every(Boolean)) throw Error('Touch check: ' + JSON.stringify({ featureChecks, before, after }));
    if (!client) await send('Emulation.resetPageScaleFactor');
  }
  if (process.argv.includes('--check-rule-choice')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const q = selector => document.querySelector(selector);
      const until = async (check, description) => {
        for (let i = 0; i < 160; i++) {
          const value = check();
          if (value) return value;
          await new Promise(resolve => setTimeout(resolve, 35));
        }
        throw Error(description);
      };
      (await until(() => q('button[aria-label=设置]'), 'settings button')).click();
      (await until(() => [...document.querySelectorAll('.client-settings button')].find(node => node.textContent.trim() === '规则'), 'rule management')).click();
      const rule = (version, option) => q('.rules-page input[aria-label="path-base-on-CODEX_UPLOAD ' + version + '.md 用户级' + option + '"]');
      const saved = version => JSON.parse(q('.rules-page pre')?.textContent || '{}').user?.rules.find(row => row.file.endsWith(' ' + version + '.md'));
      await until(() => rule('v2', '全文注入')?.checked && !rule('v2', '全文注入')?.disabled, 'inactive v2 saved injection can be cleared');
      rule('v2', '全文注入').click();
      await until(() => saved('v2')?.injectContent === false && !saved('v2')?.enabled && !rule('v2', '全文注入')?.disabled, 'clearing v2 injection keeps it inactive');
      rule('v3', '全文注入').click();
      await until(() => rule('v3', '全文注入')?.checked && !rule('v3', '全文注入')?.disabled && q('.rules-page ol')?.textContent.includes('v3.md · 用户级 · 全文注入'), 'v3 can use full injection');
      rule('v3', '全文注入').click();
      await until(() => rule('v3', '全文注入')?.checked === false && !rule('v3', '全文注入')?.disabled && q('.rules-page ol')?.textContent.includes('v3.md · 用户级 · 路径引用'), 'v3 can return to path reference');
      return { v2EditableWhileDisabled: true, v3EditableInBothModes: true };
    })()` });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    featureChecks = result.result.value;
  }
  if (process.argv.includes('--check-q210')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const q = selector => document.querySelector(selector);
      const button = (selector, text) => [...document.querySelectorAll(selector)].find(node => node.textContent.trim() === text);
      const until = async (check, description) => {
        for (let i = 0; i < 120; i++) {
          const value = check();
          if (value) return value;
          await new Promise(resolve => setTimeout(resolve, 35));
        }
        throw Error(description);
      };
      await until(() => q('.session.active') && q('.composer-speed'), 'selected conversation and fast mode');
      const narrow = innerWidth <= 900;
      const title = q('.conversation-title');
      const correctTitle = title?.innerText.includes(q('.session.active strong').innerText) &&
        getComputedStyle(title).display !== 'none';
      const speed = q('.composer-speed');
      speed.click();
      await until(() => speed.getAttribute('aria-pressed') === 'true', 'fast toggle');
      await until(() => q('.message.user') && /查看附件|会话进度样本/.test(q('.message.user').textContent), 'history loaded');
      const editor = q('.composer-editor textarea');
      editor.focus();
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      await until(() => /^(查看附件|会话进度样本)$/.test(editor.value), 'recall sent input');
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await until(() => !editor.value, 'leave recall');
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } });
      const copy = q('[data-code-action=copy]');
      copy.click();
      await until(() => copy.textContent === '✓', 'clipboard confirmation');
      await until(() => copy.textContent === '⧉', 'clipboard restore');
      const fileTab = q('[data-tab=files]');
      if (narrow) fileTab.click();
      const file = await until(() => button('.file-name', 'README.md'), 'file entry');
      file.click();
      await until(() => q('.upload-file-preview .preview-text')?.textContent.includes('预览样本'), 'shared file preview');
      const neighboring = q('.upload-file-preview button[aria-label="上一个文件"]')?.disabled ? 'ArrowRight' : 'ArrowLeft';
      window.dispatchEvent(new KeyboardEvent('keydown', { key: neighboring }));
      await until(() => q('.upload-file-preview .preview-text')?.textContent.includes('相邻文件'), 'keyboard preview navigation');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: neighboring === 'ArrowRight' ? 'ArrowLeft' : 'ArrowRight' }));
      await until(() => q('.upload-file-preview .preview-text')?.textContent.includes('预览样本'), 'preview navigation returns');
      button('.upload-file-preview button', '编辑').click();
      await until(() => q('.file-code-editor .cm-editor'), 'CodeMirror editor mounted');
      button('.upload-file-preview button', '深色主题').click();
      await until(() => button('.upload-file-preview button', '浅色主题'), 'theme toggled');
      q('.upload-file-preview .el-dialog__headerbtn').click();
      await until(() => !q('.upload-file-preview'), 'file preview closed');
      button('.file-main-tabs button', '回收站').click();
      await until(() => button('.file-main-tabs button[aria-pressed=true]', '回收站'), 'recycle bin inline tab');
      button('.file-main-tabs button', '子代理').click();
      const child = await until(() => button('button.agent-tab', '✦Araq') || q('button.agent-tab'), 'child agent listed');
      child.click();
      const operation = await until(() => q('.files .codex-progress summary'), 'child created file step');
      operation.click();
      await until(() => operation.parentElement.open && operation.parentElement.textContent.includes('notes.md'), 'expand native file details');
      q('button[aria-label=设置]').click();
      await until(() => q('.client-settings')?.textContent.includes('fixture@example.test'), 'account identity rendered');
      await until(() => q('.client-settings')?.textContent.includes('2.5 MB / 总容量 512 MB'), 'per-environment used and total capacity');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await until(() => getComputedStyle(q('.settings-overlay')).display === 'none' && q('.session.active'), 'Escape preserves workbench');
      q('button[aria-label=设置]').click();
      const progress = await until(() => {
        const values = [...document.querySelectorAll('.client-settings progress')].map(bar => bar.value);
        return values.length === 2 && values;
      }, 'both quota windows loaded');
      button('.client-settings button', 'TOTP 两步验证码绑定').click();
      await until(() => q('img[alt="TOTP 绑定二维码"]')?.getAttribute('src')?.startsWith('data:image/png'), 'TOTP QR generated');
      const totp = q('img[alt="TOTP 绑定二维码"]').closest('.el-dialog');
      totp.querySelector('.el-dialog__headerbtn').click();
      await until(() => !q('img[alt="TOTP 绑定二维码"]'), 'TOTP dialog closed');
      button('.client-settings button', '规则管理').click();
      await until(() => q('.rules-page'), 'existing rule library shown');
      q('.rules-page').closest('.el-dialog').querySelector('.el-dialog__headerbtn').click();
      await until(() => !q('.rules-page'), 'rule library closed');
      button('.client-settings button', '解绑Codex账号').click();
      await until(() => button('.el-message-box button', '解绑 Codex'), 'logout confirmation');
      button('.el-message-box button', '解绑 Codex').click();
      await until(() => q('.client-settings')?.textContent.includes('已解绑 Codex'), 'logged out Codex');
      const hiddenAfterLogout = ![...document.querySelectorAll('.client-settings h2')].some(node => ['Codex 账号', 'Codex 额度', '额度重置卡'].some(title => node.innerText.startsWith(title)));
      const header = q('.app-header');
      for (let i = 0; i < 5; i++) header.click();
      await until(() => q('.client-screensaver img'), 'screensaver opened');
      q('.client-screensaver').click();
      await until(() => !q('.client-screensaver'), 'screensaver closed');
      return { correctTitle, fastToggle: true, copyRestored: true, editorOpened: true, quota: progress.join(',') === '68,81', totpQR: true,
        hiddenAfterLogout, rulesReused: true, screensaverClosed: true, recalledInput: true, previewKeys: true, inlineTrash: true, childOperations: true, storageCapacity: true };
    })()` });
    featureChecks = result.result.value;
    if (result.exceptionDetails || Object.keys(featureChecks ?? {}).length !== 14 || !Object.values(featureChecks).every(Boolean))
      throw Error('Q-261210/11 browser checks: ' + (result.exceptionDetails?.exception?.description ?? JSON.stringify(featureChecks)));
  }
  if (process.argv.includes('--check-swipe')) {
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value;
    };
    const baselineTrack = process.argv.includes('--profile-swipe-baseline');
    const profileSwipe = baselineTrack || process.argv.includes('--profile-swipe');
    if (baselineTrack) await evaluate(`(() => {
      const style = document.createElement('style');
      style.textContent = '.workspace { translate: none; will-change: auto; inset-inline-start: var(--mobile-page-offset, 0%); }';
      document.head.append(style);
    })()`);
    await evaluate(`(() => {
      const scroll = document.querySelector('.session-list .side-scroll');
      const extra = document.createElement('div');
      extra.style.height = '1800px';
      scroll.append(extra);
      const editor = document.querySelector('.composer textarea');
      editor.value = '横滑保留的草稿';
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      const code = document.querySelector('.message-code pre');
      code.querySelector('code').append(' '.repeat(2) + '横向代码样本'.repeat(150));
      document.querySelector('[data-tab=sessions]').click();
    })()`);
    const tabState = () => evaluate(`(() => {
      const track = document.querySelector('.workspace');
      const tabs = document.querySelector('.mobile-tabs');
      return {
        tab: tabs.querySelector('[aria-current=page]').dataset.tab,
        x: track.getBoundingClientRect().x, moving: !!track.style.transform,
        animating: track.getAnimations().some(animation => animation.playState === 'running'),
        bottom: tabs.getBoundingClientRect().bottom,
        inert: [...track.children].filter(panel => panel.inert).length,
        width: document.documentElement.scrollWidth,
      };
    })()`);
    const awaitTab = async (tab, index) => {
      for (let i = 0; i < 25; i++) {
        const state = await tabState();
        if (state.tab === tab && !state.moving && !state.animating && Math.abs(state.x + index * width) <= 1) return state;
        await wait(35);
      }
      throw Error('Tab did not settle: ' + JSON.stringify({ tab, state: await tabState() }));
    };
    const touch = (kind, x, y) => send('Input.dispatchTouchEvent', {
      type: 'touch' + kind, touchPoints: kind === 'End' || kind === 'Cancel' ? [] : [{ id: 11, x, y }],
    });
    const drag = async (x, y, deltas, space = 18) => {
      await touch('Start', x, y);
      const samples = [];
      for (const [dx, dy] of deltas) {
        await touch('Move', x + dx, y + dy);
        await wait(space);
        samples.push(await tabState());
      }
      return samples;
    };
    const initial = await awaitTab('sessions', 0);
    const heading = await evaluate("Math.round(document.querySelector('.session-list .panel-heading').getBoundingClientRect().y + 10)");
    const scrollArea = await evaluate("Math.round(document.querySelector('.session-list .side-scroll').getBoundingClientRect().top + 150)");
    await drag(120, scrollArea, [[1, -20], [2, -55], [2, -90]]);
    await touch('End');
    await wait(170);
    const scrolled = await evaluate("document.querySelector('.session-list .side-scroll').scrollTop");
    const stayed = await awaitTab('sessions', 0);
    const edge = await drag(100, heading, [[15, 0], [68, 0]]);
    await touch('End');
    await awaitTab('sessions', 0);
    const small = await drag(180, heading, [[-18, 1], [-37, 1]], 100);
    await touch('End');
    const rebound = await evaluate(`(() => {
      const motion = document.querySelector('.workspace').getAnimations()[0];
      return motion?.effect.getKeyframes().map(frame => new DOMMatrixReadOnly(frame.transform).m41) ?? [];
    })()`);
    await awaitTab('sessions', 0);
    await send('Performance.enable');
    const layouts = async () => (await send('Performance.getMetrics')).metrics.find(item => item.name === 'LayoutCount').value;
    if (profileSwipe) await send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline,cc', transferMode: 'ReturnAsStream' });
    const beforeDrag = await layouts();
    const samples = await drag(width - 60, heading, [[-24, 1], [-70, 2], [-125, 2], [-160, 3]]);
    await wait(80);
    const held = await tabState();
    const dragLayouts = (await layouts()) - beforeDrag;
    await touch('End');
    const conversation = await awaitTab('conversation', 1);
    const committedLayouts = (await layouts()) - beforeDrag;
    const render = {};
    if (profileSwipe) {
      const completed = new Promise(resolve => { traceComplete = resolve; });
      await send('Tracing.end');
      const handle = await completed;
      let trace = '';
      try {
        for (;;) {
          const chunk = await send('IO.read', { handle });
          trace += chunk.base64Encoded ? Buffer.from(chunk.data, 'base64').toString() : chunk.data;
          if (chunk.eof) break;
        }
      } finally { await send('IO.close', { handle }); }
      const traceEvents = JSON.parse(trace).traceEvents;
      for (const name of ['Paint', 'RasterTask', 'Layout']) {
        const events = traceEvents.filter(event => event.name === name && event.ph === 'X');
        render[name] = { count: events.length, ms: Math.round(events.reduce((value, event) => value + (event.dur || 0), 0) / 100) / 10 };
      }
    }
    console.log('SWIPE_PROFILE=' + JSON.stringify({ width, theme: await evaluate('document.documentElement.dataset.theme'),
      baselineTrack, dragLayouts, committedLayouts, render }));
    const code = await evaluate(`(async () => {
      const pre = document.querySelector('.message-code pre');
      const box = document.querySelector('.conversation-history');
      const initial = pre.getBoundingClientRect(), available = box.getBoundingClientRect();
      box.scrollTop += initial.top - available.top - Math.max(0, (available.height - initial.height) / 2);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const rect = pre.getBoundingClientRect();
      const history = box.getBoundingClientRect();
      const y = Math.round((Math.max(rect.top, history.top) + Math.min(rect.bottom, history.bottom)) / 2);
      const x = Math.round(rect.right - 25);
      return { y, x, scrollable: pre.scrollWidth > pre.clientWidth, hit: pre.contains(document.elementFromPoint(x, y)) };
    })()`);
    if (!code.hit || !code.scrollable) throw Error('Code scroller sample is not visible: ' + JSON.stringify(code));
    await drag(code.x, code.y, [[-22, 0], [-65, 1], [-100, 1]]);
    await touch('End');
    await awaitTab('conversation', 1);
    const codeScroll = await evaluate(`(async () => {
      const pre = document.querySelector('.message-code pre');
      for (let i = 0; i < 12 && !pre.scrollLeft; i++) await new Promise(resolve => setTimeout(resolve, 30));
      return pre.scrollLeft;
    })()`);
    await drag(width - 60, heading, [[-22, 1], [-80, 2], [-147, 2]]);
    await touch('End');
    await awaitTab('files', 2);
    await drag(65, heading, [[24, 1], [72, 1], [140, 1]]);
    await touch('End');
    await awaitTab('conversation', 1);
    const draft = await evaluate("document.querySelector('.composer textarea').value");
    await drag(64, heading, [[24, 2], [78, 3], [113, 3]]);
    await touch('Cancel');
    await awaitTab('conversation', 1);
    await drag(64, heading, [[25, 0], [78, 0], [145, 1]]);
    await touch('End');
    await awaitTab('sessions', 0);
    const scrollAfter = await evaluate("document.querySelector('.session-list .side-scroll').scrollTop");
    featureChecks = {
      scrollRetained: scrolled > 0 && scrollAfter >= scrolled,
      verticalDidNotNavigate: stayed.tab === 'sessions',
      followsEachMove: samples.every((state, i) => Math.abs(state.x + [24, 70, 125, 160][i]) <= 2 && state.tab === 'sessions'),
      holdsUnderFinger: Math.abs(held.x + 160) <= 2 && !held.animating,
      resistedEdge: edge[1].x > 0 && edge[1].x < 68,
      shortDragReturned: small[1].x < -20,
      reboundAnimation: rebound[0] < 0 && rebound[1] > 0 && rebound[2] === 0,
      fixedNavAndClippedTrack: samples.every(state => state.bottom === initial.bottom && state.width <= width && state.inert === 2),
      nextAndPrevious: conversation.tab === 'conversation',
      horizontallyScrollableCode: code.hit && code.scrollable && codeScroll > 0,
      draftRetained: draft === '横滑保留的草稿',
      cancelledGestureReturned: true,
    };
    if (!Object.values(featureChecks).every(Boolean)) throw Error('Swipe: ' + JSON.stringify({ featureChecks, samples, code, codeScroll, scrollAfter, scrolled, rebound }));
  }
  if (process.argv.includes('--check-send-order')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const query = selector => document.querySelector(selector);
      const until = async (condition, label) => {
        for (let i = 0; i < 140; i++) {
          const value = condition();
          if (value) return value;
          await new Promise(resolve => setTimeout(resolve, 40));
        }
        throw Error(label);
      };
      const editor = await until(() => query('.composer textarea'), 'composer');
      const submit = query('.composer button[type=submit]');
      const glowing = () => !!query('.composer-glow.tracing');
      const rows = text => [...document.querySelectorAll('article.message.user')].filter(row => row.textContent.includes(text));
      const count = text => rows(text).length;
      const dated = text => rows(text).some(row => row.querySelector('small')?.textContent.includes(' · '));
      let activeText;
      const sendText = async text => {
        activeText = text;
        editor.value = text;
        editor.dispatchEvent(new Event('input', { bubbles: true }));
        await until(() => !submit.disabled, 'submit enabled');
        submit.click();
        await until(glowing, 'glow while submitting');
      };
      const first = '实时回显先到';
      const second = '提交确认先到';
      const rejected = '拒绝这条消息';
      let overlap = false;
      const observer = new MutationObserver(() => {
        overlap ||= !!activeText && count(activeText) > 0 && (editor.value === activeText || glowing());
      });
      observer.observe(query('.workspace'), { subtree: true, childList: true, attributes: true, characterData: true });
      try {
        const legacy = '旧版本重复样本';
        await until(() => dated(legacy), 'stored legacy snapshot restored');
        const legacyReconciles = count(legacy) === 1;
        await sendText(first);
        await until(() => query('.conversation-working')?.textContent.includes('实时事件先到'), 'live response before receipt');
        const state = await (await fetch('/api/send-order')).json();
        const waiting = state.deliveredEarly && editor.value === first && glowing() && count(first) === 0;
        await fetch('/api/send-order', { method: 'POST' });
        await until(() => count(first) === 1, 'first message after receipt');
        const firstCleared = editor.value === '' && !glowing();
        await sendText(second);
        await until(() => count(second) === 1, 'second message from receipt without live echo');
        const secondCleared = editor.value === '' && !glowing();
        await until(() => dated(second), 'the newly sent message gained its persisted timestamp');
        await sendText(rejected);
        await until(() => !glowing(), 'stop glow after rejection');
        return { waiting, firstCleared, secondCleared, noOverlap: !overlap, legacyReconciles,
          noDuplicates: count(first) === 1 && count(second) === 1, rejectedPreservesDraft: editor.value === rejected && count(rejected) === 0 };
      } finally { observer.disconnect(); }
    })()` });
    featureChecks = result.result.value;
    if (!featureChecks || !Object.values(featureChecks).every(Boolean)) throw Error('Send order: ' + JSON.stringify(featureChecks ?? result.exceptionDetails));
    await send('Page.reload', { ignoreCache: true });
    await wait(250);
    const refreshed = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      for (let i = 0; i < 140; i++) {
        const rows = [...document.querySelectorAll('article.message.user')];
        const countDated = text => rows.filter(row => row.textContent.includes(text) && row.querySelector('small')?.textContent.includes(' · ')).length;
        if (countDated('提交确认先到')) {
          return ['旧版本重复样本', '实时回显先到', '提交确认先到'].every(text =>
            countDated(text) === 1 && rows.filter(row => row.textContent.includes(text)).length === 1);
        }
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      return false;
    })()` });
    featureChecks.reloadReconciles = refreshed.result.value === true;
    if (!featureChecks.reloadReconciles) throw Error('Stored messages were missing or duplicated after reload');
  }
  if (process.argv.includes('--check-q209-2')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const query = selector => document.querySelector(selector);
      const button = (selector, text) => [...document.querySelectorAll(selector)].find(item => item.textContent.trim() === text);
      const until = async (test, label) => { for (let i=0; i<70; i++) { const value = test(); if (value) return value; await new Promise(r => setTimeout(r, 50)); } throw Error(label); };
      const workspace = await until(() => query('.workspace'), 'workspace');
      const textarea = query('.composer textarea');
      textarea.value = '保留的合成草稿'; textarea.dispatchEvent(new Event('input', { bubbles: true }));
      query('.header-user [aria-label="设置"]').click();
      const settings = await until(() => query('.settings-overlay'), 'settings');
      const workbenchHeld = query('.workspace') === workspace && workspace.closest('[inert]') !== null;
      const newDownload = settings.querySelector('a[href="/desktop-download"]').target === '_blank';
      button('.settings-overlay button', '返回工作台').click();
      const backButtonHeld = query('.workspace') === workspace && textarea.value === '保留的合成草稿';
      query('.header-user [aria-label="设置"]').click();
      await until(() => query('.settings-overlay'), 'reopen settings');
      query('.brand-home').click();
      await until(() => !query('.settings-overlay'), 'close settings');
      const draftHeld = workspace === query('.workspace') && textarea === query('.composer textarea') && textarea.value === '保留的合成草稿';
      if (innerWidth <= 640) {
        query('.composer-library-toggle').click();
        (await until(() => {
          const item = button('.composer-library-popup [role=menuitem]', '规则');
          return item?.getClientRects().length && item;
        }, 'rules menu')).click();
      } else button('.composer button', '规则').click();
      const enable = await until(() => query('input[aria-label="synthetic.md 用户级启用"]'), 'rules');
      enable.click();
      const effective = !!await until(() => [...document.querySelectorAll('.rules-page li')].some(item => item.textContent.includes('synthetic.md · 用户级 · 路径引用')), 'rule enabled');
      const advice = !!await until(() => query('.rules-context')?.textContent.includes('previous.md'), 'rules context notice');
      button('.rules-context button', '继续当前会话').click();
      const jsonSummary = !!button('.rules-page summary', '查看 JSON 配置');
      const warningsDismiss = !!await until(() => !query('.rules-context'), 'context notice dismissed');
      query('.el-dialog__headerbtn').click();
      await until(() => !query('.rules-page'), 'close rules');
      query('.composer button[type=submit]').click();
      const immediateGlow = !!await until(() => query('.composer-glow.tracing'), 'send glow');
      await until(() => !query('.composer-glow.tracing') && textarea.value === '', 'accepted');
      const glowStopped = !query('.composer-glow.tracing');
      const mobile = innerWidth > 640 || query('.composer-options').getBoundingClientRect().bottom < textarea.getBoundingClientRect().top;
      const fileNames = () => [...document.querySelectorAll('.files .file-name')].map(item => item.textContent.trim());
      await until(() => fileNames().length > 1, 'file list');
      const grouping = query('.file-sort button');
      grouping.click();
      await until(() => fileNames()[0] === 'src', 'folders first');
      grouping.click();
      await until(() => fileNames().at(-1) === 'src', 'files first');
      grouping.click();
      const noGrouping = !!await until(() => grouping.title === '取消优先排列', 'normal file order');
      const thinSidebar = getComputedStyle(query('.files .side-scroll'), '::-webkit-scrollbar').width === '3px';
      const code = await until(() => query('.message-code pre'), 'code sample');
      const thinCode = getComputedStyle(code, '::-webkit-scrollbar').height === '3px';
      const attachment = await until(() => query('.conversation-history a[href*="sample.txt"]'), 'attachment link');
      const newAttachment = attachment.target === '_blank' && attachment.rel.includes('noopener');
      const progress = !!await until(() => query('.conversation-history .codex-progress')?.textContent.includes('可见输出样本'), 'intermediate progress');
      return {workbenchHeld,newDownload,backButtonHeld,draftHeld,effective,advice,jsonSummary,warningsDismiss,immediateGlow,glowStopped,mobile,noGrouping,thinSidebar,thinCode,newAttachment,progress};
    })()` });
    featureChecks = result.result.value;
    if (!featureChecks || !Object.values(featureChecks).every(Boolean)) throw Error('Q-261209-2 browser check: ' + JSON.stringify(featureChecks || result.exceptionDetails));
  }
  if (process.argv.includes('--check-q209-2-admin')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const find = (scope, text) => [...document.querySelectorAll(scope + ' button')].find(item => item.textContent.trim() === text);
      const until = async (check, label) => { for (let i=0; i<70; i++) { const value = check(); if (value) return value; await new Promise(r => setTimeout(r, 50)); } throw Error(label); };
      (await until(() => find('.accounts-table', '客户详情'), 'customer detail action')).click();
      const panel = await until(() => document.querySelector('.admin-panel .page-heading')?.closest('.admin-panel'), 'standalone customer page');
      const detail = panel.querySelector('h1')?.textContent === 'alice';
      const slots = panel.querySelector('input[aria-label="并行任务槽位：开发环境"]')?.value === '2';
      const quota = [...panel.querySelectorAll('.el-form-item')].some(item => item.textContent.includes('网盘配额') && item.querySelector('input')?.value === '512');
      const controls = !!find('.admin-panel', '调整奶粉') && !!find('.admin-panel', '修改 Web 密码') && !!panel.querySelector('input[type=datetime-local]');
      return {detail,slots,quota,controls};
    })()` });
    featureChecks = result.result.value;
    if (!featureChecks || !Object.values(featureChecks).every(Boolean)) throw Error('Q-261209-2 admin check: ' + JSON.stringify(featureChecks || result.exceptionDetails));
  }
  if (loginDesign || process.argv.includes('--check-q209-workspace') || process.argv.includes('--check-q209-product')) {
    const login = `
      const card = document.querySelector('.customer-card');
      return {design: card?.classList.contains('customer-card-split') === ${loginDesign === 'split'},
        form: !!card?.querySelector('input[type=password]') && card.querySelector('button[type=submit]')?.textContent === '登录',
        art: card?.querySelector('img')?.naturalWidth > 0 && card?.getBoundingClientRect().width < innerWidth};`;
    const product = `
      const images = [...document.querySelectorAll('.product-gallery img')];
      for (const image of images) image.loading = 'eager';
      await Promise.all(images.map(image => image.decode()));
      return {screenshots: images.length === 3 && images.every(image => image.naturalWidth >= 1200),
        download: !!document.querySelector('.product-copy a[href="/api/desktop/download?sha256=' + 'a'.repeat(64) + '"]'),
        build: document.querySelector('.product-build')?.textContent.includes('20261227.120000.002')};`;
    const workspace = `
      const filePanel = document.querySelector('.files');
      const controls = [...filePanel.querySelectorAll(':scope > h2, :scope > .toolbar, :scope > label, :scope > nav')];
      const positions = () => controls.map(item => item.getBoundingClientRect().top).join(',');
      const initialPositions = positions();
      const list = filePanel.querySelector('.side-scroll');
      list.scrollTop = 550;
      const initialFile = () => filePanel.querySelector('.file-name')?.textContent.trim();
      const defaultTime = initialFile() === '示例-00.md';
      const sort = filePanel.querySelectorAll('.file-sort button');
      sort[0].click(); await new Promise(resolve => setTimeout(resolve, 80));
      const nameDescending = initialFile() === '示例-34.md';
      sort[1].click(); await new Promise(resolve => setTimeout(resolve, 80));
      return {defaultTime, nameDescending, nameAscending: initialFile() === '示例-00.md',
        fixedControls: controls.length === 4 && list.scrollTop > 0 && positions() === initialPositions,
        fixedQuota: !!document.querySelector('.quota-widget') && !document.querySelector('.session-list .side-scroll .quota-widget'),
        lightHeader: getComputedStyle(document.querySelector('.client-header')).backgroundColor === 'rgb(226, 233, 247)',
        codeControls: document.querySelectorAll('[data-code-action]').length >= 2,
        messageCopy: document.querySelectorAll('.message-actions button').length >= 2};`;
    const source = loginDesign ? login : process.argv.includes('--check-q209-product') ? product : workspace;
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async()=>{${source}})()` });
    featureChecks = result.result.value;
    if (!featureChecks || !Object.values(featureChecks).every(Boolean)) throw Error('Q-261209-1 browser check: ' + JSON.stringify(featureChecks || result.exceptionDetails));
  }
  if (process.argv.includes('--check-file-prompts')) {
    await send('Page.bringToFront');
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await send('Browser.grantPermissions', { origin: new URL(url).origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async()=>{
      const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
      const buttonFor=(index)=>[...document.querySelectorAll('.files .file')][index].querySelector('[class="file-actions"]').querySelector('button:nth-child(2)');
      buttonFor(1).click();await wait(400);
      const options=[...document.querySelectorAll('.file-prompt-option')];
      const fileOptions=options.length>=4 && options.every(row=>row.textContent.includes('/home/demo/project/README.md'));
      options[1].querySelector('button').click();await wait(180);
      const copied=(await navigator.clipboard.readText())===options[1].querySelector('p').textContent;
      document.querySelector('.el-dialog__headerbtn').click();await wait(450);
      buttonFor(0).click();await wait(450);
      const directories=[...document.querySelectorAll('.file-prompt-option')];
      const directoryOptions=directories.length>=4 && directories.every(row=>row.textContent.includes('/home/demo/project/src/')) && directories.some(row=>row.textContent.includes('创建子目录'));
      const checks={fileOptions,copied,directoryOptions};document.documentElement.dataset.r01Checks=JSON.stringify(checks);return checks;
    })()` });
    featureChecks = result.result.value;
    if (!featureChecks?.fileOptions || !featureChecks?.copied || !featureChecks?.directoryOptions) throw Error('File prompt dialog regression: ' + (result.exceptionDetails?.exception?.description || JSON.stringify(featureChecks)));
  }
  if (process.argv.includes('--check-business-audit')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async()=>{
      const tab=[...document.querySelectorAll('[role=tab]')].find(item=>item.textContent.includes('操作审计'));
      tab.click();await new Promise(resolve=>setTimeout(resolve,450));
      const row=[...document.querySelectorAll('tr')].find(item=>item.textContent.includes('创建客户 Linux 环境'));
      const checks={group:!!row,steps:row?.querySelectorAll('.audit-step').length===2,status:row?.textContent.includes('成功')&&row?.textContent.includes('未执行')};
      document.documentElement.dataset.r01Checks=JSON.stringify(checks);return checks;
    })()` });
    featureChecks = result.result.value;
    if (!featureChecks?.group || !featureChecks?.steps || !featureChecks?.status) throw Error('Business audit UI regression: ' + JSON.stringify(featureChecks || result.exceptionDetails?.text));
  }
  if (process.argv.some(arg => ['--check-client-runtime', '--check-codex-signin', '--check-q261229-prompts'].includes(arg))) {
    await send('Page.bringToFront');
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await send('Browser.grantPermissions', { origin: new URL(url).origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    const waitFor = `const until=async(fn)=>{for(let i=0;i<80;i++){const value=fn();if(value)return value;await new Promise(r=>setTimeout(r,70));}throw Error('fixture element did not become ready');};
      const textButton=(selector,text)=>[...document.querySelectorAll(selector)].find(el=>el.getClientRects().length&&el.textContent.trim()===text);
      const set=(el,value)=>{el.value=value;el.dispatchEvent(new Event('input',{bubbles:true}));};`;
    const prompts = `
      if (innerWidth < 640) document.querySelector('[data-tab=conversation]')?.click();
      const promptTrigger=await until(()=>textButton('.composer-attachments-tools button','提示词') ||
        [...document.querySelectorAll('.composer-library-toggle')].find(button=>button.getClientRects().length));
      promptTrigger.click();
      if(promptTrigger.classList.contains('composer-library-toggle')) (await until(()=>textButton('.composer-library-popup [role=menuitem]','提示词'))).click();
      (await until(()=>document.querySelector('.snippet-row button[aria-label="复制提示词"]'))).click();
      const copyWorks=await until(()=>document.querySelector('.el-dialog .row-result')?.textContent==='已复制');
      const clipboard=(await navigator.clipboard.readText()).includes('codex/upload');
      (await until(()=>document.querySelector('button[aria-label="新增提示词"]'))).click();
      const input=await until(()=>document.querySelector('textarea[aria-label="常用提示词内容"]'));
      set(input,'浏览器常用提示词'+'X'.repeat(7800));
      (await until(()=>{const button=textButton('.snippet-editor button','保存');return button&&!button.disabled&&button;})).click();
      const row=await until(()=>[...document.querySelectorAll('.snippet-row')].find(el=>el.textContent.includes('浏览器常用提示词')));
      const editable=!!row.querySelector('button[aria-label="编辑提示词"]');
      const list=row.closest('.snippet-list'), preview=row.querySelector('.snippet-preview');
      const listEdge=list.getBoundingClientRect().right;
      const fits=list.scrollWidth<=list.clientWidth+1 && preview.scrollWidth>preview.clientWidth &&
        [...row.querySelectorAll('button')].every(button=>button.getBoundingClientRect().right<=listEdge);
      row.querySelector('button[aria-label="删除提示词"]').click();
      (await until(()=>textButton('.el-message-box__btns button','取消'))).click();
      const kept=await until(()=>row.isConnected && !document.querySelector('.el-message-box') && !row.querySelector('button[aria-label="删除提示词"]').disabled);
      row.querySelector('button[aria-label="删除提示词"]').click();
      (await until(()=>textButton('.el-message-box__btns button','删除'))).click();
      const deleted=await until(()=>![...document.querySelectorAll('.snippet-row')].some(el=>el.textContent.includes('浏览器常用提示词')));
    `;
    const interactive = `
      const compose=await until(()=>document.querySelector('.composer textarea'));
      set(compose,'开发环境草稿');
      const choose=async(label)=>{
        (await until(()=>document.querySelector('.environment-switch .el-select__wrapper'))).click();
        const option=await until(()=>textButton('.el-select-dropdown__item',label)); option.click();
      };
      await choose('复核环境');
      const other=await until(()=>document.querySelector('.composer textarea'));
      let isolatedDraft=other.value==='';
      const isolatedFiles=!!(await until(()=>textButton('.file-name','复核材料.md')))&&!textButton('.file-name','README.md');
      set(other,'复核环境草稿');
      await choose('开发环境');
      const restoredDraft=await until(()=>document.querySelector('.composer textarea')?.value==='开发环境草稿');
      (await until(()=>textButton('.file-name','src'))).click();
      const path=await until(()=>document.querySelector('.breadcrumb button[aria-current]')?.textContent==='src');
      const [root,slash]=document.querySelector('.breadcrumb').children;
      const compactPath=path&&slash.getBoundingClientRect().left-root.getBoundingClientRect().right<=6;
      ${prompts}
      return {isolatedDraft,isolatedFiles,restoredDraft,compactPath,copyWorks,clipboard,editable,deleted,fits,kept};
    `;
    const auth = `
      const buttons=await until(()=>document.querySelector('.codex-signin input[type=radio]')&&[...document.querySelectorAll('.codex-signin label')]);
      const options=buttons.length===3;
      const notice=document.querySelector('.codex-signin').textContent.includes('安全');
      const concealed=()=>!document.querySelector('.workspace, .mobile-tabs, .session-list, .conversation-history, .files');
      const loginOnly=concealed();
      (await until(()=>textButton('.codex-signin button','获取设备码'))).click();
      const code=await until(()=>document.querySelector('.device-code')?.textContent==='FIXTURE-ONLY');
      const pendingLoginOnly=concealed();
      const verificationLink=document.querySelector('.codex-signin a')?.hostname==='auth.openai.com';
      (await until(()=>textButton('.codex-signin button','取消登录'))).click();
      const canceled=await until(()=>!document.querySelector('.device-code')&&document.querySelector('.codex-signin input[type=radio]'));
      const noWorkbenchRequests=(await fetch('/api/fixture-state').then(res=>res.json())).workbenchRequests===0;
      return {options,notice,code,verificationLink,canceled:!!canceled,loginOnly,pendingLoginOnly,noWorkbenchRequests};
    `;
    const workflow = process.argv.includes('--check-q261229-prompts') ? prompts + 'return {copyWorks,clipboard,editable,deleted,fits,kept};' :
      process.argv.includes('--check-client-runtime') ? interactive : auth;
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true,
      expression: '(async()=>{' + waitFor + workflow + '})()' });
    featureChecks = result.result.value;
    if (result.exceptionDetails || !Object.keys(featureChecks ?? {}).length || !Object.values(featureChecks).every(Boolean))
      throw Error('Client workflow regression: ' + (result.exceptionDetails?.exception?.description || JSON.stringify(featureChecks)));
  }
  if (process.argv.includes('--check-admin-terminal')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async()=>{
      const until=async(fn)=>{for(let i=0;i<80;i++){const value=fn();if(value)return value;await new Promise(r=>setTimeout(r,70));}throw Error('admin terminal fixture did not become ready');};
      [...document.querySelectorAll('[role=tab]')].find(tab=>tab.textContent.includes('受管 Linux 客户')).click();
      (await until(()=>document.querySelector('button[aria-label="打开客户终端"]'))).click();
      await until(()=>document.querySelector('.admin-terminal .xterm-screen'));
      return {terminalVisible:true, intendedCustomer:document.querySelector('.el-dialog__title')?.textContent.includes('codex-user-fixture')};
    })()` });
    featureChecks = result.result.value;
    if (!featureChecks?.intendedCustomer) throw Error('Admin terminal UI regression: ' + (result.exceptionDetails?.exception?.description || JSON.stringify(featureChecks)));
  }
  if (process.argv.includes('--check-q2-client') || process.argv.includes('--check-q2-admin')) {
    const shared = `
      const until = async (find) => { for (let i=0;i<80;i++) { const value=find(); if (value) return value; await new Promise(r=>setTimeout(r,60)); } throw Error('Q2 UI did not settle'); };
      const clickText = (selector, text) => [...document.querySelectorAll(selector)].find(node => node.textContent.trim() === text);
    `;
    const client = `
      (await until(()=>document.querySelector('.quota-badge'))).click();
      const opened=!!await until(()=>document.querySelector('.quota-detail'));
      document.querySelector('h2').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
      await until(()=>!document.querySelector('.quota-detail'));
      const outsideCloses=opened;
      const alert=await until(()=>document.querySelector('.conversation .el-alert'));
      const liveWithHistoryError=!!await until(()=>document.querySelector('.codex-progress')?.textContent.includes('公开进展') && document.querySelector('.conversation-history')?.textContent.includes('实时正文'));
      alert.querySelector('.el-alert__close-btn').click();
      await new Promise(r=>setTimeout(r,2300));
      const doesNotRepeat=!document.querySelector('.conversation .el-alert') && !document.querySelector('.composer .el-alert');
      const older = [...document.querySelectorAll('.session-wrap')].find(el=>el.textContent.includes('检查文件上传'));
      [...older.querySelectorAll('button')].find(el=>el.textContent.trim()==='删除').click();
      (await until(()=>clickText('.el-message-box button','永久删除'))).click();
      (await until(()=>clickText('.el-message-box button','仅从列表移除'))).click();
      await until(()=>!document.querySelector('.session-list').textContent.includes('检查文件上传'));
      return {outsideCloses,liveWithHistoryError,doesNotRepeat,hideAcknowledged:document.querySelector('.session-list').textContent.includes('原始记录保留')};
    `;
    const admin = `
      (await until(()=>clickText('[role=tab]','Web 客户审计'))).click();
      const activity=!!await until(()=>[...document.querySelectorAll('tr')].find(d=>d.textContent.includes('客户-1')&&d.textContent.includes('提问')));
      (await until(()=>clickText('[role=tab]','受管 Linux 客户'))).click();
      const note=!!await until(()=>document.querySelector('.environment-label button[aria-label="编辑备注名"]'));
      const concise=document.querySelector('.binding-warning')?.textContent === '删除前须解绑';
      const status=!!await until(()=>document.body.textContent.includes('运行中，已登录'));
      (await until(()=>document.querySelector('button[aria-label="打开客户终端"]'))).click();
      const terminal=await until(()=>document.querySelector('.admin-terminal .xterm-viewport'));
      const thin=getComputedStyle(terminal).scrollbarWidth==='thin';
      (await until(()=>clickText('.terminal-header button','全屏'))).click();
      await until(()=>document.querySelector('.el-dialog.is-fullscreen'));
      (await until(()=>clickText('.terminal-header button','最小化'))).click();
      const restore=await until(()=>document.querySelector('.terminal-restore'));
      const minimized=!!document.querySelector('.terminal-minimized');
      restore.click();
      await until(()=>!document.querySelector('.terminal-minimized')&&document.querySelector('.admin-terminal'));
      return {activity,note,concise,status,thin,minimized,restored:true};
    `;
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true,
      expression: '(async()=>{' + shared + (process.argv.includes('--check-q2-client') ? client : admin) + '})()' });
    featureChecks = result.result.value;
    if (!featureChecks || !Object.values(featureChecks).every(Boolean)) throw Error('Q2 browser regression: ' + (result.exceptionDetails?.exception?.description || JSON.stringify(featureChecks)));
  }
  if (process.argv.includes('--check-q208-2-client') || process.argv.includes('--check-q208-2-admin')) {
    const shared = `
      const pause=ms=>new Promise(r=>setTimeout(r,ms));
      const until=async(fn,label)=>{for(let i=0;i<100;i++){const value=fn();if(value)return value;await pause(65);}throw Error(label);};
      const byText=(selector,text)=>[...document.querySelectorAll(selector)].find(el=>el.getClientRects().length&&el.textContent.trim()===text);
      const click=async(selector,text)=>{(await until(()=>byText(selector,text),text)).click();};
      const set=(el,value)=>{el.value=value;el.dispatchEvent(new Event('input',{bubbles:true}));};
      const status=()=>fetch('/api/fixture-state').then(r=>r.json());
    `;
    const client = `
      const history=await until(()=>document.querySelector('.conversation-history .message')&&document.querySelector('.conversation-history'),'history');
      const newestTen=history.querySelectorAll('.message').length===10&&history.textContent.includes('历史记录-41');
      await click('.load-older','加载更早消息');
      const pages=!!await until(()=>history.querySelectorAll('.message').length===20,'first history page');
      const left=document.querySelector('.session-list'), initialHeight=left.scrollHeight;
      document.querySelector('.quota-badge').click();
      const popup=await until(()=>document.querySelector('.quota-detail'),'quota popup');
      const anchored=!left.contains(popup)&&left.scrollHeight===initialHeight;
      document.querySelector('.conversation h2').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
      const outside=!!await until(()=>!document.querySelector('.quota-detail'),'quota popup outside');
      const input=document.querySelector('.composer textarea');
      set(input,'会话甲的草稿');
      await click('.file-actions button','引用');
      await click('.session strong','检查文件上传与目录权限');
      const separateDraft=document.querySelector('.composer textarea').value===''&&!document.querySelector('.composer-attachment');
      set(document.querySelector('.composer textarea'),'会话乙的草稿');
      await click('.session strong','完善项目登录与页面布局');
      const restoredDraft=document.querySelector('.composer textarea').value==='会话甲的草稿'&&!!document.querySelector('.composer-attachment');
      const fileInput=document.querySelector('.files input[type=file]');
      const transfer=new DataTransfer();
      transfer.items.add(new File(['file fixture'],'document.txt',{type:'text/plain'}));
      transfer.items.add(new File(['second file fixture'],'second.txt',{type:'text/plain'}));
      fileInput.files=transfer.files;fileInput.dispatchEvent(new Event('change',{bubbles:true}));
      await until(()=>['document.txt','second.txt'].every(name=>document.querySelector('.recent-uploads')?.textContent.includes(name)),'recent uploads');
      await until(()=>[...document.querySelectorAll('.recent-uploads button')].filter(button=>button.textContent.trim()==='提示词').length===2,'both uploads completed');
      const fileOnly=document.querySelectorAll('.composer-attachment').length===1;
      const imageFiles=new DataTransfer();
      imageFiles.items.add(new File(['first'],'image.png',{type:'image/png'}));
      imageFiles.items.add(new File(['second'],'image.png',{type:'image/png'}));
      document.querySelector('.composer textarea').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:imageFiles}));
      const previews=await until(()=>{const images=[...document.querySelectorAll('.composer-attachment img')];return images.length===2&&images;},'pasted thumbnails');
      const pasteOrder=previews[0].alt==='图片 1'&&previews[1].alt==='图片 2'&&previews[0].src.includes('3_image.png')&&previews[1].src.includes('4_image.png');
      document.querySelector('button[aria-label="设置"]').click();
      await click('.settings-card button','使用');
      await click('.el-message-box button','继续');
      await until(()=>byText('.el-message-box button','确认使用'),'second confirm');
      const confirmedTwice=(await status()).usedCards===0;
      await click('.el-message-box button','确认使用');
      const consumed=!!await until(()=>document.querySelector('.settings-card')?.textContent.includes('重置成功'),'reset result');
      const branded=document.title==='Codex 托儿所'&&document.querySelector('.header-user').textContent.includes('450g奶粉');
      await click('.client-settings button','返回工作台');
      const returnDraft=!!await until(()=>document.querySelectorAll('.composer-attachment img').length===2,'return draft');
      await click('.files button','我的文件');
      await click('.file-name','src');
      await pause(120);
      const overlapping=(await status()).delayed===1;
      const unhandled=[];window.addEventListener('unhandledrejection',event=>unhandled.push(event.reason?.name || 'error'));
      await click('.header-user button','退出');
      await until(()=>document.querySelector('input[autocomplete=username]'),'logged out');
      await pause(1400);
      const cleanLogout=unhandled.length===0&&!document.body.textContent.includes('登录状态已改变')&&!document.querySelector('.el-notification');
      const accountRestored=document.querySelector('input[autocomplete=username]').value==='alice';
      set(document.querySelector('input[autocomplete=current-password]'),'fixture');
      await click('.customer-form button','登录');
      const sessionRestored=!!await until(()=>document.querySelector('.session.active')?.textContent.includes('完善项目登录')&&document.querySelectorAll('.composer-attachment img').length===2,'restored session and draft');
      return {newestTen,pages,anchored,outside,separateDraft,restoredDraft,fileOnly,pasteOrder,confirmedTwice,consumed,branded,returnDraft,overlapping,cleanLogout,accountRestored,sessionRestored};
    `;
    const admin = `
      await click('[role=tab]','Web 客户审计');
      const row=!!await until(()=>[...document.querySelectorAll('tr')].find(el=>el.textContent.includes('客户-150')),'default audit page');
      const labels=document.querySelector('[aria-hidden=false][role=tabpanel]')?.textContent || document.body.textContent;
      const columns=['Web 账号','运行环境','活动','时间'].every(label=>labels.includes(label));
      (await until(()=>[...document.querySelectorAll('.btn-next')].find(el=>el.getClientRects().length&&!el.disabled),'page 2')).click();
      const paginated=!!await until(()=>[...document.querySelectorAll('tr')].find(el=>el.textContent.includes('客户-151')),'audit page 2');
      await click('[role=tab]','奶粉记录');
      const milk=!!await until(()=>[...document.querySelectorAll('tr')].find(el=>el.textContent.includes('450g')&&el.textContent.includes('测试发放')),'milk ledger');
      return {row,columns,paginated,milk};
    `;
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true,
      expression: '(async()=>{' + shared + (process.argv.includes('--check-q208-2-client') ? client : admin) + '})()' });
    featureChecks = result.result.value;
    const expected = process.argv.includes('--check-q208-2-client') ? 16 : 4;
    if (result.exceptionDetails || !featureChecks || Object.keys(featureChecks).length !== expected || !Object.values(featureChecks).every(Boolean)) {
      throw Error('Q-261208-2 browser regression: ' + (result.exceptionDetails?.exception?.description || JSON.stringify(featureChecks)));
    }
  }
  if (process.argv.includes('--check-message-debug')) {
    await send('Browser.grantPermissions', { origin: new URL(url).origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    await send('Page.bringToFront');
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    const { result: geometry, exceptionDetails: geometryError } = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      for (let attempt = 0; attempt < 80 && !document.querySelector('.gallery-image img'); attempt++)
        await new Promise(resolve => setTimeout(resolve, 50));
      const history = document.querySelector('.conversation-history');
      const target = history.querySelector('.message.assistant .message-debug-trigger');
      if (!target) throw Error('缺少五连点热区');
      target.scrollIntoView({ block: 'center' });
      await new Promise(requestAnimationFrame);
      const boxes = target.getBoundingClientRect();
      const presses = [];
      history.addEventListener('pointerdown', event => { if (event.target === target) presses.push(event.defaultPrevented); });
      window.fixtureDebugPresses = presses;
      return { x: boxes.x + boxes.width / 2, y: boxes.y + boxes.height / 2 };
    })()` });
    if (geometryError || !geometry.value) throw Error(geometryError?.exception?.description || '无法定位消息调试入口');
    const { x, y } = geometry.value;
    for (let clickCount = 1; clickCount <= 5; clickCount++) {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount });
      const { result: visual } = await send('Runtime.evaluate', { returnByValue: true, expression: `({
        selection: window.getSelection().toString(), opened: !!document.querySelector('[role="dialog"][aria-label="消息调试信息"] .el-dialog')
      })` });
      if (visual.value.selection) throw Error('真实五连点选中了文字');
      if (clickCount < 5 && visual.value.opened) throw Error('第五次之前已经打开调试信息');
    }
    const { result, exceptionDetails } = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, userGesture: true, expression: `(async () => {
      const until = async (check, message) => {
        for (let i = 0; i < 80; i++) {
          const value = check(); if (value) return value;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw Error(message);
      };
      const root = '.conversation-history';
      const trigger = role => document.querySelector(root + ' .message.' + role + ' .message-debug-trigger');
      const dialog = () => [...document.querySelectorAll('.el-dialog')].find(el => el.getClientRects().length &&
        el.querySelector('.el-dialog__title')?.textContent === '消息调试信息');
      await until(() => document.querySelector(root + ' .gallery-image img'), '备用图没有加载');
      const panel = await until(dialog, '五次点击没有打开调试信息');
      if (window.fixtureDebugPresses.length !== 5 || !window.fixtureDebugPresses.every(Boolean)) throw Error('热区未取消鼠标的默认选择行为');
      const value = panel.querySelector('pre').textContent;
      if (!['debug-turn', 'debug-native-item', 'generated', 'HTTP 404', 'ENOENT', 'upload', 'HTTP 200'].every(piece => value.includes(piece))) {
        throw Error('消息标识或原图与备用图诊断不完整');
      }
      panel.querySelector('.el-dialog__footer button').click();
      await until(() => panel.querySelector('.copy-confirmed'), '复制未完成');
      const clipboard = (await navigator.clipboard.readText()).replaceAll('\\r\\n', '\\n');
      if (clipboard !== value) throw Error('复制内容与调试窗口不同');
      panel.querySelector('.el-dialog__headerbtn').click();
      await until(() => !dialog(), '调试窗口无法关闭');
      for (let i = 0; i < 5; i++) trigger('user').click();
      const userPanel = await until(dialog, '用户消息缺少调试入口');
      if (!userPanel.textContent.includes('debug-user') || userPanel.textContent.includes('original.png')) throw Error('跨消息串用诊断');
      return { fiveClicks: true, noTextSelection: true, perMessage: true, sourceAndFallback: true, copy: true };
    })()` });
    if (exceptionDetails || !result.value) throw Error(exceptionDetails?.exception?.description || '消息调试验收失败');
    featureChecks = result.value;
  }
  if (process.argv.includes('--check-chat-regression')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async()=>{
      const until=async(fn,label)=>{for(let i=0;i<100;i++){const value=fn();if(value)return value;await new Promise(r=>setTimeout(r,70));}throw Error(label);};
      const history=()=>document.querySelector('.conversation-history')?.textContent;
      const submit=async()=>{
        const input=document.querySelector('.composer textarea');
        input.value='重复提问';input.dispatchEvent(new Event('input',{bubbles:true}));
        (await until(()=>{const button=document.querySelector('.composer button[type=submit]');return button&&!button.disabled&&button;},'send button')).click();
      };
      await until(()=>history()?.includes('历史答复'),'old history');
      const file=new URL(document.querySelector('.conversation-history a').href);
      const scopedLink=file.pathname==='/api/files/download'&&file.searchParams.get('path')==='111/example.png'&&file.searchParams.get('environment')==='00000000000000000000000000000001';
      await submit();
      await until(()=>history()?.includes('回覆 1'),'first live reply');
      const output=!!await until(()=>document.querySelector('.conversation-history .codex-progress')?.textContent.includes('fixture stdout'),'live output');
      const animation=!!await until(()=>document.querySelector('.conversation-history .image-progress i'),'image generation indicator');
      const inlineOrder=/重复提问[\\s\\S]*终端命令[\\s\\S]*正在生成图片[\\s\\S]*回覆 1/.test(history());
      const sessionButton=title=>[...document.querySelectorAll('.session')].find(button=>button.textContent.includes(title));
      sessionButton('检查文件上传').click();
      await until(()=>document.querySelector('.session.active')?.textContent.includes('检查文件上传'),'other session');
      const remainsScoped=!history().includes('回覆 1');
      sessionButton('完善项目登录').click();
      const activeReturn=remainsScoped&&!!await until(()=>history()?.includes('正在生成图片')&&history()?.includes('回覆 1'),'active turn after returning');
      await fetch('/api/fixture-finish-turn',{method:'POST'});
      await until(()=>!Array.from(document.querySelectorAll('.composer button')).some(button=>button.textContent.trim()==='停止'),'first finish');
      const finalImage=!!await until(()=>{const i=document.querySelector('.message.assistant .message-images img[src*="source=generated"]'); return i?.naturalWidth && i;},'image in final reply');
      const deduplicated = document.querySelectorAll('.conversation-history .message.assistant').item(1).querySelectorAll('img[src*="source=upload"]').length === 1;
      await submit();
      await until(()=>history()?.includes('回覆 2'),'second live reply');
      const retained=/历史答复[\\s\\S]*重复提问[\\s\\S]*回覆 1[\\s\\S]*重复提问[\\s\\S]*回覆 2/.test(history());
      const separateLog=!history().includes('回放 fixture log');
      document.querySelector('.conversation-log-button').click();
      const dialog=await until(()=>{const el=document.querySelector('.conversation-log-dialog');return el?.textContent.includes('回放 fixture log')&&el;},'log dialog');
      const bounds=dialog.getBoundingClientRect();
      const logSize=Math.abs(bounds.width-innerWidth*0.8)<2&&Math.abs(bounds.height-innerHeight*0.65)<2;
      await fetch('/api/fixture-finish-turn',{method:'POST'});
      await until(()=>document.querySelectorAll('.conversation-history article small').length===6,'stored messages');
      return {scopedLink,output,animation,inlineOrder,activeReturn,finalImage,deduplicated,retained,separateLog,logSize};
    })()` });
    featureChecks = result.result.value;
    if (!featureChecks || !Object.values(featureChecks).every(Boolean)) throw Error('Chat regression: ' + (result.exceptionDetails?.exception?.description || JSON.stringify(featureChecks)));
    await send('Page.reload');
    for (let attempts = 0; attempts < 140; attempts++) {
      const restored = await send('Runtime.evaluate', { returnByValue: true, expression: `(() => {
        const history = document.querySelector('.conversation-history');
        return !!(history?.textContent.includes('回覆 1') && history?.textContent.includes('回覆 2') && history?.querySelector('.message-images img[src*="source=generated"]')?.naturalWidth);
      })()` }).catch(() => undefined);
      if (restored?.result.value === true) { featureChecks.reload = true; break; }
      await wait(80);
    }
    if (!featureChecks.reload) throw Error('Chat regression: history or generated image did not recover after refresh');
    const imageCenter = await send('Runtime.evaluate', { returnByValue: true, expression: `(() => {
      const image = document.querySelector('.message-images img[src*="source=generated"]');
      image.scrollIntoView({ block: 'center', behavior: 'instant' });
      const rect = image.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, height: document.scrollingElement.scrollHeight };
    })()` });
    const { x, y, height } = imageCenter.result.value;
    await send('Input.dispatchMouseEvent', { type:'mouseMoved', x, y });
    await wait(100);
    const hover = await send('Runtime.evaluate', { returnByValue: true, expression: `({
      hovering: !!document.querySelector('.image-preview:hover'),
      height: document.scrollingElement.scrollHeight
    })` });
    featureChecks.hoverStable = hover.result.value.hovering && hover.result.value.height === height;
    if (!featureChecks.hoverStable) throw Error('Hovering a generated image changed document height');
  }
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
  if (process.argv.includes('--check-q261215-client') || process.argv.includes('--check-q261215-admin')) {
    const shared = `const pause=()=>new Promise(resolve=>setTimeout(resolve,120));
      const text=()=>document.body.innerText;
      const click=(name)=>[...document.querySelectorAll('button,[role="tab"]')].find(el=>el.offsetParent&&el.textContent.trim()===name)?.click();
      const awaitText=async(word)=>{for(let i=0;i<30;i++){if(text().includes(word))return true;await pause();}return false;};
      const has=word=>text().includes(word);`;
    const client = `const results={};
      document.querySelector('[aria-label="查看奶粉记录"]').click();
      results.transferRows=await awaitText('上传流量尾款')&&has('上传传输基础费');
      [...document.querySelectorAll('.el-dialog__headerbtn')].find(el=>el.offsetParent)?.click(); await pause();
      document.querySelector('[aria-label="设置"]').click();
      results.allEnvironments=await awaitText('复核环境')&&has('基础任务槽位');
      results.storagePrices=await awaitText('扩容至 2.5 GB · 1300g')&&has('扩容至 3 GB · 3500g');
      click('扩容至 2.5 GB · 1300g');
      results.storageConfirmation=await awaitText('花费 1300g 奶粉，将每个运行环境的网盘总容量扩至 2.5 GB？');
      document.querySelector('.el-message-box__btns button')?.click(); await pause();
      click('槽位总览与管理'); results.idle=await awaitText('每日闲置费用')&&has('20g');
      [...document.querySelectorAll('.el-dialog__headerbtn')].find(el=>el.offsetParent)?.click(); await pause();
      await fetch('/api/q15/qr?enabled=0');
      window.alert=value=>document.body.dataset.notice=value; click('扫码充值');
      for(let i=0;i<12&&!document.body.dataset.notice;i++)await pause();
      results.missingQr=document.body.dataset.notice==='该功能未开放';
      await fetch('/api/q15/qr'); click('扫码充值');
      results.quote=await awaitText('微信扫码支付')&&has('基础月费')&&has('运行环境槽位租用');
      for(const label of ['月费','运行环境槽位租用','兑换奶粉']) {
        [...document.querySelectorAll('.recharge-dialog .el-checkbox')].find(el=>el.textContent.trim()===label)?.click();
      }
      results.netRefund=await awaitText('槽位净应退 4 元')&&has('当月不退差')&&has('已付月份退差 16 元')&&!has('应充值合计');
      results.monthLabels=[...document.querySelectorAll('.recharge-months label')]
        .filter(label=>label.textContent.trim()==='选择月数' && label.control?.tagName==='INPUT').length===2;
      const step=(control)=>control.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true}));
      const increment='.recharge-dialog .el-input-number__increase';
      const [,slots,rentalMonths]=document.querySelectorAll(increment);
      step(rentalMonths);
      results.cashBreakdown=await awaitText('应充值合计 48 元')&&has('已付月份退差 16 元')&&has('新增租期 24 元')&&has('槽位净应付 8 元')&&has('基础月费 30 元')&&has('奶粉兑换 10 元（1000g）');
      step(slots);
      results.sameSlots=await awaitText('应充值合计 80 元')&&!has('槽位结算明细');
      step(slots);
      results.upgrade=await awaitText('应充值合计 120 元')&&has('已付月份补差 24 元')&&has('新增租期 56 元')&&has('槽位净应付 80 元');
      document.querySelector('.recharge-slot-breakdown')?.scrollIntoView({block:'center'});
      return results;`;
    const admin = `const results={};
      await awaitText('客户详情'); click('客户详情');
      results.details=await awaitText('禁用模型')&&has('财务汇总')&&await awaitText('每运行环境的基础任务槽位数');
      click('返回客户列表'); await pause(); click('运营信息配置');
      results.paymentConfiguration=await awaitText('微信收款码')&&has('Bot API Token');
      click('充值工单'); await awaitText('待处理'); click('查看');
      results.operatorControls=await awaitText('核算并代办槽位租用')&&has('12 元')&&has('2050g')&&has('已退单');
      return results;`;
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true,
      expression: '(async()=>{' + shared + (process.argv.includes('--check-q261215-client') ? client : admin) + '})()' });
    featureChecks = result.result.value;
    if (!featureChecks || !Object.values(featureChecks).every(Boolean)) throw Error('Q-261215 fixture: ' + JSON.stringify(result));
  }
  if (process.argv.some(arg => arg.startsWith('--check-q261215-'))) await wait(400);
  if (process.argv.includes('--check-q261215-5')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async()=>{
      const pause=()=>new Promise(resolve=>setTimeout(resolve,95));
      const until=async(fn)=>{for(let i=0;i<70;i++){const value=fn();if(value)return value;await pause();}return false;};
      const button=name=>[...document.querySelectorAll('button')].find(el=>el.getClientRects().length&&el.textContent.trim()===name);
      const close=async()=>{[...document.querySelectorAll('.el-dialog__headerbtn')].find(el=>el.getClientRects().length)?.click();await pause();};
      const visible=selector=>[...document.querySelectorAll(selector)].find(el=>el.getClientRects().length);
      const checks={};
      document.querySelector('[aria-label="设置"]').click();
      checks.collapsed=!!await until(()=>document.querySelector('.slot-settings summary'))&&!document.querySelector('.slot-settings').open;
      checks.milkJar=!!await until(()=>document.body.innerText.includes('奶粉罐')&&document.body.innerText.includes('已到账 15g'));
      button('提示词').click();
      checks.prompts=!!await until(()=>visible('.el-dialog.is-fullscreen')?.innerText.includes('常用提示词'));
      await close();
      button('规则').click();
      checks.rules=!!await until(()=>visible('.el-dialog.is-fullscreen')?.innerText.includes('规则管理'));
      await close();
      button('月费套餐').click();
      checks.plans=!!await until(()=>visible('.el-dialog')?.innerText.includes('待发放 5100g'));
      await close();
      button('返回工作台').click();
      if (innerWidth<640) button('文件')?.click();
      checks.directory=!!await until(()=>document.body.innerText.includes('目录 · 2 KB'));
      (await until(()=>button('缓存样本.png')))?.click();
      const image=()=>visible('.upload-file-preview img[src^="blob:"]');
      checks.preview=!!await until(()=>image()?.complete&&image()?.naturalWidth);
      await close();
      await until(()=>!visible('.upload-file-preview'));
      button('缓存样本.png')?.click();
      checks.reopened=!!await until(()=>image()?.complete&&image()?.naturalWidth);
      checks.cache=(await (await fetch('/api/q15/preview-count')).json()).previewRequests===1;
      document.querySelector('.upload-file-preview button[aria-label="下一个文件"]')?.click();
      checks.next=!!await until(()=>image()?.alt==='切换样本.png'&&image().naturalWidth>0);
      return checks;
    })()` });
    featureChecks = result.result.value;
    if (!featureChecks || !Object.values(featureChecks).every(Boolean)) throw Error('Q-261215-5 browser fixture: ' + JSON.stringify(result));
  }
  if (process.argv.includes('--check-image-cleanup')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: '(async()=>{' + [
      "const wait=async fn=>{for(let i=0;i<65;i++){const found=fn();if(found)return found;await new Promise(resolve=>setTimeout(resolve,65));}return false;};",
      "const click=async name=>{const button=await wait(()=>[...document.querySelectorAll('button,[role=tab]')].find(e=>e.getClientRects().length&&e.textContent.trim()===name));if(!button)throw new Error(name);button.click();};",
      "await click('客户详情');await click('HOME 存储维护');await click('分类清理');await click('扫描生图副本');",
      "const rows=await wait(()=>{const matches=document.querySelectorAll('.generated-cleanup .el-table__body tr');return matches.length===2?matches:false;});",
      "const protectedReference=rows[1].querySelector('input[type=checkbox]').disabled;",
      "rows[0].querySelector('input[type=checkbox]').click();await click('预览清理计划');",
      "const preview=!!await wait(()=>document.querySelector('[aria-label=\"生图副本清理计划\"]')?.innerText.includes('成品/海报.png'));",
      "await click('确认清理副本');const prompt=await wait(()=>document.querySelector('.el-message-box input'));",
      "prompt.value='清理生图副本';prompt.dispatchEvent(new Event('input',{bubbles:true}));await click('清理');",
      "const finished=!!await wait(()=>document.body.innerText.includes('已清理 1 张，跳过 0 张'));return {protectedReference,preview,finished};",
    ].join('') + '})()' });
    featureChecks = result.result.value;
    if (!featureChecks || !Object.values(featureChecks).every(Boolean)) throw Error('Image cleanup browser fixture: ' + JSON.stringify(result));
  }
  const financeOnly = process.argv.includes('--check-finance-refund');
  const q216Surface = financeOnly ? 'admin' : process.argv.find(arg => arg.startsWith('--check-q261216='))?.split('=')[1];
  if (q216Surface) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const mode = ${JSON.stringify(q216Surface)};
      const visible = el => Boolean(el?.getClientRects().length) && getComputedStyle(el).visibility !== 'hidden';
      const pause = (ms=45) => new Promise(resolve => setTimeout(resolve,ms));
      const until = async (predicate, title) => {
        for(let i=0;i<140;i++){const item=predicate();if(item)return item;await pause();}
        throw Error(title);
      };
      const element = (selector, root=document) => [...(root?.querySelectorAll(selector) || [])].find(visible);
      const button = (name, root=document) => [...(root?.querySelectorAll('button,[role=tab]') || [])]
        .find(el => visible(el) && el.textContent.trim()===name);
      const click = async (name, root=document) => (await until(()=>button(name,root),name)).click();
      const dialog = title => [...document.querySelectorAll('.el-dialog')].find(el => visible(el) &&
        [el.querySelector('.el-dialog__title')?.textContent.trim(),el.getAttribute('aria-label')].includes(title));
      const state = () => fetch('/api/q216/state').then(result=>result.json());
      if (mode==='support') {
        await until(()=>element('.workspace'),'support login did not open ordinary workbench');
        return { workbench: element('.header-user').textContent.includes('alice') && !element('.customer-card'),
          tokenRemoved:location.pathname==='/' && !location.hash, redeemed:(await state()).supportRedeemed };
      }
      const checks = {};
      if (mode==='admin') {
        if (${financeOnly}) await click('客户账号');
        await click('客户详情');
        const panel = await until(()=>element('.customer-details'),'customer detail');
        const box = panel.getBoundingClientRect();
        const actions=[...panel.querySelectorAll('.customer-details-nav button,.customer-details-actions button')].map(el=>el.getBoundingClientRect());
        checks.detailFits = actions.length===9 && document.documentElement.scrollWidth<=innerWidth+1 && (innerWidth>640 || box.width>=innerWidth-25) &&
          actions.every(rect=>rect.width>0 && rect.left>=box.left && rect.right<=box.right);
        checks.buttonsDoNotOverlap = actions.every((a,i)=>actions.slice(i+1).every(b=>!(a.left<b.right && b.left<a.right && a.top<b.bottom && b.top<a.bottom)));
        await click('财务汇总',panel);
        const finance=await until(()=>dialog('客户财务汇总'),'finance');
        const rental=await until(()=>element('.finance-rental-periods',finance),'rental periods');
        const chart=await until(()=>element('.finance-ring',finance),'expense chart with a refund');
        checks.financeWithRefund=getComputedStyle(chart).backgroundImage.startsWith('conic-gradient(') &&
          chart.textContent.includes('14,000') && finance.innerText.includes('退款样本') && finance.innerText.includes('80.0%');
        if (${financeOnly}) {
          const legend=finance.querySelector('.finance-composition ul').getBoundingClientRect(), ring=chart.getBoundingClientRect();
          const table = finance.querySelector('[aria-label="消费汇总周期"]').closest('section').querySelector('.el-table');
          for (const [unit, period] of [['日','2026-12-25'], ['月','2026-12'], ['周','2026-12-21']]) {
            const selector = [...finance.querySelectorAll('[aria-label="消费汇总周期"] label')].find(label=>label.textContent.trim()===unit);
            selector.click();
            await until(()=>table.querySelector('tbody tr td')?.innerText.trim() === period, unit+' expense summary');
            const headings = [...table.querySelectorAll('thead th')].map(th=>th.innerText.trim());
            const cells = [...table.querySelectorAll('tbody tr:first-child td')].map(td=>td.innerText.trim());
            const idle = headings.indexOf('运行环境闲置');
            const hasIdle = headings.includes('消费分类 2');
            if (headings[1] !== '合计' || idle < 0 || headings[idle+1] !== '运行环境槽位租用' ||
                cells[1] !== (hasIdle ? '250g' : '15g') || cells[idle] !== (hasIdle ? '15g' : '0g') || cells[idle+1] !== '15g') {
              throw Error('Finance columns: ' + JSON.stringify({unit,headings,cells}));
            }
          }
          const naturalWeek=table.innerText.includes('周起始日');
          const sheet = finance.querySelector('.finance-sheet');
          const rightGap = innerWidth - sheet.getBoundingClientRect().right;
          const panelsFit = [...sheet.querySelectorAll('section, .finance-metrics>div, .el-table')].every(panel =>
            panel.getBoundingClientRect().right <= innerWidth - 10);
          if (finance.scrollWidth > finance.clientWidth || !panelsFit || rightGap < 10) {
            throw Error('Finance overflow: ' + JSON.stringify({width:innerWidth, sheet:sheet.offsetWidth, scroll:finance.scrollWidth, rightGap}));
          }
          const content = table.querySelector('.el-scrollbar__wrap');
          content.scrollLeft = content.scrollWidth;
          return { financeWithRefund: checks.financeWithRefund, rightAligned: ring.left>=legend.right && ring.top<legend.bottom,
            naturalWeek, panelsFit, internalScroll: content.scrollWidth <= content.clientWidth || content.scrollLeft > 0 };
        }
        checks.rentalStates=rental.innerText.includes('当月生效 2,800g') && rental.innerText.includes('未来预付 8,400g') && finance.innerText.includes('旧版登记基础月费时一并扣收');
        finance.querySelector('.el-dialog__headerbtn').click();
        await click('生成一次性支持链接',panel);
        const share=await until(()=>dialog('一次性支持链接'),'support path');
        checks.frontendSupport=share.innerText.includes('Web 前台域名') && share.querySelector('input').value.startsWith('/support/#');
        share.querySelector('.el-dialog__headerbtn').click();
        await click('返回客户列表',panel);
        await click('运营信息配置');
        const config=await until(()=>element('.reward-policy'),'reward controls');
        config.querySelector('.el-select__wrapper').click();
        const option=await until(()=>[...document.querySelectorAll('.el-select-dropdown__item')].find(el=>visible(el)&&el.textContent.trim()==='6 小时'),'6-hour choice');
        option.click();
        const amount=config.querySelector('input[role=spinbutton], input[type=number], .el-input-number input');
        amount.value='22';amount.dispatchEvent(new Event('input',{bubbles:true}));amount.dispatchEvent(new Event('change',{bubbles:true}));
        await click('保存活跃奖励策略',config);
        checks.policySaved=!!await until(()=>config.querySelector('[role=status]')?.textContent.includes('每 6 小时') && config.querySelector('[role=status]').textContent.includes('22g'),'policy was not saved');
        return checks;
      }
      const reminder = await until(()=>dialog('两步验证'),'totp reminder');
      const snooze = reminder.querySelector('input[type=checkbox]');
      checks.reminderDefault=reminder.innerText.includes('你还没有绑定两步验证密钥，现在要吗？') && !snooze.checked;
      await click('稍后',reminder);
      await until(()=>!dialog('两步验证'),'Later did not close the reminder');
      await pause(350);
      window.dispatchEvent(new Event('online'));
      const repeatedReminder=await until(()=>dialog('两步验证'),'Later did not allow a reminder after the delay');
      checks.laterReappears=(await state()).reminderLater && !repeatedReminder.querySelector('input[type=checkbox]').checked;
      repeatedReminder.querySelector('input[type=checkbox]').click();
      await click('现在绑定',repeatedReminder);
      const enrollment = await until(()=>dialog('TOTP 两步验证码绑定'),'binding flow');
      await until(()=>enrollment.querySelector('img[alt="TOTP 绑定二维码"]'),'QR code');
      checks.snoozedAndBinding=(await state()).reminderSnoozed;
      enrollment.querySelector('.el-dialog__headerbtn').click();
      const settings=await until(()=>element('.settings-overlay'),'settings');
      checks.rewardSchedule=!!await until(()=>settings.innerText.includes('00:00–06:00') && settings.innerText.includes('已到账 22g'),'active reward schedule');
      await click('奶粉流水',settings);
      const statement=await until(()=>dialog('奶粉流水'),'milk history');
      await until(()=>statement.innerText.includes('流水夹具-1'),'statement page 1');
      (await until(()=>element('.milk-history-pages .btn-next',statement),'next page')).click();
      checks.pageTwo=!!await until(()=>statement.innerText.includes('流水夹具-2'),'statement page 2');
      statement.querySelector('.el-dialog__headerbtn').click();
      await click('返回工作台',settings);
      if (innerWidth<=640) element('.mobile-tabs button[data-tab="conversation"]')?.click();
      const context=await until(()=>element('.composer-context'),'context ring');
      const controls=[...document.querySelectorAll('.composer-options .el-select')].map(el=>el.getBoundingClientRect());
      checks.composerClear=controls.length===3 && controls.every(rect=>rect.right<=context.getBoundingClientRect().left+1);
      const upload = (name='quota.txt') => {
        const input=document.querySelector('.composer input[type=file]'), files=new DataTransfer();
        files.items.add(new File(['sample'],name,{type:'text/plain'}));
        input.files=files.files;input.dispatchEvent(new Event('change',{bubbles:true}));
      };
      upload();
      const guide=await until(()=>dialog('网盘容量超限'),'capacity guide');
      checks.quietOffByDefault=!guide.querySelector('input[type=checkbox]').checked;
      await click('查看扩容',guide);
      const card=await until(()=>element('#storage-management .composer-glow.tracing')?.closest('#storage-management'),'capacity highlight');
      const cardBounds=card.getBoundingClientRect();
      checks.scrolled=cardBounds.top>=settings.getBoundingClientRect().top-1 && cardBounds.top<innerHeight-40;
      checks.highlightStops=!!await until(()=>!card.querySelector('.tracing'),'highlight lasted beyond 5 seconds');
      await click('返回工作台',settings);
      upload();
      const second=await until(()=>dialog('网盘容量超限'),'second capacity guide');
      second.querySelector('input[type=checkbox]').click();await click('暂不扩容',second);
      upload();await pause(500);
      checks.quietPreservesError=!dialog('网盘容量超限') && (await state()).quotaAttempts===3 && document.body.innerText.includes('网盘配额超限');
      const toast = (title, message) => [...document.querySelectorAll('.el-notification.right')].find(el =>
        visible(el) && el.style.bottom && el.querySelector('.el-notification__title')?.textContent.trim()===title && el.innerText.includes(message));
      const composer=element('.composer');
      const draft=composer.querySelector('textarea');
      draft.value='未发送草稿';draft.dispatchEvent(new Event('input',{bubbles:true}));
      await click('发送',composer);
      const recharge=await until(()=>dialog('奶粉不足'),'message recharge dialog');
      const sendToast=await until(()=>toast('消息未发送','可用奶粉余额不足'),'message failure toast');
      checks.messageToastWithGuide=Number(getComputedStyle(sendToast).zIndex)>Number(getComputedStyle(recharge.closest('.el-overlay')).zIndex);
      checks.toastClearOfGuide=!!await until(()=>{
        const toastBox=sendToast.getBoundingClientRect(), guideBox=recharge.getBoundingClientRect();
        return toastBox.left>=0 && toastBox.right<=innerWidth && toastBox.top>=guideBox.bottom;
      },'notification overlaps the dialog or viewport');
      checks.guideDefaultAndDraft=recharge.innerText.includes('7天内不再提醒') && !recharge.querySelector('input[type=checkbox]').checked && draft.value==='未发送草稿';
      await click('前往充值',recharge);
      const jar=await until(()=>element('#milk-jar .composer-glow.tracing')?.closest('#milk-jar'),'milk jar highlight');
      const jarBounds=jar.getBoundingClientRect();
      checks.jarScrolled=visible(settings) && jarBounds.top>=settings.getBoundingClientRect().top-1 && jarBounds.top < innerHeight-40;
      await pause(1000);
      checks.jarHighlightTimed=!!jar.querySelector('.tracing') && !!await until(()=>!jar.querySelector('.tracing'),'milk jar highlight did not stop');
      await click('返回工作台',settings);
      upload('milk.txt');
      const uploadGuide=await until(()=>dialog('奶粉不足'),'upload metering recharge dialog');
      checks.uploadToastWithGuide=!!await until(()=>toast('上传失败','milk.txt'),'upload failure toast');
      await click('稍后',uploadGuide);
      if(innerWidth<=640) element('.mobile-tabs button[data-tab="files"]')?.click();
      await click('返回文件夹');
      const downloadLink=await until(()=>element('a[href*="path=README.md"]'),'download link');
      downloadLink.click();
      const downloadGuide=await until(()=>dialog('奶粉不足'),'download recharge dialog');
      checks.downloadToastWithGuide=!!await until(()=>toast('下载失败','可用奶粉余额不足'),'download failure toast');
      downloadGuide.querySelector('input[type=checkbox]').click();
      const snoozedAt=Date.now();
      await click('稍后',downloadGuide);
      await until(()=>!dialog('奶粉不足'),'recharge dialog did not close');
      const quietUntil=JSON.parse(localStorage.getItem('codex-web:milk-guide:1:alice'));
      checks.sevenDaySnooze=quietUntil>=snoozedAt+7*86400000 && quietUntil<=Date.now()+7*86400000;
      upload('milk-again.txt');
      checks.snoozePreservesToast=!!await until(()=>toast('上传失败','milk-again.txt'),'snoozed failure toast') &&
        !dialog('奶粉不足') && (await state()).uploadShortages===2 && (await state()).downloadShortages===1;
      if(innerWidth<=640) element('.mobile-tabs button[data-tab="sessions"]')?.click();
      await pause(350);
      const row=()=>[...document.querySelectorAll('.session-wrap .session')].find(el=>el.textContent.includes('检查文件上传'));
      const remove=async()=>{
        const item=await until(row,'session'); const r=item.getBoundingClientRect();
        item.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:r.left+10,clientY:r.top+10}));
        (await until(()=>element('.session-context-delete'),'delete menu')).click();
        const confirm=await until(()=>element('.el-message-box'),'delete confirmation');
        await click('永久删除',confirm);
      };
      await remove();
      const deleting=await until(()=>row()?.matches('.session-deleting') && row(),'deletion pending');
      checks.pendingGlow=!!deleting.querySelector('.tracing') && getComputedStyle(deleting.querySelector('strong')).textDecorationLine.includes('line-through');
      checks.failureRestores=!!await until(()=>row() && !row().matches('.session-deleting') && document.body.innerText.includes('会话删除失败样本'),'failure did not restore session row');
      await remove();
      checks.successRemoves=!!await until(()=>!row(),'deleted session did not disappear');
      return checks;
    })()` });
    featureChecks = result.result.value;
    if (!featureChecks || !Object.keys(featureChecks).length || !Object.values(featureChecks).every(Boolean))
      throw Error('Q-261216-1 browser fixture: ' + JSON.stringify(result));
  }
  if (process.argv.includes('--check-session-timestamps')) {
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      let rows = [];
      for (let i = 0; i < 80 && rows.length < 2; i++) {
        rows = [...document.querySelectorAll('.side-scroll .session')];
        if (rows.length < 2) await new Promise(resolve => setTimeout(resolve, 60));
      }
      if (rows.length < 2) throw Error('Expected two test sessions');
      const mobileListTab = document.querySelector('.mobile-tabs button[data-tab="sessions"]');
      if (mobileListTab?.getClientRects().length) {
        mobileListTab.click();
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      const [row, second] = rows;
      const title = '这是用于核对会话列表和悬停提示的完整长标题';
      const date = '2026/12/15 07:21:30';
      const rect = row.getBoundingClientRect();
      const activeBefore = document.querySelector('.side-scroll .session.active');
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: rect.left + 20, clientY: rect.bottom - 6 }));
      let menu;
      for (let i = 0; i < 30 && !menu; i++) {
        menu = [...document.querySelectorAll('.session-context-menu .el-dropdown-menu')].find(el => el.getClientRects().length);
        if (!menu) await new Promise(resolve => setTimeout(resolve, 60));
      }
      if (!menu) throw Error('Session context menu failed to open');
      const stamp = menu.querySelector('.session-context-time');
      const divider = stamp?.previousElementSibling;
      const lastAction = divider?.previousElementSibling;
      return {
        fullTitleWithDate: row.title.split(String.fromCharCode(10)).join('|') === title + '|' + date &&
          second.title.endsWith('2026/12/14 17:37:24'),
        compactTitleOnly: rows.every(el => !el.querySelector('small') && !el.textContent.includes('2026/12')) &&
          !row.textContent.includes(title) && getComputedStyle(row.querySelector('strong')).whiteSpace === 'nowrap' &&
          rect.height >= 40 && parseFloat(getComputedStyle(row).paddingTop) >= 8,
        pinDivider: document.querySelectorAll('.session-pin-divider').length === 1,
        menuActionThenDivider: menu.querySelectorAll('[role="menuitem"]').length === 3 && lastAction?.textContent.includes('删除') &&
          divider?.getAttribute('role') === 'separator' && parseFloat(getComputedStyle(divider).borderTopWidth) > 0,
        mutedTimestamp: stamp?.textContent.trim() === date && !stamp.hasAttribute('tabindex') &&
          parseFloat(getComputedStyle(stamp).fontSize) < parseFloat(getComputedStyle(lastAction).fontSize),
        selectedSessionUnchanged: document.querySelector('.side-scroll .session.active') === activeBefore
      };
    })()` });
    featureChecks = result.result.value;
    if (result.exceptionDetails || Object.keys(featureChecks ?? {}).length !== 6 || !Object.values(featureChecks).every(Boolean))
      throw Error('Session timestamps: ' + JSON.stringify(result));
    await wait(350);
  }
  const settlementSurface = process.argv.find(arg => arg.startsWith('--check-slot-settlement='))?.split('=')[1];
  if (settlementSurface) {
    const shared = `const pause = () => new Promise(resolve => setTimeout(resolve, 60));
      const visible = element => element?.getClientRects().length;
      const button = (label, root = document) => [...root.querySelectorAll('button')].find(el => visible(el) && el.textContent.trim() === label);
      const dialog = () => document.querySelector('.runtime-settlement-dialog');
      const attempts = async () => (await (await fetch('/api/fixture-state')).json()).slotSettlementRequests;
      const until = async (predicate, label) => {
        for (let i = 0; i < 90; i++) { const result = predicate(); if (result) return result; await pause(); }
        throw Error(label);
      };
      const openReview = async () => {
        await pause();
        (await until(() => { const el = button('确认结算'); return el && !el.disabled && el; }, 'missing settlement quote')).click();
        await until(() => visible(dialog()), 'missing settlement confirmation');
      };
      const cancelReview = async () => {
        button('返回修改', dialog()).click();
        await until(() => !visible(dialog()), 'confirmation still open');
      };
      const stepMonth = direction => {
        document.querySelector('.runtime-slots .el-input-number__' + direction)
          .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      };`;
    const evaluate = async code => {
      const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: '(async()=>{' + shared + code + '})()' });
      if (!result.result.value) throw Error('Slot settlement regression: ' + JSON.stringify(result.exceptionDetails || result.result));
      return result.result.value;
    };
    const isAdmin = settlementSurface === 'admin';
    const presentation = await evaluate(`
      ${isAdmin ? "button('客户详情').click();" : "document.querySelector('[aria-label=设置]').click();"}
      (await until(() => button('购买与升降级'), 'missing purchase entry')).click();
      await openReview();
      const box = dialog().getBoundingClientRect(), summary = dialog().innerText;
      return {
        opensWithoutPosting: (await attempts()).length === 0,
        centredInViewport: Math.abs(box.left + box.width / 2 - innerWidth / 2) < 3 && box.width < innerWidth,
        showsQuote: summary.includes('本次应付') && summary.includes('2,800 g 奶粉') && summary.includes('3 个') && summary.includes('1 个月'),
        showsCorrectAccount: ${isAdmin} ? summary.includes('客户账号') && summary.includes('alice') : !summary.includes('客户账号')
      };`);
    await wait(350);
    const confirmationImage = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await writeFile(screenshot, Buffer.from(confirmationImage.data, 'base64'));
    const actions = await evaluate(`
      const checks = {};
      await cancelReview();
      checks.cancelKeepsQuote = (await attempts()).length === 0 && !!button('确认结算') && document.body.innerText.includes('合计应付 2800g');
      document.querySelector('.runtime-slot-rates input[value="2"]').click();
      stepMonth('decrease');
      await openReview();
      checks.refund = dialog().innerText.includes('本次应退') && dialog().innerText.includes('800 g 奶粉') && !!button('确认调整', dialog());
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      await until(() => !visible(dialog()), 'Escape did not close confirmation');
      checks.escapeKeepsPurchase = (await attempts()).length === 0 && !!button('返回总览');
      document.querySelector('.runtime-slot-rates input[value="3"]').click();
      await openReview();
      checks.zeroAmount = dialog().innerText.includes('本次结算') && dialog().innerText.includes('0 g 奶粉') && !!button('确认调整', dialog());
      await cancelReview();
      stepMonth('increase');
      await openReview();
      const confirm = button('确认支付', dialog());
      confirm.click();
      confirm.click();
      await until(() => dialog().innerText.includes('结算服务暂不可用'), 'settlement error never appeared');
      const sent = await attempts();
      const expectedPath = ${JSON.stringify(isAdmin ? '/api/admin/accounts/2/runtime-slots/purchase' : '/api/account/runtime-slots/purchase')};
      checks.submitsOnlyConfirmedQuote = sent.length === 1 && sent[0].path === expectedPath &&
        sent[0].slots === 3 && sent[0].months === 1 && sent[0].expected === 2800 && !!sent[0].operation;
      confirm.click();
      await until(() => !visible(dialog()) && !!button('购买 / 调整槽位'), 'did not return to overview after settlement');
      const retried = await attempts();
      checks.retriesSameOperation = retried.length === 2 && JSON.stringify(retried[0]) === JSON.stringify(retried[1]);
      return checks;`);
    featureChecks = { ...presentation, ...actions };
    if (!Object.values(featureChecks).every(Boolean)) throw Error('Slot settlement fixture: ' + JSON.stringify(featureChecks));
  } else {
    const image = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await writeFile(screenshot, Buffer.from(image.data, 'base64'));
  }
  const dom = await send('Runtime.evaluate', { expression: 'document.documentElement.outerHTML', returnByValue: true });
  process.stdout.write(dom.result.value);
  if (featureChecks) process.stdout.write('\nR01_FEATURE_CHECKS=' + JSON.stringify(featureChecks) + '\n');
  await send('Browser.close').catch(() => {});
} finally { socket?.close(); child.kill(); }
