export async function checkQ261223(send, url) {
  const ids = ['00000000000000000000000000000001', '00000000000000000000000000000002'];
  const evaluate = async (code, session) => {
    const value = await send('Runtime.evaluate', { expression: code, awaitPromise: true,
      returnByValue: true, userGesture: true }, session);
    if (value.exceptionDetails) throw Error(value.exceptionDetails.exception?.description ?? value.exceptionDetails.text);
    return value.result.value;
  };
  const wait = async (expression, expected, session) => {
    const end = performance.now() + 12_000;
    while (performance.now() < end) {
      if (await evaluate(expression, session) === expected) return;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    throw Error('Not observed: ' + expression + ' = ' + expected);
  };
  const hash = id => '#[env=' + id + ']';
  const text = "document.querySelector('.files .side-scroll')?.textContent ?? ''";
  const inFiles = name => '(' + text + ').includes(' + JSON.stringify(name) + ')';
  await wait(inFiles('README.md'), true);
  const second = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId: second.targetId, flatten: true });
  try {
    await send('Page.navigate', { url: new URL(hash(ids[1]), url).href }, sessionId);
    await wait(inFiles('复核材料.md'), true, sessionId);
    await wait(inFiles('README.md'), true);
    await send('Page.reload', {}, sessionId);
    await wait(inFiles('复核材料.md'), true, sessionId);
    await send('Page.reload');
    await wait(inFiles('README.md'), true);
    await evaluate('location.hash = ' + JSON.stringify(hash('a'.repeat(32))) + '; true', sessionId);
    await wait("document.querySelector('main.login h1')?.textContent", '指定的运行环境不可用', sessionId);
    await wait("(document.querySelector('.environment-switch')?.textContent ?? '').includes('" + 'a'.repeat(32) + "')", false, sessionId);
    await wait(inFiles('README.md'), false, sessionId);
    await evaluate('location.hash = ' + JSON.stringify(hash(ids[1])) + '; true', sessionId);
    await wait(inFiles('复核材料.md'), true, sessionId);
    await send('Page.bringToFront');
    await wait("Boolean(document.querySelector('[data-code-action=expand]'))", true);
    await evaluate("document.querySelector('[data-code-action=expand]').click(); true");
    const code = "document.querySelector('.full-code-content code')";
    await wait("Boolean(" + code + "?.querySelector('span[style]'))", true);
    const baseline = await evaluate(code + '.textContent');
    if (!baseline.includes('\n  console.log(sample);')) throw Error('Missing original indentation');
    await evaluate("document.querySelector('.full-code-toolbar button').click(); true");
    await wait("document.querySelector('.full-code-content').classList.contains('full-code-wrap')", true);
    if (await evaluate(code + '.textContent') !== baseline) throw Error('Wrap changed source bytes');
    await evaluate("document.querySelector('.full-code-dialog .el-dialog__headerbtn').click(); true");
    await evaluate("[...document.querySelectorAll('button')].find(button => button.textContent.trim() === '查看已发').click(); true");
    await wait("document.querySelector('.sent-history-list li:first-child')?.textContent.trim()", '最早的消息...');
    await evaluate("[...document.querySelectorAll('.el-dialog__headerbtn')].find(button => button.getClientRects().length)?.click(); true");
    const immediate = await evaluate(`new Promise(resolve => {
      const trigger = document.querySelector('.new-session');
      trigger.click(); requestAnimationFrame(() => resolve(trigger.disabled && [...document.querySelectorAll('.session-wrap button')].some(button => button.textContent.trim() === '新会话')));
    })`);
    if (!immediate) throw Error('The pending session did not render before the create request completed');
    await wait("document.querySelector('.new-session')?.disabled", false);
    return { independentEnvironmentTabs: true, reloadRetained: true, invalidNoFallback: true,
      sourceHighlightAndWrap: true, chronologicalSentMessages: true, optimisticSession: true };
  } finally {
    await send('Target.closeTarget', { targetId: second.targetId });
  }
}
