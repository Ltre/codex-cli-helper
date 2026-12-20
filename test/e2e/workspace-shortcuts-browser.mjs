export async function checkWorkspaceShortcuts(send) {
  const { exceptionDetails, result } = await send('Runtime.evaluate', {
    expression: '(' + (async () => {
      const visible = element => element?.getClientRects().length && getComputedStyle(element).visibility !== 'hidden';
      const waitFor = async (read, message) => {
        const deadline = performance.now() + 4500;
        while (performance.now() < deadline) {
          const result = read();
          if (result) return result;
          await new Promise(resolve => setTimeout(resolve, 35));
        }
        throw Error(message);
      };
      const check = (condition, message) => { if (!condition) throw Error(message); };
      const history = await waitFor(() => {
        const pane = document.querySelector('.conversation-history');
        return pane && pane.scrollHeight > pane.clientHeight + 100 && pane;
      }, '未加载可滚动的会话');
      history.scrollTop = Math.max(0, history.scrollHeight - history.clientHeight - 95);
      history.dispatchEvent(new Event('scroll'));
      const latest = await waitFor(() => document.querySelector('.conversation-follow'), '回底按钮未显示');
      const composer = document.querySelector('.composer');
      const gap = () => composer.getBoundingClientRect().top - latest.getBoundingClientRect().bottom;
      const reduced = gap();
      const originalStyle = document.createElement('style');
      originalStyle.textContent = '.conversation > .conversation-follow { margin-bottom: 4px } .conversation:has(> .conversation-follow) > .composer { margin-top: 18px }';
      document.head.append(originalStyle);
      const original = gap();
      originalStyle.remove();
      check(Math.abs(reduced - original * 0.4) < 0.15, '回底按钮间距比例错误 ' + reduced + '/' + original);
      latest.click();
      await waitFor(() => !document.querySelector('.conversation-follow'), '回底后按钮未消失');

      const select = document.querySelector('.environment-switch');
      const label = () => select.querySelector('.el-select__placeholder')?.textContent?.trim();
      const rememberedEnvironment = () => localStorage.getItem('codex-web:environment:1');
      const currentEnvironment = label();
      const rememberedBefore = rememberedEnvironment();
      check(currentEnvironment === '开发环境' && rememberedBefore, '初始环境尚未加载');
      const options = () => [...document.querySelectorAll('.el-select-dropdown__item')].filter(visible);
      select.querySelector('.el-select__wrapper').click();
      const opened = await waitFor(() => options().length === 3 && options(), '运行环境选单未打开');
      check(opened.at(-1).textContent.trim() === '管理...', '管理入口未在最后');
      opened.at(-1).click();
      const dialog = title => [...document.querySelectorAll('.el-dialog.is-fullscreen')].find(dialog =>
        visible(dialog) && dialog.querySelector('.el-dialog__title')?.textContent === title);
      const overview = await waitFor(() => {
        const overview = dialog('运行环境槽位');
        return overview?.querySelector('.runtime-application-row button') && overview;
      }, '全屏运行环境槽位总览未打开');
      [...overview.querySelectorAll('button')].find(button => button.textContent.trim() === '购买 / 调整槽位').click();
      const purchase = await waitFor(() => [...document.querySelectorAll('.el-dialog.is-fullscreen')].find(dialog =>
        visible(dialog) && dialog.querySelector('.el-dialog__title')?.textContent === '购买 / 调整运行环境槽位' &&
        dialog.querySelector('.runtime-slot-columns.purchase .el-table__row')), '全屏购买面板未加载报价');
      check(label() === currentEnvironment && rememberedEnvironment() === rememberedBefore, '打开管理面板改变了运行环境');
      purchase.querySelector('.el-dialog__headerbtn').click();
      await waitFor(() => !visible(purchase), '购买面板没有关闭');
      select.querySelector('.el-select__wrapper').click();
      const other = await waitFor(() => options().find(row => row.textContent.trim() === '复核环境'), '未找到复核运行环境');
      other.click();
      await waitFor(() => label() === '复核环境' && rememberedEnvironment() !== rememberedBefore, '原有环境切换不可用');

      document.querySelector('.milk-balance').click();
      const link = await waitFor(() => document.querySelector('a[href="#milk-jar"]'), '奶粉记录中没有奶粉罐链接');
      check(link.parentElement.textContent.includes('账面 450g · 冻结 65g · 可用 385g'), '记录摘要缺少余额数据');
      check(getComputedStyle(link).fontWeight === '700' && getComputedStyle(link).textDecorationLine.includes('underline'), '奶粉罐链接缺少强调');
      link.click();
      const card = await waitFor(() => {
        const card = document.querySelector('#milk-jar');
        return visible(card) && card.querySelector('.composer-glow.tracing') && card;
      }, '奶粉罐没有滚动并播放边框特效');
      const settings = document.querySelector('.settings-overlay');
      const bounds = card.getBoundingClientRect();
      check(settings.scrollTop > 0 && bounds.top < settings.getBoundingClientRect().bottom && bounds.bottom > settings.getBoundingClientRect().top, '奶粉罐未滚动到可见区域');
      await new Promise(resolve => setTimeout(resolve, 4200));
      check(card.querySelector('.composer-glow.tracing'), '光龙提前停止');
      await waitFor(() => !card.querySelector('.composer-glow.tracing'), '光龙没有自动停止');
      return { gap: reduced, originalGap: original, purchase: true, switchEnvironment: true, milkJar: true, highlightCompleted: true };
    }).toString() + ')()',
    returnByValue: true, awaitPromise: true,
  });
  if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
  return result.value;
}
