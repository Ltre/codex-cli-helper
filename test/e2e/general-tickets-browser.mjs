export async function checkGeneralTickets(send, admin) {
  const { result, exceptionDetails } = await send('Runtime.evaluate', {
    expression: '(' + (async admin => {
      const shown = element => element?.getClientRects().length;
      const waitFor = async (read, failure) => {
        for (let i = 0; i < 150; i++) {
          const result = read();
          if (result) return result;
          await new Promise(resolve => setTimeout(resolve, 35));
        }
        throw Error(failure);
      };
      const check = (passed, failure) => { if (!passed) throw Error(failure); };
      const button = (area, text) => [...area.querySelectorAll('button')].find(element => shown(element) && element.textContent.trim() === text);
      const dialog = name => [...document.querySelectorAll('.el-dialog')].find(element =>
        shown(element) && element.querySelector('.el-dialog__title')?.textContent === name);
      const input = (element, value) => { element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); };
      if (admin) {
        const tab = [...document.querySelectorAll('[role="tab"]')].find(element => element.textContent.trim() === '通用工单');
        tab.click();
        const pending = await waitFor(() => document.querySelector('.general-ticket-pending'), '未显示待处理');
        const returned = document.querySelector('.general-ticket-returned');
        check(getComputedStyle(pending).color === 'rgb(23, 100, 189)' && getComputedStyle(returned).color === 'rgb(188, 48, 58)', '工单状态颜色错误');
        button(pending.closest('tr'), '详情').click();
        const panel = await waitFor(() => dialog('通用工单详情'), '未打开详情');
        check(panel.textContent.includes('隔离项目，需要新的运行环境'), '详情遗漏申请理由');
        input(panel.querySelector('textarea'), '已人工配置');
        await new Promise(requestAnimationFrame);
        button(panel, '标记已处理').click();
        await waitFor(() => panel.textContent.includes('已处理') && !panel.querySelector('textarea'), '工单没有登记为已处理');
        check(panel.textContent.includes('已人工配置'), '处理备注未展示');
        return { statusColors: true, reason: true, resolved: true };
      }
      const queue = () => [...document.querySelectorAll('.queued-message-list li')];
      const rows = await waitFor(() => queue().length === 2 && queue(), '未显示会话排队消息');
      const box = getComputedStyle(rows[0]);
      const dark = document.documentElement.dataset.theme === 'night';
      check(box.backgroundColor === (dark ? 'rgb(48, 43, 41)' : 'rgb(255, 247, 234)'), '提示条底色错误');
      check(rows.map(row => row.querySelector('.queued-message-number').textContent).join(',') === '1,2', '排队顺序错误');
      check([...rows[0].querySelectorAll('button')].every(control => control.getBoundingClientRect().right <= rows[0].getBoundingClientRect().right), '窄屏操作超出排队行');
      button(rows[0], '插队').click();
      await waitFor(() => queue().length === 1, '插队后队列未更新');
      const editor = document.querySelector('.composer-editor textarea');
      input(editor, '已有草稿');
      await new Promise(requestAnimationFrame);
      button(queue()[0], '撤回并编辑').click();
      await waitFor(() => document.body.innerText.includes('请先备份并清空下方输入框的内容'), '编辑前的草稿保护未触发');
      input(editor, '');
      await new Promise(requestAnimationFrame);
      button(queue()[0], '撤回并编辑').click();
      await waitFor(() => editor.value === '正在排队的第二条消息' && !queue().length, '撤回没有恢复到输入框');
      const select = document.querySelector('.environment-switch');
      select.querySelector('.el-select__wrapper').click();
      const manage = await waitFor(() => [...document.querySelectorAll('.el-select-dropdown__item')]
        .find(item => shown(item) && item.textContent.trim() === '管理...'), '未找到管理入口');
      manage.click();
      const overview = await waitFor(() => {
        const overview = dialog('运行环境槽位');
        return overview?.querySelector('.runtime-application-row button') && overview;
      }, '未进入环境槽位总览');
      check(overview.classList.contains('is-fullscreen'), '槽位总览没有全屏显示');
      button(overview, '申请创建新的运行环境').click();
      const application = await waitFor(() => dialog('申请创建新的运行环境'), '没有申请对话框');
      const submit = button(application, '提交工单');
      check(submit.disabled, '空申请可以提交');
      input(application.querySelector('textarea'), '隔离项目，需要新的运行环境');
      await new Promise(requestAnimationFrame);
      submit.click();
      await waitFor(() => overview.textContent.includes('已提交，等待管理员处理'), '提交后未确认');
      const recorded = await fetch('/api/fixture/q261220-3').then(r => r.json());
      check(recorded.queueActions.map(s => [s.operation, s.entryId].join(':')).join(',') === 'steer:queued-first,withdraw:queued-second', '排队请求发生变化');
      check(recorded.submittedApplication.reason === '隔离项目，需要新的运行环境', '工单理由未提交');
      return { queueStyle: true, steer: true, withdraw: true, overview: true, application: true };
    }).toString() + ')(' + admin + ')',
    awaitPromise: true, returnByValue: true,
  });
  if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
  return result.value;
}
