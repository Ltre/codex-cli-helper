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
  const pending = new Map();
  socket.onmessage = event => { const value = JSON.parse(event.data); const task = pending.get(value.id); if (task) { pending.delete(value.id); value.error ? task.reject(Error(value.error.message)) : task.resolve(value.result); } };
  socket.onclose = () => { for (const task of pending.values()) task.reject(Error('Chrome closed')); pending.clear(); };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const current = ++id; pending.set(current, { resolve, reject }); socket.send(JSON.stringify({ id: current, method, params })); });
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 640 });
  if (width < 640) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  const loginDesign = process.argv.find(arg => arg.startsWith('--check-q209-login='))?.split('=')[1];
  if (loginDesign) await send('Page.addScriptToEvaluateOnNewDocument', { source: `Math.random = () => ${loginDesign === 'split' ? .25 : .75}` });
  await send('Page.navigate', { url });
  let metrics;
  for (let i = 0; i < 150; i++) {
    metrics = await send('Runtime.evaluate', { expression: 'document.documentElement.dataset.uiMetrics', returnByValue: true });
    if (metrics.result.value) break;
    await wait(50);
  }
  if (!metrics?.result.value) throw Error('UI metrics did not become ready');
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
    const samples = await drag(width - 60, heading, [[-24, 1], [-70, 2], [-125, 2], [-160, 3]]);
    await wait(80);
    const held = await tabState();
    await touch('End');
    const conversation = await awaitTab('conversation', 1);
    const code = await evaluate(`(async () => {
      const pre = document.querySelector('.message-code pre');
      pre.scrollIntoView({ block: 'center', inline: 'nearest' });
      await new Promise(requestAnimationFrame);
      const rect = pre.getBoundingClientRect();
      const history = document.querySelector('.conversation-history').getBoundingClientRect();
      const y = Math.round((Math.max(rect.top, history.top) + Math.min(rect.bottom, history.bottom)) / 2);
      const x = Math.round(rect.right - 25);
      return { y, x, scrollable: pre.scrollWidth > pre.clientWidth, hit: pre.contains(document.elementFromPoint(x, y)) };
    })()`);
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
        download: !!document.querySelector('.product-copy a[href="/api/desktop/download"]')};`;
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
  if (process.argv.includes('--check-client-runtime') || process.argv.includes('--check-codex-signin')) {
    await send('Page.bringToFront');
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await send('Browser.grantPermissions', { origin: new URL(url).origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    const waitFor = `const until=async(fn)=>{for(let i=0;i<80;i++){const value=fn();if(value)return value;await new Promise(r=>setTimeout(r,70));}throw Error('fixture element did not become ready');};
      const textButton=(selector,text)=>[...document.querySelectorAll(selector)].find(el=>el.getClientRects().length&&el.textContent.trim()===text);
      const set=(el,value)=>{el.value=value;el.dispatchEvent(new Event('input',{bubbles:true}));};`;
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
      (await until(()=>textButton('.composer-attachments-tools button','提示词'))).click();
      (await until(()=>document.querySelector('.snippet-row button[aria-label="复制提示词"]'))).click();
      const copyWorks=await until(()=>document.querySelector('.el-dialog .row-result')?.textContent==='已复制');
      const clipboard=(await navigator.clipboard.readText()).includes('codex/upload');
      (await until(()=>document.querySelector('button[aria-label="新增提示词"]'))).click();
      const input=await until(()=>document.querySelector('textarea[aria-label="常用提示词内容"]'));
      set(input,'浏览器常用提示词');
      textButton('.snippet-editor button','保存').click();
      const row=await until(()=>[...document.querySelectorAll('.snippet-row')].find(el=>el.textContent.includes('浏览器常用提示词')));
      const editable=!!row.querySelector('button[aria-label="编辑提示词"]');
      row.querySelector('button[aria-label="删除提示词"]').click();
      const deleted=await until(()=>![...document.querySelectorAll('.snippet-row')].some(el=>el.textContent.includes('浏览器常用提示词')));
      return {isolatedDraft,isolatedFiles,restoredDraft,compactPath,copyWorks,clipboard,editable,deleted};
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
    const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true,
      expression: '(async()=>{' + waitFor + (process.argv.includes('--check-client-runtime') ? interactive : auth) + '})()' });
    featureChecks = result.result.value;
    if (!featureChecks || !Object.values(featureChecks).every(Boolean)) throw Error('Client workflow regression: ' + (result.exceptionDetails?.exception?.description || JSON.stringify(featureChecks)));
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
      click('客户详情'); results.details=await awaitText('禁用模型')&&has('财务汇总')&&has('每运行环境的基础任务槽位数');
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
