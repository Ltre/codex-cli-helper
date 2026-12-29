export async function checkDailyQuota(send, admin, configured, unverified) {
  const test = async ({ admin, configured, unverified }) => {
    const wait = async (condition, message) => {
      const deadline = performance.now() + 8000;
      while (performance.now() < deadline) {
        const result = condition();
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      throw Error(message);
    };
    const find = (label, root = document) =>
      [...root.querySelectorAll('button')].find(button => !button.disabled && button.getClientRects().length && button.textContent.trim() === label);
    if (admin) {
      (await wait(() => document.querySelector('#tab-codex-pool'), '未显示账号池入口')).click();
      const rows = await wait(() => {
        const result = [...document.querySelectorAll('.pool tbody tr')];
        return result.length === 3 && result;
      }, '未显示三行账号');
      if (document.querySelector('.pool .quota-limit')) throw Error('表格上方仍有全局设置');
      for (const row of rows.slice(0, 2)) {
        row.querySelector('td:nth-child(2)').click();
        await wait(() => row.querySelector('.el-checkbox input').checked, '账号行未勾选');
      }
      rows[2].querySelector('.quota-link').click();
      try {
        (await wait(() => find('应用到已勾选（2）'), '浮层没有显示两个已勾选账号')).click();
      } catch (error) {
        throw Error(error.message + ' / ' + [...document.querySelectorAll('.quota-actions button')]
          .map(button => button.textContent.trim()).join('、'));
      }
      await wait(() => rows[0].querySelector('.quota-link').textContent.includes('16%') &&
        rows[1].querySelector('.quota-link').textContent.includes('16%'), '已勾选账号未更新');
      if (!rows[2].querySelector('.quota-link').textContent.includes('未设置')) throw Error('未勾选账号被修改');
      (await wait(() => find('保存此账号'), '缺少单账号保存')).click();
      await wait(() => rows[2].querySelector('.quota-link').textContent.includes('16%'), '单账号保存未生效');
      return { quotaTargets: true, scopedEditor: true };
    }
    (await wait(() => document.querySelector('button[aria-label="设置"]'), '前台缺少设置入口')).click();
    const settings = await wait(() => {
      const panel = document.querySelector('.settings-overlay');
      return panel?.textContent.includes('81%') && panel;
    }, '官方周额度未显示');
    const threshold = settings.querySelector('.daily-quota');
    if (configured ? !threshold?.textContent.includes('日额度') : !!threshold)
      throw Error('前台阈值状态与配置不一致');
    if (configured) {
      const progress = threshold.querySelector('[role="progressbar"]');
      if (unverified) {
        if (progress || !threshold.textContent.includes('暂无法核对')) throw Error('未核对额度仍显示数值');
        return { dailyThreshold: 'unverified' };
      }
      if (progress?.getAttribute('aria-valuenow') !== '16' || progress?.getAttribute('aria-valuemax') !== '100' ||
          progress.firstElementChild.style.width !== '16%')
        throw Error('日额度没有按 100% 比例尺显示');
      const info = threshold.querySelector('button');
      const content = '日额度：当前Codex账号在今日可用的周额度剩余 16%，由后台调控';
      const tip = () => threshold.querySelector('[role="tooltip"]')?.textContent.trim();
      for (const [type, pointerType] of [['pointerenter', 'mouse'], ['pointerdown', 'touch']]) {
        info.dispatchEvent(new PointerEvent(type, { pointerType }));
        await wait(() => tip() === content, '日额度提示内容不匹配');
        const started = performance.now();
        await wait(() => !tip(), '日额度提示没有自动关闭');
        if (performance.now() - started < 1880 || performance.now() - started > 2300) throw Error('日额度提示关闭时间不正确');
      }
    }
    return { dailyThreshold: configured ? 'shown' : 'hidden' };
  };
  const result = await send('Runtime.evaluate', { expression: '(' + test.toString() + ')(' + JSON.stringify({ admin, configured, unverified }) + ')',
    awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}
