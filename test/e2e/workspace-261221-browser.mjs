export async function checkComposerControls(send) {
  const { exceptionDetails, result } = await send('Runtime.evaluate', {
    expression: '(' + (() => {
      const composer = document.querySelector('.composer');
      const chooser = composer?.querySelector('.composer-output-dir');
      if (!chooser) throw Error('基准目录入口缺失');
      const theme = document.documentElement.dataset.theme;
      const options = composer.querySelector('.composer-options');
      const selects = [...options.querySelectorAll('.el-select__wrapper')];
      const controls = [chooser, ...selects];
      if (theme === 'mercury-gray-3') controls.push(...composer.querySelectorAll('.composer-tools .el-button, .composer-context, .composer-speed'));
      const height = theme === 'mercury-gray-3' ? (innerWidth >= 1280 ? 35.2 : 26.4) : 28;
      if (selects.length !== 3 || controls.some(control => control.getClientRects().length && Math.abs(control.getBoundingClientRect().height - height) > .05)) {
        throw Error('输入框内按钮和下拉框高度不一致');
      }
      const bounds = chooser.getBoundingClientRect();
      const policy = selects[0].getBoundingClientRect();
      const context = composer.querySelector('.composer-context').getBoundingClientRect();
      const speed = composer.querySelector('.composer-speed').getBoundingClientRect();
      if (!options.contains(chooser) || bounds.left < composer.getBoundingClientRect().left || bounds.right > policy.left || bounds.top !== policy.top) {
        throw Error('基准目录按钮没有位于输入框左上角');
      }
      if (selects.some(select => select.getBoundingClientRect().right > context.left) || context.right > speed.left) {
        throw Error('下拉框与上下文或加速推理按钮重叠');
      }
      return { theme, width: innerWidth, height, directoryAtTopLeft: true };
    }).toString() + ')()',
    returnByValue: true,
  });
  if (exceptionDetails || !result.value) throw Error(exceptionDetails?.exception?.description ?? '输入框控件验收失败');
  return result.value;
}

export async function checkQ261221(send) {
  const { exceptionDetails, result } = await send('Runtime.evaluate', {
    expression: '(' + (async () => {
      const visible = element => element?.getClientRects().length && getComputedStyle(element).visibility !== 'hidden';
      const button = (text, root = document) => [...root.querySelectorAll('button')].find(el => visible(el) && el.textContent.trim() === text);
      const wait = async (get, message) => {
        const deadline = performance.now() + 6500;
        while (performance.now() < deadline) {
          const value = get();
          if (value) return value;
          await new Promise(resolve => setTimeout(resolve, 40));
        }
        throw Error(message);
      };
      const dialog = title => [...document.querySelectorAll('.el-dialog')].find(el =>
        visible(el) && el.querySelector('.el-dialog__title')?.textContent === title);
      (await wait(() => button('查看已发'), '查看已发入口缺失')).click();
      const sent = await wait(() => [...document.querySelectorAll('button')].find(el => visible(el) && el.textContent.trim().startsWith('请检查项目结构') && el.textContent.trim().endsWith('...')), '消息摘要没有显示');
      if ([...sent.textContent.trim().slice(0, -3)].length !== 15) throw Error('摘要字符数量与要求不一致');
      sent.click();
      await wait(() => document.querySelector('.message.user .composer-glow.tracing'), '已发消息未定位或未播放光龙');
      const chooserButton = () => document.querySelector('.composer-output-dir:not(.locked)');
      const chooser = await wait(chooserButton, '基准目录入口缺失');
      const badge = () => chooser.querySelector('.composer-directory-check');
      if (badge()) throw Error('未指定时仍显示对勾');
      const chooseItem = text => [...document.querySelectorAll('.el-dropdown-menu__item')].find(el => visible(el) && el.textContent.trim() === text);
      async function openPicker() {
        chooser.click();
        (await wait(() => chooseItem('指定产物保存基准目录'), '指定菜单未打开')).click();
        return wait(() => dialog('指定产物保存基准目录'), '目录选择器未打开');
      }
      let tree = await openPicker();
      const info = tree.querySelector('button[aria-label="指定基准目录使用说明"]');
      const note = tree.querySelector('.base-directory-note');
      if (!info || !note || info.getBoundingClientRect().right > note.getBoundingClientRect().left) {
        throw Error('说明按钮未显示在提示左侧');
      }
      info.click();
      const guide = await wait(() => {
        const panel = document.querySelector('.base-directory-guide');
        return visible(panel) && panel;
      }, '基准目录说明面板未打开');
      if (!guide.textContent.includes('项目输出/reports/summary.txt') || !guide.textContent.includes('上下文摘要')) {
        throw Error('基准目录说明面板未显示机制和注意事项');
      }
      info.click();
      const node = name => wait(() => [...tree.querySelectorAll('.batch-node')].find(row => visible(row) && row.textContent.trim().endsWith(name)), `目录树未显示${name}`);
      async function createFolder(name, path) {
        const form = await wait(() => tree.querySelector('.batch-inline'), '新建目录表单未打开');
        const input = form.querySelector('input');
        input.value = name;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        button('创建', form).click();
        await wait(() => tree.querySelector('.batch-path').textContent.trim() === '/' + path &&
          tree.querySelector('.batch-node.node-selected')?.textContent.trim().endsWith(name), '新建目录没有自动展开并选中');
      }
      (await node('src')).click();
      button('在所选目录新建子目录', tree).click();
      await createFolder('交付资料', 'src/交付资料');
      if (chooser.title !== '未指定基准目录' || badge()) throw Error('创建目录时提前保存了基准目录');
      button('取消', tree.querySelector('.el-dialog__footer')).click();
      await wait(() => !dialog('指定产物保存基准目录'), '目录选择器未关闭');
      tree = await openPicker();
      (await node('src')).click();
      const nested = await node('交付资料');
      nested.closest('.el-tree-node__content').dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: 600, clientY: 250,
      }));
      (await wait(() => button('新建子目录', tree), '目录行右键菜单未打开')).click();
      const selectedPath = 'src/交付资料/第二层';
      await createFolder('第二层', selectedPath);
      button('确认', tree).click();
      await wait(() => chooser.title === '/' + selectedPath && badge(), '指定值没有保存到当前会话或没有显示对勾');
      const editor = document.querySelector('.composer-editor textarea');
      async function submit(text) {
        editor.value = text;
        editor.dispatchEvent(new Event('input', { bubbles: true }));
        editor.form.requestSubmit();
        await wait(() => editor.value === '', '验收消息未完成发送');
      }
      await submit('第一次保存');
      await submit('第二次保存');
      const restoredChooser = await wait(chooserButton, '任务完成后未恢复基准目录按钮');
      if (restoredChooser.title !== '/' + selectedPath || !restoredChooser.querySelector('.composer-directory-check')) throw Error('发送后未保留目录或对勾');
      restoredChooser.click();
      (await wait(() => chooseItem('清除指定值'), '缺少清除入口')).click();
      await wait(() => restoredChooser.title === '未指定基准目录' && !restoredChooser.querySelector('.composer-directory-check'), '清除指定值后仍显示对勾');
      await submit('恢复默认保存');
      const dirs = await (await fetch('/api/fixture/q261221-1')).json();
      if (JSON.stringify(dirs) !== JSON.stringify([selectedPath, selectedPath, null])) throw Error('发送时未正确继承或清除基准目录');
      const file = await wait(() => [...document.querySelectorAll('.files .file')].find(row => row.querySelector('.file-name')?.textContent.trim() === 'src'), '网盘目录不存在');
      file.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1000, clientY: 200 }));
      (await wait(() => button('批量压缩到JPG', document.querySelector('.file-context-menu') ?? document), '缺少压图菜单项')).click();
      const compression = await wait(() => dialog('批量压缩到JPG'), '压图对话框未打开');
      if (!compression.textContent.includes('100%') || !compression.textContent.includes('90%')) throw Error('压图默认参数错误');
      button('开始压缩', compression).click();
      (await wait(() => button('最小化'), '没有显示压图进度')).click();
      await wait(() => document.querySelector('.compression-jobs')?.textContent.includes('排队中'), '压图标签页没有显示任务');
      return { sentHistory: true, baseDirectoryPicker: true, baseDirectoryHelp: true, createBaseDirectoryByButtonAndContextMenu: true, rememberedBaseDirectory: true, clearBaseDirectory: true, compressionQueue: true };
    }).toString() + ')()',
    awaitPromise: true, returnByValue: true,
  });
  if (exceptionDetails || !result.value) throw Error(exceptionDetails?.exception?.description ?? 'Q-261221-1 Chrome 验收失败');
  return result.value;
}
