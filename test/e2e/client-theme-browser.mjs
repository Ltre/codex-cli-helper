import { writeFile } from 'node:fs/promises';

export async function checkClientTheme(send, screenshot) {
  const evaluate = async (argument, action) => {
    const result = await send('Runtime.evaluate', { returnByValue: true, awaitPromise: true,
      expression: `(${action})(${JSON.stringify(argument)})` });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  const controls = await evaluate(null, async () => {
    const balance = document.querySelector('.milk-balance');
    const rect = balance.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...controls });
  const wallet = await evaluate(null, async () => {
    const until = async (read, message) => {
      const deadline = performance.now() + 4000;
      while (performance.now() < deadline) {
        if (read()) return;
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      throw Error(message);
    };
    const balance = document.querySelector('.milk-balance');
    const tip = () => document.querySelector('.wallet-summary-popper');
    await until(() => tip()?.textContent.includes('385 g') && tip().checkVisibility(), '没有显示实时余额详情');
    const summary = document.querySelector('.wallet-summary');
    const rows = [...summary.children].map(row => row.textContent.replace(/\s+/g, ''));
    if (JSON.stringify(rows) !== JSON.stringify(['账面450g', '冻结65g', '可用385g'])) throw Error(rows.join(', '));
    if (getComputedStyle(tip()).pointerEvents !== 'none') throw Error('余额详情会拦截指针');
    balance.click();
    const dialog = () => [...document.querySelectorAll('.el-dialog')].find(el => el.checkVisibility() && el.textContent.includes('奶粉记录'));
    await until(() => dialog()?.textContent.includes('测试页 1'), '原余额点击没有打开流水');
    dialog().querySelector('.btn-next').click();
    await until(() => dialog()?.textContent.includes('测试页 2'), '奶粉流水第二页未加载');
    dialog().querySelector('.el-dialog__headerbtn').click();
    await until(() => !dialog(), '奶粉流水未关闭');
    return true;
  });
  const geometry = () => evaluate(null, () => {
    return ['.app-header', '.workspace', '.session', '.conversation', '.composer', '.composer textarea', '.files']
      .map(selector => {
        const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
        return [x, y, width, height].map(value => Math.round(value * 10) / 10);
      });
  });
  const classic = await geometry();
  const colors = {};
  for (const key of ['desert', 'night', 'classic', 'night']) {
    colors[key] = await evaluate(key, async choice => {
      document.querySelector('.client-header button[aria-label="设置"]').click();
      const el = document.querySelector(`input[type="radio"][value="${choice}"]`);
      el.click();
      await new Promise(requestAnimationFrame);
      if ((document.documentElement.dataset.theme || 'classic') !== choice) throw Error('主题切换未应用');
      const settings = document.querySelector('.settings-overlay');
      const style = getComputedStyle(settings);
      const settingColor = style.backgroundColor;
      const done = [...settings.querySelectorAll('button')].find(button => button.textContent.includes('返回工作台'));
      done.click();
      await new Promise(requestAnimationFrame);
      return [settingColor, getComputedStyle(document.querySelector('.composer')).backgroundColor];
    });
    if (JSON.stringify(await geometry()) !== JSON.stringify(classic)) throw Error(`主题 ${key} 改变了原有组件的大小或位置`);
    if (key !== 'classic' && screenshot) {
      const image = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      await writeFile(screenshot.replace(/\.png$/i, `-${key}.png`), Buffer.from(image.data, 'base64'));
    }
  }
  if (new Set(Object.values(colors).map(pair => pair.join(','))).size !== 3) throw Error('主题界面未使用各自的背景');
  await send('Page.reload');
  await evaluate(null, async () => {
    const deadline = performance.now() + 7000;
    while (performance.now() < deadline) {
      if (document.documentElement.dataset.theme === 'night' && document.querySelector('.composer')) return;
      await new Promise(resolve => setTimeout(resolve, 45));
    }
    throw Error('刷新后未恢复暗夜');
  });
  return { wallet, sameGeometry: true, allThemeColors: true, persisted: true };
}
