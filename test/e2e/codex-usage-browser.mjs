export async function checkQ261223Usage(send, admin) {
  const test = async ({ admin }) => {
    const wait = async (condition, message) => {
      const deadline = performance.now() + 8000;
      while (performance.now() < deadline) {
        const result = condition();
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 45));
      }
      throw Error(message);
    };
    const clickText = (root, label) => [...root.querySelectorAll('button,[role=tab]')].find(e => e.textContent.trim() === label);
    if (admin) {
      (await wait(() => clickText(document,'Codex 用量'), '后台用量入口缺失')).click();
      const panel = await wait(() => document.querySelector('.usage-admin .usage-table'), '后台用量表未显示');
      if (!panel.textContent.includes('客户样本')) throw Error('后台角色统计缺少汇总数据');
      const select = (label, value) => {
        const field = [...document.querySelectorAll('.usage-admin .usage-toolbar label')].find(e => e.textContent.startsWith(label)).querySelector('select');
        field.value = value; field.dispatchEvent(new Event('change', { bubbles: true }));
      };
      select('查看', 'environment');
      await wait(() => panel.textContent.includes('测试环境别名'), '运行环境别名未显示');
      select('查看', 'account');
      await wait(() => panel.textContent.includes('sample@example.test'), '账号名称未显示');
      select('口径', 'credits');
      await wait(() => document.querySelector('.usage-cards dd')?.textContent === '0.625', 'Credits 汇总未显示');
      select('口径', 'usd');
      await wait(() => document.querySelector('.usage-cards dd')?.textContent === '$0.025', '美元汇总未显示');
      (await wait(() => clickText(document, '应用'), '应用按钮未恢复')).click();
      await wait(() => [...document.querySelectorAll('.usage-admin button.is-loading')].some(button => button.textContent.includes('加载中')), '应用缺少加载动画');
      (await wait(() => clickText(document,'官方费率维护'), '后台费率入口缺失')).click();
      await wait(() => document.querySelector('.usage-admin table')?.textContent.includes('gpt-6.2-sol'), '后台费率未显示');
      return { adminUsage: true, rates: true, aliases: true, monetaryViews: true, applying: true };
    }
    (await wait(() => document.querySelector('button[aria-label="设置"]'), '前台设置入口缺失')).click();
    const toggle = await wait(() => document.querySelector('.usage-summary'), '前台消耗明细入口缺失');
    const overlay = document.querySelector('.settings-overlay'), heading = overlay.querySelector('.panel-heading');
    const initialTop = heading.getBoundingClientRect().top;
    overlay.scrollTop = 200;
    await new Promise(requestAnimationFrame);
    if (overlay.scrollTop <= 0 || getComputedStyle(heading).position !== 'fixed' || heading.getBoundingClientRect().top !== initialTop)
      throw Error('设置标题没有在内容滚动时固定');
    overlay.scrollTop = 0;
    await wait(() => toggle.textContent.includes('2,000 TOKEN'), '折叠的 TOKEN 总量未显示');
    toggle.click();
    const panel = await wait(() => document.querySelector('.codex-usage .usage-table'), '展开后缺少模型明细表');
    await wait(() => panel.textContent.includes('动态模型显示名'), '当前模型显示名未从接口加载');
    if (panel.closest('.codex-usage').textContent.includes('Credits')) throw Error('前台泄露计价字段');
    const dateFields = panel.closest('.codex-usage').querySelectorAll('input[type="datetime-local"]');
    dateFields[0].value = '2026-12-21T00:00'; dateFields[1].value = '2026-12-22T00:00';
    for (const field of dateFields) field.dispatchEvent(new Event('input',{bubbles:true}));
    clickText(panel.closest('.codex-usage'),'查询').click();
    await wait(() => panel.textContent.includes('历史模型显示名'), '历史模型显示名被当前模型名称覆盖');
    const session = document.querySelector('.usage-session .el-select__wrapper');
    if (!session?.textContent.includes('全部会话')) throw Error('会话筛选默认值不正确');
    session.click();
    (await wait(() => [...document.querySelectorAll('.el-select-dropdown__item')].find(e => e.textContent.trim() === '会话筛选样本'), '会话筛选缺少已有会话')).click();
    await wait(() => toggle.textContent.includes('1,000 TOKEN'), '前台未按会话筛选');
    const close = clickText(document.querySelector('.settings-overlay'), '返回工作台');
    if (!close) throw Error('没有找到设置关闭入口');
    close.click();
    await wait(() => !document.querySelector('.settings-overlay')?.getClientRects().length, '关闭设置失败');
    const view = await wait(() => clickText(document,'webview'), '静态页面预览入口缺失');
    Object.defineProperty(navigator, 'standalone', { configurable:true, value:true });
    window.open = () => { throw Error('独立应用不应打开外部窗口'); };
    view.click();
    return { clientUsage: true, sessionFilter: true, fixedSettingsHeading: true };
  };
  const r = await send('Runtime.evaluate', { expression: '(' + test.toString() + ')(' + JSON.stringify({admin}) + ')',
    awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  if (!admin) {
    for (let i = 0; i < 60; i++) {
      const probe = await send('Runtime.evaluate', { expression: "location.pathname.startsWith('/alice/webview/') && document.querySelector('main')?.textContent === '同窗口已预览'", returnByValue: true }).catch(() => null);
      if (probe?.result?.value === true) return { ...r.result.value, sameWindowPwa: true };
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error('独立应用没有在当前页面完成已认证的预览导航');
  }
  return r.result.value;
}
