import { writeFile } from 'node:fs/promises';

export async function checkClientTheme(send, screenshot) {
  const evaluate = async (argument, action) => {
    const result = await send('Runtime.evaluate', { returnByValue: true, awaitPromise: true,
      expression: `(${action})(${JSON.stringify(argument)})` });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  const controls = await evaluate(null, async () => {
    if (document.documentElement.dataset.theme !== 'mercury-gray-3') throw Error('首次进入未默认使用银霁');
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
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
  await evaluate(null, async () => {
    const deadline = performance.now() + 4000;
    while (performance.now() < deadline) {
      if (document.querySelector('.conversation-history .message:not(.user)') && document.querySelector('.file-head')) return;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw Error('会话示例尚未加载');
  });
  const geometry = () => evaluate(null, () => {
    return ['.app-header', '.workspace', '.session', '.conversation', '.message', '.composer', '.composer textarea',
      '.files', '.files > .toolbar', '.files > .upload', '.file-head']
      .map(selector => {
        const element = document.querySelector(selector);
        if (!element) throw Error('布局控件尚未载入 ' + selector);
        const { x, y, width, height } = element.getBoundingClientRect();
        return [x, y, width, height].map(value => Math.round(value * 10) / 10);
      });
  });
  const uploadGap = () => evaluate(null, () => {
    const upload = document.querySelector('.files > .upload');
    return upload.getBoundingClientRect().top - upload.previousElementSibling.getBoundingClientRect().bottom;
  });
  const composerLayout = await evaluate(null, () => {
    const composer = document.querySelector('.composer');
    const controls = [...composer.querySelectorAll('.composer-options .el-select__wrapper')];
    const buttons = [...composer.querySelectorAll('.composer-tools button.el-button')].filter(el => el.checkVisibility());
    const bounds = controls.map(el => el.getBoundingClientRect());
    const context = composer.querySelector('.composer-context').getBoundingClientRect();
    const speed = composer.querySelector('.composer-speed').getBoundingClientRect();
    const editor = composer.querySelector('textarea');
    const style = getComputedStyle(editor);
    const lines = (editor.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) / parseFloat(style.lineHeight);
    const controlHeights = bounds.map(rect => rect.height);
    const buttonHeights = buttons.map(button => button.getBoundingClientRect().height);
    const desktopMercury = innerWidth >= 1280 && document.documentElement.dataset.theme === 'mercury-gray-3';
    const expectedControl = desktopMercury ? 40 : 28;
    const expectedButton = desktopMercury ? 40 : 30;
    if (bounds.length !== 3 || controlHeights.some(height => height !== expectedControl)) throw Error('输入框的三个下拉框高度不正确 ' + controlHeights.join(','));
    if (!buttons.length || buttonHeights.some(height => height !== expectedButton)) throw Error('输入框底部按钮高度不正确 ' + buttonHeights.join(','));
    if (lines < 3.95 || bounds.some(rect => rect.right > context.left || rect.right > speed.left)) throw Error('文字区高度不足或圆弧、闪电与下拉框重叠');
    return { controlHeights, buttonHeights, lines: Math.round(lines * 10) / 10 };
  });
  const colors = {};
  let initialGeometry;
  let mercuryGeometry;
  let mercuryTargets;
  const themes = ['blue-glass', 'desert', 'night', 'classic', 'mercury-gray', 'mercury-gray-2', 'mercury-gray-3'];
  for (const key of themes) {
    colors[key] = await evaluate(key, async choice => {
      document.querySelector('.client-header button[aria-label="设置"]').click();
      const themeGroup = document.querySelector('[aria-labelledby="client-theme-heading"]');
      const labels = [...themeGroup.querySelectorAll('.el-radio-button__inner')].map(label => label.textContent.trim());
      if (labels.join(',') !== '银霁,水银灰·I,水银灰·II,蓝玻璃,经典,沙漠,暗夜') throw Error('主题顺序错误');
      const el = document.querySelector(`input[type="radio"][value="${choice}"]`);
      el.click();
      await new Promise(requestAnimationFrame);
      if ((document.documentElement.dataset.theme || 'classic') !== choice) throw Error('主题切换未应用');
      const settings = document.querySelector('.settings-overlay');
      const style = getComputedStyle(settings);
      const settingColor = style.backgroundColor;
      if (choice === 'blue-glass' && !style.backgroundImage.includes('gradient')) throw Error('蓝玻璃设置背景缺少高光');
      if (choice.startsWith('mercury-gray') && !style.backgroundImage.includes('gradient')) throw Error('水银灰样式未应用到设置');
      const done = [...settings.querySelectorAll('button')].find(button => button.textContent.includes('返回工作台'));
      done.click();
      await new Promise(requestAnimationFrame);
      await new Promise(resolve => setTimeout(resolve, 220));
      const composerStyle = getComputedStyle(document.querySelector('.composer'));
      if (choice === 'blue-glass' && (!composerStyle.backgroundImage.includes('gradient') || !composerStyle.boxShadow.includes('inset'))) throw Error('蓝玻璃输入框缺少玻璃边缘');
      if (choice === 'mercury-gray' || choice === 'mercury-gray-2') {
        const folder = document.querySelector('.file-folder-icon');
        const selectedFileTab = document.querySelector('.file-main-tabs [aria-pressed="true"]');
        const uploadStyle = getComputedStyle(document.querySelector('.files > .upload'));
        const secondVariant = choice === 'mercury-gray-2';
        if (getComputedStyle(folder).fill !== 'rgb(102, 120, 143)' || getComputedStyle(selectedFileTab).color !== 'rgb(255, 255, 255)' ||
            uploadStyle.borderTopStyle !== (secondVariant ? 'solid' : 'dashed') ||
            !composerStyle.backgroundImage.includes(secondVariant ? 'radial-gradient' : 'linear-gradient'))
          throw Error('水银灰原版和水银灰2的边线或高光不正确');
      }
      if (choice === 'mercury-gray-3') {
        const uploadStyle = getComputedStyle(document.querySelector('.files > .upload'));
        const folder = document.querySelector('.file-folder-icon path + path');
        if (!composerStyle.backgroundImage.includes('radial-gradient') || !composerStyle.boxShadow.includes('inset') ||
            uploadStyle.borderTopStyle !== 'solid' || !getComputedStyle(folder).fill.includes('#mercury-folder-front'))
          throw Error('水银灰3的层次或文件夹渐变未应用');
      }
      return [settingColor, composerStyle.backgroundColor, composerStyle.backgroundImage];
    });
    if (key === 'mercury-gray-3') {
      mercuryGeometry = await evaluate(null, () => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const header = rect('.app-header'), conversation = rect('.workspace > .conversation'), files = rect('.workspace > .files');
        const context = rect('.composer-context'), options = rect('.composer-options .el-select:last-child');
        if (options.right > context.left) throw Error('水银灰3的输入框下拉框和上下文图标重叠');
        if (innerWidth === 1760 &&
            (Math.abs(header.height - 70) > 1 || Math.abs(conversation.left - 384) > 2 || Math.abs(files.left - 1246) > 2))
          throw Error('水银灰3桌面栏宽或顶栏高度与设计基准不符');
        if (innerWidth <= 900 && (header.height !== 56 || Math.abs(conversation.width - innerWidth) > 1 ||
            !document.querySelector('.mobile-tabs').checkVisibility())) throw Error('水银灰3改变了手机导航');
        return [header.height, conversation.left, files.left, conversation.width].map(value => Math.round(value));
      });
    } else if (!initialGeometry) {
      initialGeometry = await geometry();
      if (Math.abs(await uploadGap() - 6) > 0.1) throw Error('上传入口与工具栏间距应为 6px');
    } else {
      const current = await geometry();
      if (JSON.stringify(current) !== JSON.stringify(initialGeometry)) {
        throw Error(`主题 ${key} 改变了原有组件的大小或位置: ${JSON.stringify({ initialGeometry, current })}`);
      }
    }
    if (key !== 'classic' && screenshot) {
      await evaluate(null, async () => {
        const deadline = performance.now() + 3000;
        while (performance.now() < deadline) {
          const message = document.querySelector('.conversation-history .message:not(.user)');
          if (message?.textContent.trim() && message.checkVisibility()) return;
          await new Promise(resolve => setTimeout(resolve, 40));
        }
        throw Error('截图前会话示例尚未渲染');
      });
      if (key === 'mercury-gray-3') await evaluate(null, async () => {
        const history = document.querySelector('.conversation-history');
        history.scrollTop = history.scrollHeight;
        const editor = document.querySelector('.composer textarea');
        editor.value = '请继续核对项目清单。';
        editor.dispatchEvent(new Event('input', { bubbles: true }));
        const submit = document.querySelector('.composer button[type="submit"]');
        const style = getComputedStyle(submit);
        const deadline = performance.now() + 3000;
        while (performance.now() < deadline) {
          if (!submit.disabled && style.color === 'rgb(255, 255, 255)' &&
              style.backgroundImage.includes('gradient') && style.boxShadow.includes('inset')) return;
          await new Promise(resolve => setTimeout(resolve, 40));
        }
        throw Error('水银灰3发送按钮的启用态或边缘层次不正确 ' +
          JSON.stringify({ disabled: submit.disabled, color: style.color, shadow: style.boxShadow }));
      });
      const image = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      await writeFile(screenshot.replace(/\.png$/i, `-${key}.png`), Buffer.from(image.data, 'base64'));
      if (key === 'mercury-gray-3') mercuryTargets = await evaluate(null, () => {
        const selectors = ['.new-session', '.session.active', '.message:not(.user)', '.composer',
          '.file-main-tabs [aria-pressed="true"]', '.composer button[type="submit"]'];
        const targets = selectors.map(selector => {
          const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
          return [x, y, width, height].map(Math.round);
        });
        const editor = document.querySelector('.composer textarea');
        editor.value = '';
        editor.dispatchEvent(new Event('input', { bubbles: true }));
        return targets;
      });
    }
  }
  if (new Set(Object.values(colors).map(pair => pair.join(','))).size !== themes.length) throw Error('主题界面未使用各自的背景');
  const waitForSavedTheme = (expected = 'mercury-gray-3') => evaluate(expected, async target => {
    const deadline = performance.now() + 7000;
    while (performance.now() < deadline) {
      if ((document.documentElement.dataset.theme || 'classic') === target && document.querySelector('.composer') &&
          localStorage.getItem('codex-web:client-theme') === JSON.stringify(target)) return;
      await new Promise(resolve => setTimeout(resolve, 45));
    }
    throw Error('重新载入时未保留用户已选的主题 ' + target);
  });
  const url = await evaluate(null, () => location.href);
  await send('Page.reload');
  await waitForSavedTheme('mercury-gray-3');
  await send('Page.navigate', { url: 'about:blank' });
  await send('Page.navigate', { url });
  await waitForSavedTheme('mercury-gray-3');
  // 确认已有其他主题偏好的设备不会被新默认值覆盖
  await evaluate(null, () => { localStorage.setItem('codex-web:client-theme', JSON.stringify('blue-glass')); });
  await send('Page.reload');
  await waitForSavedTheme('blue-glass');
  await evaluate(null, () => { localStorage.setItem('codex-web:client-theme', JSON.stringify('mercury-gray-3')); });
  return { wallet, sameGeometry: true, allThemeColors: true, persisted: true, uploadGap: await uploadGap(), composerLayout, mercuryGeometry, mercuryTargets };
}
