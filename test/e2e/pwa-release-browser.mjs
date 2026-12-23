export async function checkPwaRelease(send) {
  const evaluate = async fn => {
    const { exceptionDetails, result } = await send('Runtime.evaluate', {
      awaitPromise: true, returnByValue: true, expression: '(' + fn.toString() + ')()',
    });
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const first = await evaluate(async () => {
    const { wait } = await import('/fixture-pwa.mjs');
    await wait(() => navigator.serviceWorker.controller, '首版没有接管页面');
    const first = document.querySelector('meta[name="codex-web-build"]').content;
    await fetch('/fixture-pwa/bad', { method: 'POST' });
    document.dispatchEvent(new Event('visibilitychange'));
    await wait(async () => (await fetch('/fixture-pwa/stats').then(response => response.json())).blocked, '没有测试到核心资源下载失败');
    await wait(async () => !(await navigator.serviceWorker.getRegistration()).installing, '损坏的版本未结束安装');
    if (document.querySelector('.web-update')) throw Error('损坏的版本出现了更新按钮');
    if (document.querySelector('meta[name="codex-web-build"]').content !== first) throw Error('页面被自动刷新');
    const root = await fetch('/').then(response => response.text());
    if (root.includes(first)) throw Error('夹具未切换服务器版本');
    await fetch('/fixture-pwa/good', { method: 'POST' });
    document.dispatchEvent(new Event('visibilitychange'));
    await wait(() => document.querySelector('.web-update'), '修复资源后未发现更新');
    if (document.querySelector('meta[name="codex-web-build"]').content !== first) throw Error('就绪后页面被自动刷新');
    return first;
  });
  await evaluate(() => fetch('/fixture-pwa/delay-shell', { method: 'POST' }).then(response => response.ok));
  const began = Date.now();
  await evaluate(() => { document.querySelector('.web-update').click(); });
  let actual;
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    try {
      actual = await evaluate(() => document.querySelector('meta[name="codex-web-build"]')?.content);
      if (actual && actual !== first) break;
    } catch { /* The old execution context is replaced during reload. */ }
    await new Promise(resolve => setTimeout(resolve, 65));
  }
  if (!actual || actual === first) throw Error('点击后未加载已验证的新版');
  const updateMs = Date.now() - began;
  if (updateMs >= 2200) throw Error('已安装的新版仍在等待网络首页：' + updateMs + ' ms');
  const cacheClean = await evaluate(async () => {
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      if ((await cache.keys()).some(request => new URL(request.url).pathname.startsWith('/api/'))) return false;
    }
    return true;
  });
  if (!cacheClean) throw Error('业务接口进入了静态缓存');
  return { firstInstalled: true, badVersionRejected: true, updatedByClick: true, apiNotCached: true, updateMs };
}
