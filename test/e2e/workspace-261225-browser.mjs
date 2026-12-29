export async function checkFollowup(send, url) {
  const evaluate = async (expression, session) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session);
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description);
    return result.result.value;
  };
  const wait = async (expression, session) => {
    for (let count = 0; count < 100; ++count) {
      const value = await evaluate(expression, session);
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 45));
    }
    const state = await evaluate(`({active:document.querySelector('.session.active')?.textContent, tab:document.querySelector('[data-tab][aria-current=page]')?.dataset.tab, files:document.querySelector('.workspace-entries')?.textContent, error:document.querySelector('.files .el-alert')?.textContent, events:window.tapEvents?.slice(-6)})`, session);
    throw Error('Not observed: ' + expression + ' ' + JSON.stringify(state));
  };
  const click = async (selector, text) => {
    const target = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(el => el.getClientRects().length && el.textContent.replace('📁','').trim() === ${JSON.stringify(text)})`;
    await wait(`Boolean(${target})`);
    await evaluate(`${target}.click()`);
  };
  const identity = (name, session) => evaluate(`fetch('/api/fixture-identity',{method:'POST',body:JSON.stringify({identity:'${name}'})}).then(r=>r.json())`, session);
  const active = name => `document.querySelector('.session.active')?.textContent.includes('${name}')`;
  const signedOut = '!location.hash && !document.querySelector(".header-user")';
  const switchPanel = id => evaluate(`document.querySelector('[data-tab=${id}]').click()`);
  await wait(active('已设置的会话'));
  await evaluate(`window.tapEvents=[]; for(const type of ['pointerdown', 'pointerup', 'pointercancel', 'click']) document.addEventListener(type, e=>window.tapEvents.push([e.type, e.target.className, e.target.textContent?.slice(0,16), e.clientX, e.clientY]),true)`);
  for (const [index, dx] of [[1, 0], [0, 6], [1, 9], [0, 3]]) {
    await switchPanel('sessions');
    const point = await wait(`(() => {
      const row = document.querySelectorAll('.session')[${index}];
      const box = row.getBoundingClientRect();
      return {x:box.left+box.width/2, y:box.top+box.height/2};
    })()`);
    const touch = (type, offset) => send('Input.dispatchTouchEvent', { type,
      touchPoints: type === 'touchEnd' ? [] : [{ id: 1, x: point.x + offset, y: point.y + 1 }] });
    await touch('touchStart', 0);
    if (dx) await touch('touchMove', dx);
    await touch('touchEnd');
    await wait(`document.querySelector('.conversation')?.inert === false && ${active(index ? '其他会话' : '已设置的会话')}`);
  }
  if (process.argv.includes('--tap-only')) return { firstTap: true };
  await switchPanel('sessions');
  await evaluate(`document.querySelector('.session.active').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:100,clientY:160}))`);
  await click('.session-context-menu li', '指定工作区目录');
  await wait("document.querySelector('.batch-tree .batch-node')");
  if (!await evaluate("document.querySelector('.batch-dialog .el-button--primary').disabled && !document.querySelector('.batch-tree').textContent.includes('workspace-list')"))
    throw Error('Workspace root still selectable');
  await click('.batch-tree .batch-node', '项目');
  await click('.batch-dialog button', '确认');
  if (process.argv.includes('--q261229-workspace-migration')) {
    await wait("document.querySelector('.el-message-box')?.innerText.includes('.config') && document.querySelector('.el-message-box')?.innerText.includes('工程目录（含全部子项）')");
    await click('.el-message-box__btns button', '取消');
    await wait("!document.querySelector('.el-message-box') && document.querySelector('.batch-dialog .el-button--primary')?.disabled === false");
    if (await evaluate("fetch('/api/sessions/demo-session/workspace').then(res=>res.json()).then(data=>data.path)")) throw Error('Cancellation changed the workspace');
    await click('.batch-dialog button', '确认');
    await click('.el-message-box__btns button', '确认迁移');
  }
  await wait("!document.querySelector('.batch-dialog')");
  await switchPanel('files');
  await click('.file-main-tabs button', '工作区');
  await wait("document.querySelector('.file-main-tabs [aria-pressed=true]')?.textContent === '工作区'");
  await wait("document.querySelector('.workspace-entries button')?.textContent.includes('子目录') && document.querySelector('.workspace-entries')?.getAttribute('aria-busy') === 'false'");
  const target = await evaluate(`new Promise(resolve => requestAnimationFrame(() => {
    const box = document.querySelector('.workspace-entries button').getBoundingClientRect();
    resolve({ x: box.left + box.width / 2, y: box.top + box.height / 2 });
  }))`);
  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 2, ...target }] });
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await wait("document.querySelector('.workspace-entries')?.innerText.includes('文件.txt')");
  await click('.files .toolbar button', '上级');
  await wait("document.querySelector('.workspace-entries button')?.textContent.includes('子目录')");
  await switchPanel('sessions');
  const reopen = async () => {
    await evaluate("document.querySelector('.session.active').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:100,clientY:160}))");
    await click('.session-context-menu li', '指定工作区目录');
    await wait("document.querySelector('.batch-tree .batch-node')?.textContent.includes('工作区根部')");
  };
  await reopen();
  await evaluate("document.querySelector('.batch-tree .batch-node').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:100,clientY:160}))");
  await click('.tree-context', '新建子目录');
  await evaluate("const field = document.querySelector('.batch-inline input'); field.value = '新目录'; field.dispatchEvent(new Event('input',{bubbles:true}))");
  await click('.batch-inline button', '创建');
  await wait("document.querySelector('.batch-path')?.textContent.endsWith('/新目录')");
  await click('.batch-dialog button', '确认');
  await wait("!document.querySelector('.batch-dialog')");
  await reopen();
  await click('.batch-tree .batch-node', '333');
  await click('.batch-dialog button', '确认');
  await wait("!document.querySelector('.batch-dialog')");
  await switchPanel('files');
  await wait("document.querySelector('.workspace-entries button')?.textContent.includes('新建文件夹')");
  const point = await evaluate("(()=>{const box=document.querySelector('.workspace-entries button').getBoundingClientRect();return {x:box.x+box.width/2,y:box.y+box.height/2}})()");
  const press = async clickCount => {
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount });
  };
  await press(1);
  await wait("document.querySelector('.workspace-entries')?.textContent.includes('b')");
  await press(2);
  await wait("document.querySelector('.workspace-entries')?.getAttribute('aria-busy') === 'false'");
  if (!await evaluate("document.querySelector('.breadcrumb-path')?.textContent === '/工作区/新建文件夹' && document.querySelector('.workspace-entries')?.textContent.includes('b')"))
    throw Error('Double click entered a second directory');
  await evaluate("window.existingWorkspaceRow = document.querySelector('.workspace-entries button'); fetch('/api/fixture-workspace-update')");
  await wait("document.querySelector('.workspace-entries')?.textContent.includes('新增.txt')");
  if (!await evaluate("document.querySelector('.workspace-entries button') === window.existingWorkspaceRow"))
    throw Error('Workspace refresh rebuilt the existing row');
  await click('.breadcrumb-path button', '工作区');
  for (const name of ['a','b','c']) await click('.workspace-entries button', name);
  await wait("document.querySelector('.breadcrumb-path')?.textContent === '/工作区/a/b/c'");
  await switchPanel('sessions');
  await evaluate("document.querySelectorAll('.session')[1].click()");
  await wait("!document.querySelector('.workspace-entries') && !document.querySelector('.file-main-tabs').textContent.includes('工作区')");
  await switchPanel('files');
  await wait("document.querySelector('.files .side-scroll')?.innerText.includes('README.md')");
  await click('.file-main-tabs button', '压图');
  await click('.compression-jobs button', '清除');
  await wait("document.querySelector('.el-popconfirm button')");
  const nearby = await evaluate(`(() => {
    const clear = [...document.querySelectorAll('.compression-jobs button')].find(el => el.textContent.trim() === '清除').getBoundingClientRect();
    const dialog = document.querySelector('.el-popconfirm').getBoundingClientRect();
    return dialog.left < clear.right && dialog.right > clear.left && Math.abs(clear.top - dialog.bottom) < 36;
  })()`);
  if (!nearby) throw Error('Confirmation was not anchored to the clear button');
  await click('.el-popconfirm button', '取消');
  if ((await identity('alice')).clearedRecords !== 0) throw Error('Cancel removed a record');
  await click('.compression-jobs button', '清除');
  await click('.el-popconfirm button', '确认');
  await wait("document.querySelector('.compression-jobs')?.innerText.includes('暂无压图任务')");
  if ((await identity('alice')).clearedRecords !== 1) throw Error('Unexpected record count');
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  try {
    await send('Page.navigate', { url }, sessionId);
    await wait("document.querySelector('.header-user')?.innerText.includes('alice')", sessionId);
    await evaluate("localStorage.setItem('codex-web:environment:2',JSON.stringify('c'.repeat(32)))", sessionId);
    await identity('bob', sessionId);
    await evaluate("window.dispatchEvent(new Event('pageshow'))", sessionId);
    await wait("location.hash === '#[env=' + 'b'.repeat(32) + ']' && document.querySelector('.header-user')?.innerText.includes('bob')", sessionId);
    await click('header button', '退出');
    await wait(signedOut);
    await wait(signedOut, sessionId);
    if ((await identity('alice')).logoutCalls !== 2) throw Error('Stale logout did not retry exactly once');
    await send('Page.bringToFront');
    await send('Page.reload');
    await wait("document.querySelector('.header-user')?.innerText.includes('alice')");
    await wait("!document.hidden && location.hash.startsWith('#[env=')");
    await identity('expired');
    await evaluate("window.dispatchEvent(new Event('pageshow'))");
    await wait(signedOut);
    return { firstTap: true, childOnly: true, workspaceBrowser: true, isolatedTabs: true, confirmRecord: true, switchIdentity: true, staleLogout: true, passiveLogout: true, expired: true };
  } finally {
    await send('Target.closeTarget', { targetId });
  }
}
