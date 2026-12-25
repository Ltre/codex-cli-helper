import assert from 'node:assert/strict';

export async function checkWebview(send, handoff = false) {
  const sessions = new Map();
  const read = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  async function inFrame(expression) {
    const { frameTree } = await send('Page.getFrameTree');
    const frame = frameTree.childFrames?.find(item => item.frame.url.includes('/_webview/frame'));
    const params = { expression, returnByValue: true, awaitPromise: true };
    let session;
    try {
      if (frame) {
        const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frame.frame.id, worldName: 'webview-check' });
        params.contextId = executionContextId;
      } else {
        const { targetInfos } = await send('Target.getTargets');
        const target = targetInfos.find(item => item.type === 'iframe' && item.url.includes('/_webview/frame'));
        if (!target) return null;
        if (!sessions.has(target.targetId)) {
          const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
          sessions.set(target.targetId, sessionId);
        }
        session = sessions.get(target.targetId);
      }
      const result = await send('Runtime.evaluate', params, session);
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    } catch (error) {
      if (/context|session.*closed|No target|Target closed/i.test(error.message)) return null;
      throw error;
    }
  }
  async function waitFor(check, description) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const result = await check();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const state = await inFrame(`JSON.stringify({
      dataset:{...document.body.dataset}, title:document.querySelector('h1')?.textContent,
      image:document.querySelector('#picture')?.naturalWidth, scripts:[...document.scripts].map(x=>({type:x.type,src:x.src}))
    })`).catch(() => '');
    throw new Error(description + ' · ' + await read('document.body.textContent') + ' · ' + state);
  }
  if (handoff) {
    await waitFor(() => read("!!document.querySelector('#handoff')"), '外部应用入口未加载');
    await read("document.querySelector('#handoff').click()");
    await waitFor(() => read("!!document.querySelector('#preview')").catch(() => false), '外部站点未加载');
    await read("document.querySelector('#preview').click()");
    await waitFor(() => read("new URLSearchParams(location.search).get('_wv_resume') === '1'").catch(() => false), 'Strict Cookie 跨站导航未从同站复验后恢复');
  }
  const result = await waitFor(() => inFrame(`(async () => {
    if (document.body.dataset.json !== 'ok' || !document.querySelector('#picture')?.complete) return null;
    await document.fonts.ready;
    return { heading: document.querySelector('h1').textContent, color: getComputedStyle(document.querySelector('h1')).color,
      picture: document.querySelector('#picture').naturalWidth, font: [...document.fonts].some(face => face.status === 'loaded'),
      classic: document.body.dataset.classic, inline: document.body.dataset.inline,
      isolated: document.body.dataset.isolation, networkBlocked: document.body.dataset.networkBlocked };
  })()`), 'HTML、模块或目录资源未加载');
  assert.deepEqual(result, { heading: '模块就绪', color: 'rgb(21, 70, 130)', picture: 24, font: true,
    classic: 'ok', inline: 'ok', isolated: 'true', networkBlocked: 'yes' });
  const prefix = await read("location.pathname.replace(/[^/]+$/, '')");
  await inFrame("document.querySelector('#next').click()");
  await waitFor(() => inFrame("document.querySelector('#detail')?.textContent"), 'HTM 子页面未打开');
  assert.equal(await read('location.pathname'), prefix + 'pages/detail.htm');
  await inFrame("document.querySelector('a').click()");
  await waitFor(() => inFrame("document.querySelector('#vector')?.textContent"), '相对路径返回失败');
  await inFrame("document.querySelector('#vector').click()");
  await waitFor(() => inFrame("document.querySelector('svg')?.dataset.ran"), 'SVG 脚本未执行');
  assert.equal(await read('location.pathname'), prefix + 'assets/image.SvG');
  assert.deepEqual(await read("fetch('/fixture-observed').then(response => response.json())"), { outside: 0 });
  return { ...result, htm: true, svg: true, scopedNavigation: true };
}
