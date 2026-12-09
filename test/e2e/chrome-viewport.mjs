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
  const image = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(screenshot, Buffer.from(image.data, 'base64'));
  const dom = await send('Runtime.evaluate', { expression: 'document.documentElement.outerHTML', returnByValue: true });
  process.stdout.write(dom.result.value);
  if (featureChecks) process.stdout.write('\nR01_FEATURE_CHECKS=' + JSON.stringify(featureChecks) + '\n');
  await send('Browser.close').catch(() => {});
} finally { socket?.close(); child.kill(); }
