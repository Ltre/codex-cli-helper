export async function checkWorkflow(send) {
  const probe = async () => {
    const wait = async condition => {
      const end = Date.now() + 7000;
      do {
        const value = condition();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 40));
      } while (Date.now() < end);
      throw Error('工作流界面等待超时');
    };
    const click = async (text, root = document) => (await wait(() => [...root.querySelectorAll('button')]
      .find(button => button.getClientRects().length && !button.disabled && button.textContent.trim() === text))).click();
    const initialDocument = document.documentElement;
    (await wait(() => document.querySelector('[aria-label="工作流工作台"]'))).click();
    const board = await wait(() => document.querySelector('.workflow-workbench'));
    if (location.pathname !== '/workflow') throw Error('工作流地址未更新');
    await click('创建实例', board);
    await click('资源预检');
    await wait(() => document.querySelector('.workflow-quote')?.textContent.includes('40 g'));
    await click('确认启动');
    (await wait(() => board.querySelector('.workflow-sessions button'))).click();
    await wait(() => board.querySelector('.approval-dot'));
    await click('批准', board);
    await wait(() => !board.querySelector('.approval-dot'));
    await click('查看 Codex 会话', board);
    await wait(() => getComputedStyle(board).display === 'none');
    if (location.pathname !== '/' || document.documentElement !== initialDocument) throw Error('打开会话导致页面重载');
    document.querySelector('[aria-label="工作流工作台"]').click();
    await wait(() => getComputedStyle(board).display !== 'none');
    if (!board.querySelector('.workflow-task')?.textContent.includes('会话-1')) throw Error('返回时没有恢复会话选项卡');
    await click('打开会话目录', board);
    await wait(() => getComputedStyle(board).display === 'none');
    return { approval: true, preservedView: true, openedDirectory: true, reusedDocument: document.documentElement === initialDocument };
  };
  const response = await send('Runtime.evaluate', { expression: '(' + probe.toString() + ')()', awaitPromise: true, returnByValue: true });
  if (response.exceptionDetails) throw Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
  return response.result.value;
}
