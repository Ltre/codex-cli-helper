export async function checkWorkflow(send, admin = false, artifactReview = false) {
  const probe = async (admin, artifactReview) => {
    const wait = async (condition, message = '工作流界面等待超时') => {
      const end = Date.now() + 7000;
      do {
        const value = condition();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 40));
      } while (Date.now() < end);
      throw Error(message);
    };
    const click = async (text, root = document) => (await wait(() => [...root.querySelectorAll('button')]
      .find(button => button.getClientRects().length && !button.disabled && button.textContent.trim() === text), '未找到可点击按钮 ' + text)).click();
    const input = (element, value) => {
      element.value = value;
      element.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const choose = async (root, field, option) => {
      const select = root.querySelector(`[aria-label="${field}"]`).closest('.el-select');
      select.querySelector('.el-select__wrapper').click();
      (await wait(() => [...document.querySelectorAll('.el-select-dropdown__item')]
        .find(item => item.getClientRects().length && item.textContent.trim() === option), '未找到选项 ' + option)).click();
    };
    const checkSlots = root => {
      const slots = [...root.querySelectorAll('.slot-priority input')];
      if (slots.length !== 3 || !slots[0].checked || !slots[0].disabled || !slots[1].checked || slots[2].checked)
        throw Error('未展示基础必选及默认公共备用槽位');
      const rows = slots.map(box => box.getBoundingClientRect());
      if (!rows.every((row, index) => !index || row.y > rows[index - 1].bottom)) throw Error('槽位复选框行挤压');
      return slots;
    };
    if (admin) {
      (await wait(() => document.querySelector('#tab-workflow'))).click();
      const panel = await wait(() => document.querySelector('.workflow-admin form'));
      const fields = [...panel.querySelectorAll('.workflow-admin-limits input')].map(field => field.value);
      if (JSON.stringify(fields) !== JSON.stringify(['8', '500', '200'])) throw Error('后台运行参数默认值异常');
      const defaultParameters = panel.querySelector('.workflow-defaults');
      if (/会话数|预计图片总张数|预留 ZIP 打包费用/.test(defaultParameters.textContent)) throw Error('前台实例字段混入后台默认配置');
      const permissions = [...panel.querySelectorAll('.workflow-overrides input')];
      if (permissions.length !== 9 || permissions.some(box => !box.checked)) throw Error('客户参数权限未默认全选');
      for (const box of permissions) if (box.getBoundingClientRect().width !== 15) throw Error('参数授权选择框布局错乱');
      permissions[2].click();
      const slots = checkSlots(panel);
      slots[2].click();
      await wait(() => panel.querySelector('.slot-priority').textContent.includes('30 秒'));
      const model = panel.querySelector('input[aria-label="模型"]');
      if (model?.value !== 'gpt-6.1-terra') throw Error('后台默认模型未显示');
      input(model, 'gpt-6-luna');
      await choose(panel, '推理强度', 'low');
      await click('保存配置', panel);
      await wait(() => panel.textContent.includes('已保存'));
      const { config } = await fetch('/workflow/api/settings').then(response => response.json());
      if (config.overrides.includes('quality') || !config.defaults.slotPriority.immediate ||
        config.defaults.generation.model !== 'gpt-6-luna' || config.defaults.generation.effort !== 'low')
        throw Error('后台保存未带上槽位、权限或模型参数');
      return { adminDefaults: true, permissions: true, savedPrioritiesAndModel: true };
    }
    const initialDocument = document.documentElement;
    (await wait(() => document.querySelector('[aria-label="流式工作台"]'))).click();
    const board = await wait(() => document.querySelector('.workflow-workbench'));
    if (location.pathname !== '/workflow') throw Error('工作流地址未更新');
    await click('创建实例', board);
    const editor = await wait(() => document.querySelector('.workflow-editor'));
    const slots = checkSlots(editor);
    slots[2].click();
    await wait(() => editor.querySelector('.slot-priority').textContent.includes('30 秒'));
    const zip = editor.querySelector('.zip-reserve');
    const [box, label] = [...zip.children].map(item => item.getBoundingClientRect());
    if (Math.abs((box.top + box.height / 2) - (label.top + label.height / 2)) > 2 || label.left - box.right < 4 || label.right > innerWidth)
      throw Error('ZIP 费用 checkbox 与文案未对齐');
    zip.querySelector('input').click();
    await wait(() => editor.querySelector('[aria-label="模型"]') && !editor.querySelector('[aria-label="模型"]').disabled, '模型未加载');
    await choose(editor, '模型', 'GPT-6 Luna');
    await choose(editor, '推理强度', 'low');
    editor.querySelector('[aria-label="闪电加速"]').click();
    if (!['图片处理', '成品检查', '成品交付'].every(name => editor.querySelector('.workflow-steps').textContent.includes(name)))
      throw Error('后处理阶段未分开说明');
    await click('另存为工作流模板', editor);
    input(await wait(() => editor.querySelector('input[aria-label="模板名称"]')), '窄屏验证模板');
    await click('保存模板', editor);
    await wait(() => editor.querySelector('.workflow-template-status')?.textContent.includes('已保存模板'));
    slots[1].click();
    await click('套用模板', editor);
    await wait(() => editor.querySelector('.workflow-template-status')?.textContent.includes('已套用') && editor.querySelectorAll('.slot-priority input')[1].checked);
    await click('资源预检');
    await wait(() => document.querySelector('.workflow-quote')?.textContent.includes('40 g'));
    await click('确认启动');
    const firstTask = await wait(() => board.querySelector('.workflow-sessions button'));
    const { instances } = await fetch('/workflow/api/instances').then(response => response.json());
    const plan = instances[0]?.config;
    if (!plan?.zip || !plan?.slotPriority.reserve || !plan?.slotPriority.immediate || plan.generation.model !== 'gpt-6-luna' ||
      plan.generation.effort !== 'low' || !plan.generation.fast) throw Error('实例未保留模板、槽位和模型设置');
    if (!firstTask) throw Error('实例没有会话');
    const approval = await wait(() => document.querySelector('.workflow-approval'));
    if (!approval.textContent.includes('生图-20261230-120000') || !approval.textContent.includes('第 1 条消息')) throw Error('全局审批缺少批次或消息定位');
    await click('查看审批', approval);
    await wait(() => board.querySelector('.approval-dot'));
    await click('批准', board);
    await wait(() => !board.querySelector('.approval-dot'));
    await wait(() => ![...document.querySelectorAll('.workflow-approval button')].some(button => button.textContent.trim() === '查看审批'));
    await click('查看参数', board);
    const parameters = await wait(() => {
      const dialog = document.querySelector('[aria-label="实例参数"]');
      return dialog?.getClientRects().length && dialog;
    });
    const readOnlyFields = [...parameters.querySelectorAll('.workflow-editor input, .workflow-editor button, .workflow-editor textarea')];
    if (!readOnlyFields.length || readOnlyFields.some(field => !field.disabled) || /确认启动|资源预检/.test(parameters.textContent))
      throw Error('实例参数窗口有可编辑或可提交控件');
    await click('关闭', parameters);
    await click('模板列表', board);
    await click('编辑或重命名');
    const editing = await wait(() => document.querySelector('[aria-label="编辑工作流模板"] > * .workflow-editor') ||
      document.querySelector('[aria-label="编辑工作流模板"] .workflow-editor'));
    input(editing.querySelector('input[aria-label="模板名称"]'), '编辑后的模板');
    editing.querySelector('input[aria-label="闪电加速"]').click();
    await click('保存修改');
    const updated = await wait(() => [...document.querySelectorAll('.workflow-template-list li')].find(row => row.textContent.includes('编辑后的模板')));
    updated.closest('.el-dialog').querySelector('.el-dialog__headerbtn').click();
    const saved = await fetch('/workflow/api/templates/item?' + new URLSearchParams({ name: '编辑后的模板' })).then(response => response.json());
    if (saved.config.generation.fast || !plan.generation.fast) throw Error('模板调整未保存或已有实例被篡改');
    if (!board.querySelector('.workflow-artifacts')?.textContent.includes('原图已加入交付队列')) throw Error('产物未标出原图交付');
    const artifactStatus = name => [...board.querySelectorAll('.workflow-artifacts li')]
      .find(row => row.querySelector('code')?.textContent === name)?.querySelector(':scope > span')?.textContent;
    if (artifactStatus('待确认.jpg') !== '等待接收' || artifactStatus('未接收.jpg') !== '等待接收') throw Error('队列中的文件应仍显示等待接收');
    const receipt = await fetch('/workflow/api/deliveries/artifact-jpg/receipt', { method: 'PUT' });
    if (!receipt.ok) throw Error('夹具回执请求失败');
    await wait(() => artifactStatus('待确认.jpg') === '本地已接收', '服务器确认回执后，当前页面未同步接收状态');
    if (artifactStatus('未接收.jpg') !== '等待接收') throw Error('回执不能影响另一份交付文件');
    await click('一键处理全部', board);
    await wait(() => board.querySelector('progress[aria-label="批量处理进度"]')?.max === 2);
    if (artifactReview) {
      const question = await wait(() => [...document.querySelectorAll('.workflow-approval')].find(notice => notice.textContent.includes('Codex') &&
        notice.querySelector('button')?.textContent.trim() === '打开会话'), '流式工作台没有显示 Codex 提问通知');
      await click('打开会话', question);
      await wait(() => getComputedStyle(board).display === 'none' && document.querySelector('.composer-directory-check'));
      const folder = document.querySelector('.composer-output-dir');
      if (!folder.title.endsWith('/最新产物')) throw Error('靶心文件夹未加载会话的实际产物目录');
      folder.click();
      (await wait(() => [...document.querySelectorAll('.el-dropdown-menu li')].find(item => item.getClientRects().length && item.textContent.trim() === folder.title),
        '产物目录菜单没有实际路径')).click();
      const bar = await wait(() => {
        const bar = document.querySelector('.file-breadcrumb-path');
        return bar?.lastElementChild?.textContent.includes('最新产物') && bar.clientWidth && bar;
      });
      await wait(() => bar.scrollLeft >= bar.scrollWidth - bar.clientWidth - 2, '长面包屑未保持尾部可见');
      if (bar.scrollWidth <= bar.clientWidth) throw Error('夹具路径没有覆盖横向溢出');
      bar.scrollLeft = 0;
      await new Promise(resolve => setTimeout(resolve, 150));
      if (bar.scrollLeft !== 0) throw Error('自动定位阻止了手动向左滚动');
      document.querySelector('[aria-label="流式工作台"]').click();
      await wait(() => getComputedStyle(board).display !== 'none');
    }
    await click('查看 Codex 会话', board);
    await wait(() => getComputedStyle(board).display === 'none');
    if (location.pathname !== '/' || document.documentElement !== initialDocument) throw Error('打开会话导致页面重载');
    document.querySelector('[aria-label="流式工作台"]').click();
    await wait(() => getComputedStyle(board).display !== 'none');
    if (!board.querySelector('.workflow-task')?.textContent.includes('会话-1')) throw Error('返回时没有恢复会话选项卡');
    await click('打开会话目录', board);
    await wait(() => getComputedStyle(board).display === 'none');
    return { approval: true, preservedView: true, openedDirectory: true, reusedDocument: document.documentElement === initialDocument,
      priority: true, savedTemplate: true, modelSettings: true, zipAligned: true, globalApproval: true, readOnlyParameters: true,
      templateRenamed: true, batchRetry: true, originalDeliveryLabel: true, receiptStatusSynced: true,
      ...(artifactReview ? { questionNotification: true, outputBadgeAndPath: true, breadcrumbTailAndManualScroll: true } : {}) };
  };
  const response = await send('Runtime.evaluate', { expression: '(' + probe.toString() + ')(' + admin + ',' + artifactReview + ')', awaitPromise: true, returnByValue: true });
  if (response.exceptionDetails) throw Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
  return response.result.value;
}
