// Controlled frontend-only fixture. Public RFC sample key, no real accounts/cookies/SSH.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Server as SocketServer } from 'socket.io';
const web = path.resolve(process.env.CODEX_WEB_FIXTURE_ROOT || 'dist/web');
const key = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const adminView = process.argv.includes('--admin-view');
const clientWorkspace = process.argv.includes('--client-view');
const clientView = process.argv.includes('--client') || clientWorkspace;
const managedTerminal = process.argv.includes('--managed-terminal');
const q2 = process.argv.includes('--q2-feedback');
const chatRegression = process.argv.includes('--chat-regression');
const q261223 = process.argv.includes('--q261223');
const q261225 = process.argv.includes('--q261225');
const followup = process.argv.includes('--q261225-followup');
const workspaceMigration = process.argv.includes('--q261229-workspace-migration');
const poolReview = process.argv.includes('--q261226-pool');
const quotaLimitReview = process.argv.includes('--q261229-limit');
const quotaLimitClient = process.argv.includes('--q261229-limit-configured');
const quotaLimitUnknown = process.argv.includes('--q261230-limit-unverified');
const quotaAvailable = Number(process.argv.find(arg => arg.startsWith('--quota-available='))?.split('=')[1] ?? 16);
const quotaLimit = Number(process.argv.find(arg => arg.startsWith('--quota-limit='))?.split('=')[1] ?? 16);
const workflowReview = process.argv.includes('--q261230-workflow');
const artifactReview = process.argv.includes('--q261231-artifacts');
const outputFixture = '生图-20261230-120000/会话-1/设计过程与阶段性成果汇总/供工作流预览的图片文件与原始资料/用于最终验收的多轮生成记录/最新产物';
const workflowDefaults = {
  sessionCount: 1, images: 1, quality: 90, background: '#ffffff', retentionDays: 5,
  slotPriority: { reserve: true, immediate: false }, zip: false, generation: { model: 'gpt-6.1-terra', effort: 'high', fast: false },
  messages: [{ text: '生成一张测试图片', gate: { mode: 'manual', timeoutMinutes: 0, rejected: 'stop', expired: 'stop' } }, { text: '继续正式生成' }],
  steps: [{ id: 'check', inputs: ['images'], trigger: 'each', action: 'verify' }, { id: 'deliver', inputs: ['check'], trigger: 'each', action: 'deliver' }],
};
const workflowTemplates = new Map();
let workflowSettings = { enabled: true, customers: [], concurrency: 8, credit: 500, finishReserve: 200,
  overrides: Object.keys(workflowDefaults).filter(key => key !== 'generation'), defaults: workflowDefaults };
let workflowFixture, workflowApproval = false, workflowRetry, workflowReceived = false;
const firstCodexReview = process.argv.includes('--codex-first-binding');
let firstCodexPending = false, firstCodexAuthorized = false, firstCodexBound = false;
const questionsReview = process.argv.includes('--q261226-questions');
let answer;
const prompt = { id: 'question-item', blocking: false, questions: [
  ['你更喜欢喝什么？', '咖啡', '茶', '白水'],
  ['你更想去哪里度假？', '海边', '山里', '城市'],
  ['你闲暇时更喜欢哪种消遣？', '书', '电影', '游戏'],
].map(([question, ...labels], index) => ({ question, id: String(index), header: '', isOther: true, isSecret: false,
  options: labels.map(label => ({ label, description: '' })) })) };
const fixtureFolders = ['项目', '333', 'example-dir'];
const poolEnv = { id: 'a'.repeat(32), uid: 1000, customer: 'alice', username: 'codex-user-fixture', label: '首次绑定环境', offline: true };
let poolBindAttempts = 0;
const poolRows = ['first', 'second'].map((name, index) => ({ id: String(index + 1).repeat(64), email: name + '@example.test', status: 'valid', checked: Date.now(), bindings: [] }));
const quotaFixture = (limit, remaining) => ({ limit, verified: true, limited: false, remaining, midnight: limit === null ? null : remaining,
  firstSettingBaseline: limit !== null, available: limit, resetAt: null });
const quotaRows = ['first', 'second', 'third'].map((name, index) => ({ id: String(index + 1).repeat(64),
  email: name + '@example.test', plan: 'plus', status: 'valid', checked: Date.now(), bindings: [], quota: quotaFixture(null, 75 - index * 10) }));
let fixtureIdentity = 'alice', fixtureWorkspace = null, clearedRecords = 0, logoutCalls = 0, workspaceUpdated = false;
let selectedCodex = 'plus', changingCodex = false;
let plusReads = 0;
let delayQuota = false;
let stalledQuota = false, quotaClosed = 0, stallAccount = false;
const codexBindings = () => ({ current: selectedCodex, generation: selectedCodex, accounts: [
  { id: 'plus', email: 'plus@example.test', plan: 'plus' }, { id: 'free', email: 'free@example.test', plan: 'free' },
] });
const messageDebug = process.argv.includes('--message-debug') || q261223;
const expandedRound = process.argv.includes('--q208-2');
const uploadBatchReview = process.argv.includes('--upload-batch-settlement');
const fileViewReview = process.argv.includes('--q209-1');
const settingsReview = process.argv.includes('--q209-2');
const ruleChoiceReview = process.argv.includes('--rule-choice');
const q210Review = process.argv.includes('--q210');
const q215Review = process.argv.includes('--q261215');
const q2155Review = process.argv.includes('--q261215-5');
const q216Review = process.argv.includes('--q261216-1');
const q216Support = process.argv.includes('--q261216-support');
const imageCleanupFixture = process.argv.includes('--image-cleanup');
const slowBackupFixture = process.argv.includes('--slow-backup');
const backupReads = { started: 0, active: 0, peak: 0 };
const adminHistoryFixture = process.argv.includes('--admin-history');
const managedAdminReads = process.argv.includes('--managed-admin-reads');
const themeReview = process.argv.includes('--q261219-theme');
const applicationReview = process.argv.includes('--q261220-3');
const q261221 = process.argv.includes('--q261221-1');
let compressionFixture;
const mercuryReview = process.argv.includes('--mercury-visual');
const managedReads = { accounts: 0, linux: 0, status: 0, accountsReturned: false };
const historyHits = { milk: 0, activity: 0 };
let activityBlocked = false;
let q215Qr = false;
let previewRequests = 0;
const slotFees = [0, 1200, 2000, 2800];
const slotSettlementRequests = [];
const queuedMessages = [
  { id: 'queued-first', text: '正在排队的第一条消息', order: 1 },
  { id: 'queued-second', text: '正在排队的第二条消息', order: 2 },
];
const queueActions = [];
const fixtureApplication = { id: 'ticket-fixture', username: 'alice', kind: 'environment', reason: '隔离项目，需要新的运行环境',
  status: 'pending', created: Date.now(), note: '' };
let submittedApplication;
function fixtureSlotQuote(slots, months, currentSlots, prepaidMonths) {
  const details = Array.from({ length: prepaidMonths + months }, (_, index) => {
    const before = index < prepaidMonths ? currentSlots : 0;
    const difference = slotFees[slots] - slotFees[before];
    return { starts: Date.UTC(2026, 11 + index, 1), month: index + 1, before, slots, amount: index ? difference : Math.max(difference, 0) };
  });
  return { currentSlots, total: details.reduce((sum, row) => sum + row.amount, 0), details };
}
const q215Image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/Py0AAAAASUVORK5CYII=';
let q210Codex = true, q210Text = '# 预览样本';
const sendOrder = process.argv.includes('--send-order');
let releaseSend, deliveredEarly = false, firstTurn, secondTurn;
const idleTurn = { busy: false, status: '', userText: '', messages: [], progress: [], revision: 0 };
const legacyUser = { id: 'legacy-event', itemId: 'legacy-native-id', role: 'user', turnId: 'legacy-turn', text: '旧版本重复样本', time: '2026-12-09T18:55:36.000Z' };
const legacyTurn = { ...idleTurn, turnId: legacyUser.turnId, userItemId: 'legacy-receipt', userText: legacyUser.text,
  followups: [{ id: legacyUser.itemId, text: legacyUser.text, order: 1 }] };
const uploadRoot = '/home/demo/mydir/codex/upload';
const mercuryFolders = ['设计稿', '项目样本', '交付清单', '历史备份', '移动端检查', '导出素材'];
const mercuryHistory = [
  { id: 'ref-user', role: 'user', text: '请核对项目资料和导出目录。', time: '2026-12-19T02:30:00Z' },
  { id: 'ref-start', role: 'operation', text: '', step: { id: 'start', label: '正在处理', done: true } },
  { id: 'ref-answer', role: 'assistant', text: '已检查项目资料。文件在项目目录中按用途归档。', time: '2026-12-19T02:31:00Z' },
  { id: 'ref-command', role: 'operation', text: '', step: { id: 'list', label: '终端命令', output: '已列出目录', status: '退出码 0', done: true } },
  { id: 'ref-done', role: 'assistant', text: '已准备好导出目录，可从文件栏查看。', time: '2026-12-19T02:32:00Z' },
];
const turns = [];
let persist = false;
let hiddenOlder = false;
const bootstrapDelay = Number(process.argv.find(arg => arg.startsWith('--bootstrap-delay='))?.split('=')[1] || 0);
let bound = process.argv.includes('--login') || adminView || clientWorkspace, loggedIn = (adminView || clientWorkspace) && !q216Support;
const environments = [{ id: '00000000000000000000000000000001', label: '开发环境' }, { id: '00000000000000000000000000000002', label: '复核环境' }];
const account = () => ({ id: 1, username: clientWorkspace ? 'alice' : '管理员', admin: !clientWorkspace, enabled: true, milk: 450, environments: clientWorkspace ? environments : [],
  totpSetupRequired: !bound, ...(q216Review && clientWorkspace && { totpEnabled: q216Support }) });
const customers = process.argv.includes('--with-accounts') ? [{ id: 2, username: 'alice', enabled: true, admin: false, worker_uid: 1000,
  ...((settingsReview || imageCleanupFixture || q216Review) && { environments: [{ id: environments[0].id, uid: 1000, username: 'codex-user-alice', label: '开发环境', taskSlots: 2 }] }) },
{ id: 3, username: 'bob', enabled: false, admin: false, worker_uid: null }] : [];
let accountPosts = 0;
let prompts = [], pendingLogin = false, workbenchRequests = 0, delayed = 0, usedCards = 0;
let newSessionFixture;
const fixtureUploads = new Map();
const fixtureBatch = { id: '', frozen: 0, completed: [], rejected: [], endRequests: 0 };
const fixtureRules = new Map();
const preferences = new Map();
const directorySubmissions = [];
const createdOutputDirectories = new Set();
let rewardSettings = { options: [4, 6, 8, 12], current: { hours: 8, amount: 15 }, next: null };
let reminderRequested = false, reminderSnoozed = false, reminderLater = false, reminderShownAgain = false;
let deleteAttempts = 0, quotaAttempts = 0, uploadShortages = 0, downloadShortages = 0, supportRedeemed = false;
const app = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const alternate = url.searchParams.get('environment') === environments[1].id;
  const read = async () => { let text = ''; for await (const chunk of request) text += chunk; return JSON.parse(text || '{}'); };
  const json = value => { response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end(JSON.stringify(value)); };
  if (workflowReview && url.pathname.startsWith('/workflow/api/')) {
    const endpoint = url.pathname.slice('/workflow/api'.length);
    if (endpoint === '/settings') {
      if (request.method === 'PUT') workflowSettings = await read();
      return json({ config: workflowSettings, active: 0, module: { directoryPolicy: '~/mydir/codex/upload/生图-年月日-时分秒/会话-序号' } });
    }
    if (endpoint === '/configuration') return json({ enabled: true, defaults: workflowDefaults,
      overrides: workflowSettings.overrides, environments });
    if (endpoint === '/models') return json({ models: [
      { model: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', efforts: ['high'], defaultEffort: 'high' },
      { model: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: ['low', 'medium'], defaultEffort: 'medium' },
    ] });
    if (endpoint === '/templates' && request.method === 'POST') {
      const { name, config } = await read();
      workflowTemplates.set(name, config);
      return json({ name });
    }
    if (endpoint === '/templates') return json({ templates: [...workflowTemplates.keys()] });
    if (endpoint === '/templates/item') {
      if (request.method === 'PUT') {
        const { previous, name, config } = await read();
        workflowTemplates.delete(previous);
        workflowTemplates.set(name, config);
        return json({ name });
      }
      return json({ config: workflowTemplates.get(url.searchParams.get('name')) });
    }
    if (endpoint === '/quote') return json({ allowed: true, reserveOk: true, cost: 40, remaining: 0, bytes: 1200000, wallet: { balance: 900 },
      billing: { messages: 32, slots: 0, zip: 3, transfer: 8 }, storage: { remaining: 90000000 },
      slots: { base: 2, rentals: [], now: Date.now() }, publicSlots: { capacity: 2, occupied: 1, waiting: 0 }, slotPrices: { immediate: 80 } });
    if (endpoint === '/instances' && request.method === 'POST') {
      const body = await read();
      workflowFixture = { ...body, directory: '生图-20261230-120000', created: Date.now(), phase: 'running', rootReady: true };
      return json(workflowFixture);
    }
    if (endpoint === '/instances') return json({ instances: workflowFixture ? [workflowFixture] : [], approvals: workflowFixture && !workflowApproval ? [{
      batch: workflowFixture.id, directory: workflowFixture.directory, task: 'workflow-task', number: 1, message: 1, expiresAt: Date.now() + 120_000,
    }] : [], questions: artifactReview && workflowFixture && workflowApproval && !answer ? [{
      batch: workflowFixture.id, directory: workflowFixture.directory, task: 'workflow-task', number: 1, session: 'demo-session', environment: 'a'.repeat(32),
    }] : [] });
    if (endpoint.endsWith('/actions')) {
      const { action, value } = await read();
      if (action === 'reprocess-all') workflowRetry = { id: value, artifacts: ['artifact-original', 'artifact-failed'] };
      else if (action === 'approve') workflowApproval = true;
      return json({ ok: true });
    }
    if (endpoint === '/deliveries/artifact-jpg/receipt' && request.method === 'PUT') {
      workflowReceived = true;
      return json({ ok: true });
    }
    if (endpoint.startsWith('/instances/')) return json({ instance: { ...workflowFixture, retry: workflowRetry }, artifacts: [
      { id: 'artifact-original', task: 'workflow-task', source: '原图.png', state: 'available', original: true, error: '转码失败' },
      { id: 'artifact-failed', task: 'workflow-task', source: '等待检查.jpg', state: workflowRetry ? 'queued' : 'failed' },
      { id: 'artifact-jpg', task: 'workflow-task', source: '待确认.jpg', state: 'available', received: workflowReceived },
      { id: 'artifact-still-waiting', task: 'workflow-task', source: '未接收.jpg', state: 'available', received: false },
    ], tasks: [{
      id: 'workflow-task', session: 'demo-session', phase: workflowApproval ? 'running' : 'approve',
      title: '生图-20261230-120000-会话-1', number: 1, message: 1, directory: '生图-20261230-120000/会话-1', approvals: [],
    }] });
  }
  if (artifactReview && url.pathname === '/api/sessions/demo-session/preferences') return json({ baseOutputDir: outputFixture });
  if (artifactReview && url.pathname === '/api/files' && url.searchParams.get('path') === outputFixture) return json({ uploadRoot,
    files: [{ name: '核对用成果.txt', path: outputFixture + '/核对用成果.txt', size: 20 }] });
  if (questionsReview) {
    const turnId = 'question-turn';
    const question = { id: prompt.id, prompt: { ...prompt, resolved: Boolean(answer) }, text: '三组问题', phase: 'final_answer', done: true, order: 1 };
    const live = { ...idleTurn, userText: '请提问', busy: !answer, turnId, revision: answer ? 2 : 1, messages: [question],
      followups: answer ? [{ id: 'reply', text: answer.text, order: 2 }] : [] };
    if (url.pathname === '/api/models') return json({ defaultModel: 'gpt-6-luna', models: [
      { model: 'expensive', label: '高成本模型' }, { model: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: ['medium'], defaultEffort: 'medium' },
    ] });
    if (url.pathname === '/api/sessions/demo-session/live') return json(live);
    if (url.pathname === '/api/sessions/demo-session/messages' && request.method === 'POST') {
      answer = await read();
      return json({ accepted: true, state: { ...live, busy: false, revision: 2, messages: [{ ...question, prompt: { ...prompt, resolved: true } }],
        followups: [{ id: 'reply', text: answer.text, order: 2 }] } });
    }
    if (url.pathname === '/api/fixture-answer') return json(answer ?? {});
    if (url.pathname === '/api/sessions/demo-session/events') return json({ cursor: 1, generation: '1:1', events: [
      { id: 'gallery', turnId: 'gallery-turn', role: 'assistant', phase: 'final_answer',
        text: Array.from({ length: 17 }, (_, i) => '[图](' + uploadRoot + '/figure-' + i + '.png)').join('\n') },
    ] });
    if (url.pathname === '/api/files/preview-pairs') return json({ pairs: [], sizes: {} });
  }
  if (followup && clientWorkspace) {
    const state = () => ({ account: fixtureIdentity === 'bob' ? { ...account(), username: 'bob', id: 2,
      environments: [{ id: 'b'.repeat(32), label: 'B 首个环境' }, { id: 'c'.repeat(32), label: 'B 其他环境' }] } : account(),
      csrf: 'fixture-' + fixtureIdentity });
    if (url.pathname === '/api/fixture-identity') {
      const { identity, reset } = await read();
      if (reset) { fixtureWorkspace = null; clearedRecords = 0; logoutCalls = 0; }
      fixtureIdentity = identity;
      return json({ clearedRecords, logoutCalls });
    }
    const reject = (status, code) => {
      response.writeHead(status, { 'content-type': 'application/json', 'x-web-session-probe': request.headers['x-web-session-probe'] ?? '' });
      response.end(JSON.stringify({ code, error: '请求校验失败' }));
    };
    if (url.pathname === '/api/me') {
      if (['missing', 'expired'].includes(fixtureIdentity)) return reject(401, 'WEB_SESSION_' + fixtureIdentity.toUpperCase());
      return json(state());
    }
    if (url.pathname === '/api/logout') {
      logoutCalls++;
      if (request.headers['x-csrf-token'] !== state().csrf) return reject(403, 'WEB_IDENTITY_CHANGED');
      fixtureIdentity = 'missing';
      return json({ ok: true });
    }
    if (url.pathname === '/api/sessions') return json({ sessions: [
      { id: 'demo-session', title: '已设置的会话', workspace: fixtureWorkspace },
      { id: 'demo-older', title: '其他会话' },
    ] });
    if (url.pathname === '/api/sessions/demo-session/workspace') {
      if (request.method === 'PUT') {
        const { path, confirmation } = await read();
        if (workspaceMigration && !fixtureWorkspace && path === '项目' && confirmation !== 'fixture-confirmation')
          return json({ migration: { token: 'fixture-confirmation', from: '~/mydir/codex/workspace/20261229-084121', to: '~/mydir/codex/workspace-list/项目',
            entries: [{ directory: true, name: '工程目录' }, { directory: false, name: '.config' }] } });
        fixtureWorkspace = path;
        return json({ path, migrated: confirmation === 'fixture-confirmation' });
      }
      return json({ path: fixtureWorkspace });
    }
    if (url.pathname === '/api/sessions/workspace-tree') {
      if (request.method === 'POST') {
        const { path } = await read();
        fixtureFolders.push(path);
        return json({ path });
      }
      const parent = url.searchParams.get('path');
      return json({ files: fixtureFolders.filter(path => path.split('/').slice(0, -1).join('/') === parent)
        .map(path => ({ path, name: path.split('/').at(-1), directory: true })) });
    }
    if (url.pathname === '/api/fixture-workspace-update') {
      workspaceUpdated = true;
      return json({ ok: true });
    }
    if (url.pathname === '/api/sessions/demo-session/workspace-files') {
      const path = url.searchParams.get('path');
      if (fixtureWorkspace === '333') {
        const names = { '': ['新建文件夹', 'a'], '新建文件夹': ['新建文件夹', 'b'], a: ['b'], 'a/b': ['c'] }[path] ?? [];
        const files = names.map(name => ({ name, directory: true }));
        if (path === '新建文件夹' && workspaceUpdated) files.unshift({ name: '新增.txt', directory: false });
        const revision = workspaceUpdated ? 'second' : 'first';
        if (url.searchParams.get('after') === revision) {
          await new Promise(resolve => setTimeout(resolve, 300));
          return json({ workspace: fixtureWorkspace, revision, unchanged: true });
        }
        return json({ workspace: fixtureWorkspace, files, revision });
      }
      return json({ workspace: fixtureWorkspace, files: path ? [{ name: '文件.txt', directory: false }] : [{ name: '子目录', directory: true }] });
    }
    if (url.pathname === '/api/files/compression') return json({ rate: 1, jobs: clearedRecords ? [] :
      [{ id: 'first', source: '测试.jpg', total: 1, done: 1, skipped: 0, state: 'done', fee: 1 }] });
    if (url.pathname === '/api/files/compression/first/record' && request.method === 'DELETE') {
      clearedRecords++;
      return json({ ok: true });
    }
  }
  if (q261223 && request.method === 'POST' && url.pathname === '/api/sessions') {
    await read();
    await new Promise(resolve => setTimeout(resolve, 850));
    newSessionFixture = { id: 'new-fixture-session', title: '新会话', modified: new Date().toISOString() };
    return json({ id: newSessionFixture.id });
  }
  if (process.argv.includes('--usage-fixture') && ['/api/codex/usage','/api/admin/codex-usage'].includes(url.pathname)) {
    if (adminView) await new Promise(resolve => setTimeout(resolve, 250));
    const stats = { tokens: url.searchParams.has('session') ? 1000 : 2000, input: 1400, cached: 400, uncached: 1000, output: 600, reasoning: 220, plain_output: 380,
      updated: Date.now(), events: 1, tasks: 1, missing_tasks: 0, partial: 0 };
    if (adminView) Object.assign(stats, { credits: '0.625000', usd: '0.025000', credits_events: 1, usd_events: 1 });
    return json({ total: stats, trend: [{ label: '2026-12-23', ...stats }],
      rows: [{ key: 'gpt-6.2-sol', label: adminView ? '客户样本' : '历史模型显示名', ...stats,
        ...(adminView && { environmentAlias: '测试环境别名', accountLabel: 'sample@example.test' }) }], more: false });
  }
  if (process.argv.includes('--usage-fixture') && url.pathname === '/api/sessions')
    return json({ sessions: [{ id: 'demo-session', nativeId: 'fixture-native-session', title: '会话筛选样本', modified: new Date().toISOString() }] });
  if (process.argv.includes('--usage-fixture') && url.pathname === '/api/models')
    return json({ models: [{ model: 'gpt-6.2-sol', label:'动态模型显示名', efforts:['high'], defaultEffort:'high', isDefault:true }] });
  if (process.argv.includes('--usage-fixture') && url.pathname === '/api/admin/codex-usage/rates')
    return json({ rates: [{ id: 1, currency: 'credits', speed: 'standard', model: 'gpt-6.2-sol', input: 50000000, cached: 2500000,
      output: 250000000, effective: Date.now(), context: 'all', plans: '*', source: 'https://help.openai.com/' }] });
  if (process.argv.includes('--usage-fixture') && clientWorkspace && url.pathname === '/api/files')
    return json({ uploadRoot, files: [{ name:'sample.html', path:'sample.html', directory:false, size:100 }] });
  if (process.argv.includes('--usage-fixture') && url.pathname === '/api/files/webview' && request.method === 'POST') {
    if ((await read()).path !== 'sample.html' || url.searchParams.get('environment') !== environments[0].id) {
      response.writeHead(403); return response.end();
    }
    return json({ url:'/alice/webview/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/sample.html' });
  }
  if (process.argv.includes('--usage-fixture') && url.pathname === '/alice/webview/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/sample.html') {
    response.writeHead(200, { 'content-type':'text/html; charset=utf-8' });
    return response.end('<!doctype html><main>同窗口已预览</main>');
  }
  if (messageDebug && url.pathname === '/api/sessions/demo-session/events') return json({ cursor: 3, generation: '1:2', events: [
    ...(q261223 ? [
      { id: 'debug-earlier', turnId: 'earlier-turn', role: 'user', text: '最早的消息', time: '2026-12-22T02:00:00Z' },
    ] : []),
    { id: 'debug-user', turnId: 'debug-turn', role: 'user', text: '诊断测试问题' },
    { id: 'debug-image', turnId: 'debug-turn', role: 'operation', text: '', step: { id: 'debug-image', label: '生成图片',
      imageState: 'completed', imageSource: 'generated', image: 'thread/original.png' } },
    { id: 'debug-answer', itemId: 'debug-native-item', turnId: 'debug-turn', role: 'assistant', phase: 'final_answer',
      text: '[诊断测试图片](' + uploadRoot + '/copy.png)' +
        (q261223 ? '\n\n```javascript\nconst sample = "keep indents";\n  console.log(sample);\n```' : '') },
  ] });
  if (messageDebug && url.pathname === '/api/files/preview-pairs') return json({ pairs: [{ generated: 'thread/original.png', upload: 'copy.png' }], sizes: {} });
  if (messageDebug && url.pathname === '/api/files/preview' && url.searchParams.get('source') === 'generated') {
    const body = JSON.stringify({ code: 'ENOENT' });
    return response.writeHead(404, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }).end(body);
  }
  if (q261221 && url.pathname === '/api/files/compression') {
    if (request.method === 'POST') {
      const submitted = await read();
      if (submitted.path !== 'src' || submitted.scale !== 100 || submitted.quality !== 90) throw Error('压图表单参数无效');
      compressionFixture = { id: submitted.id, source: submitted.path, directory: true, done: 0, skipped: 0, total: 3, state: 'queued' };
      return json(compressionFixture);
    }
    return json({ jobs: compressionFixture ? [compressionFixture] : [], rate: 1 });
  }
  if (q261221 && url.pathname === '/api/files/folder' && request.method === 'POST') {
    createdOutputDirectories.add((await read()).path);
    return json({ ok: true });
  }
  if (q261221 && url.pathname === '/api/files' && url.searchParams.get('path')) {
    const parent = url.searchParams.get('path');
    const files = [...createdOutputDirectories].flatMap(path => {
      const separator = path.lastIndexOf('/');
      return path.slice(0, separator) === parent ? [{ name: path.slice(separator + 1), path, directory: true }] : [];
    });
    return json({ uploadRoot, files });
  }
  if (q261221 && url.pathname === '/api/sessions/demo-session/messages' && request.method === 'POST') {
    directorySubmissions.push((await read()).baseOutputDir ?? null);
    return json({ accepted: true });
  }
  if (q261221 && url.pathname === '/api/fixture/q261221-1') return json(directorySubmissions);
  if (applicationReview && url.pathname === '/api/fixture/q261220-3') return json({ queueActions, submittedApplication });
  if (applicationReview && url.pathname === '/api/sessions/demo-session/queue') {
    const action = await read();
    queueActions.push(action);
    const item = queuedMessages.find(row => row.id === action.entryId);
    if (!item) { response.writeHead(404); return response.end(); }
    queuedMessages.splice(queuedMessages.indexOf(item), 1);
    return json({ text: item.text });
  }
  if (applicationReview && url.pathname.endsWith('/live')) return json({
    ...idleTurn, busy: true, turnId: 'fixture-turn', status: '正在处理', queued: queuedMessages.map(item => item.text),
    queueEntries: queuedMessages, revision: 3 - queuedMessages.length,
  });
  if (applicationReview && url.pathname === '/api/account/runtime-slots/application') {
    submittedApplication = await read();
    return json({ id: submittedApplication.id, status: 'pending' });
  }
  if (applicationReview && url.pathname === '/api/admin/general-tickets')
    return json({ rows: [fixtureApplication, { ...fixtureApplication, id: 'returned-fixture', status: 'returned' }], page: 1, size: 30, total: 2 });
  if (applicationReview && url.pathname === '/api/admin/general-tickets/ticket-fixture')
    return json(Object.assign(fixtureApplication, await read(), { handled: Date.now() }));
  if (managedAdminReads) {
    if (url.pathname === '/api/fixture/managed-admin-reads') return json(managedReads);
    if (url.pathname === '/api/admin/accounts') {
      managedReads.accounts++;
      await new Promise(resolve => setTimeout(resolve, 9000));
      managedReads.accountsReturned = true;
      return json({ accounts: customers });
    }
    if (url.pathname === '/api/admin/linux-users') {
      const attempt = ++managedReads.linux;
      await new Promise(resolve => setTimeout(resolve, 220));
      if (attempt === 1) {
        response.writeHead(503, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ error: 'first read fixture' }));
      }
      return json({ users: [{ uid: 1000, username: `managed-fixture-${attempt}`, home: '/home/codex-user-fixture', label: '测试环境' }] });
    }
    if (url.pathname === '/api/admin/linux-users/1000/codex-status') {
      managedReads.status++;
      await new Promise(resolve => setTimeout(resolve, 900));
      return json({ status: 'signed_in' });
    }
  }
  if (adminHistoryFixture && url.pathname === '/api/fixture/admin-history') {
    if (url.searchParams.has('block')) activityBlocked = url.searchParams.get('block') === '1';
    return json(historyHits);
  }
  if (adminHistoryFixture && ['/api/admin/milk', '/api/admin/client-activity'].includes(url.pathname)) {
    const kind = url.pathname.endsWith('/milk') ? 'milk' : 'activity';
    if (++historyHits[kind] === 1 || kind === 'activity' && activityBlocked) {
      response.writeHead(503, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ error: '隔离测试暂时无法读取记录' }));
    }
    const page = Number(url.searchParams.get('page'));
    return json({ total: 301, records: [{ id: kind + page, username: kind === 'milk' ? 'fixture-milk-' + page : 'fixture-activity',
      note: '运行环境槽位租用', kind: 'upload', delta: -2, occurred: Date.now() }] });
  }
  if (slowBackupFixture && url.pathname === '/api/fixture/backup-reads') return json(backupReads);
  if (slowBackupFixture && url.pathname === '/api/admin/backups') {
    const read = ++backupReads.started;
    backupReads.peak = Math.max(backupReads.peak, ++backupReads.active);
    await new Promise(resolve => setTimeout(resolve, 3200));
    backupReads.active--;
    const job = { id: 'f'.repeat(32), sequence: 1, kind: 'user', created: Date.now(), status: read === 1 ? 'running' : 'completed',
      detail: read === 1 ? '示例文件 1' : '示例备份清单', files: read, total_files: 2, bytes: read * 100, total_bytes: 200, residue: 0 };
    return json({ destinations: [], active: read === 1 ? job : undefined, history: read === 1 ? [] : [job], total: read === 1 ? 0 : 1, page: 1, size: 30 });
  }
  if (themeReview && url.pathname === '/api/account/balance') return json({ balance: 450, frozen: 65, available: 385 });
  if (themeReview && url.pathname === '/api/account/milk/statement') {
    const page = Number(url.searchParams.get('page'));
    return json({ balance: 450, frozen: 65, available: 385, page, size: 50, total: 51,
      entries: [{ id: 'wallet-' + page, purpose: '测试页 ' + page, delta: 15, balance: 450, occurred: Date.now() }] });
  }
  if (q216Review) {
    if (url.pathname === '/api/q216/state') return json({ reminderRequested, reminderSnoozed, reminderLater, deleteAttempts, quotaAttempts, uploadShortages, downloadShortages, supportRedeemed });
    if (url.pathname === '/api/account/totp-reminder') {
      const { snooze, later } = await read();
      if (Number.isSafeInteger(later)) { reminderLater = true; return json({ due: false, nextAt: Date.now() + 250 }); }
      const due = !reminderRequested || reminderLater && !reminderShownAgain;
      reminderRequested = true;
      if (reminderLater) reminderShownAgain = true;
      if (snooze) reminderSnoozed = true;
      return json({ due: due && !snooze, nextAt: Date.now() + (snooze ? 3 : 2) * 86400_000 });
    }
    if (url.pathname === '/api/account/totp/start') return json({ uri: 'otpauth://totp/Fixture?secret=' + key });
    if (url.pathname === '/api/support/redeem') {
      const { token } = await read();
      if (token !== 'a'.repeat(43) || supportRedeemed) throw Error('Invalid fixture support token');
      supportRedeemed = loggedIn = true;
      return json({ account: account(), csrf: 'fixture-only' });
    }
    if (url.pathname === '/api/admin/accounts/2/support-link') return json({ path: '/support/#' + 'a'.repeat(43), expires: Date.now() + 120_000 });
    if (url.pathname === '/api/admin/operations/activity-rewards') {
      if (request.method === 'PUT') rewardSettings.next = { ...(await read()), starts: Date.parse('2026-12-17T00:00:00+08:00') };
      return json(rewardSettings);
    }
    if (url.pathname === '/api/account/activity-rewards') return json([0, 6, 12, 18].map(startHour => ({ startHour, endHour: startHour + 6, earned: startHour === 0, amount: 22 })));
    if (url.pathname === '/api/account/milk/statement') {
      const page = Number(url.searchParams.get('page')) || 1;
      return json({ balance: 450, frozen: 0, available: 450, page, size: 50, total: 51,
        entries: [{ id: 'fixture-page-' + page, purpose: '流水夹具-' + page, delta: 15, balance: 450, occurred: Date.now() }] });
    }
    if (url.pathname === '/api/uploads/chunks' && request.method === 'POST') {
      const { name } = await read();
      if (name.startsWith('milk')) return json({ received: 0, chunkSize: 1024 });
      quotaAttempts++;
      response.writeHead(413, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ error: '网盘配额超限，请释放空间或扩容后再上传', code: 'STORAGE_QUOTA' }));
    }
    if (url.pathname.startsWith('/api/uploads/chunks/') && request.method === 'PUT') {
      for await (const _chunk of request) { /* Read the upload before returning the metering error. */ }
      uploadShortages++;
      response.writeHead(409, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ error: '可用奶粉不足，已暂停传输', code: 'MILK_INSUFFICIENT' }));
    }
    if (url.pathname === '/api/sessions/demo-session/messages' && request.method === 'POST') {
      await read();
      response.writeHead(409, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ error: '可用奶粉余额不足', code: 'MILK_INSUFFICIENT' }));
    }
    if (url.pathname === '/api/files/download' && url.searchParams.get('path') === 'README.md') {
      const downloadSocket = sockets?.sockets.sockets.get(url.searchParams.get('downloadSocket'));
      if (!downloadSocket) { response.writeHead(409); return response.end(); }
      downloadShortages++;
      downloadSocket.emit('download.insufficient', '可用奶粉余额不足');
      response.writeHead(204);
      return response.end();
    }
    if (url.pathname === '/api/sessions/demo-older' && request.method === 'DELETE') {
      const success = ++deleteAttempts > 1;
      await new Promise(resolve => setTimeout(resolve, 1100));
      if (success) { hiddenOlder = true; return json({ ok: true }); }
      response.writeHead(409, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ error: '会话删除失败样本' }));
    }
    if (url.pathname.endsWith('/live')) return json({ ...idleTurn, contextPercent: 64, revision: 2 });
    if (url.pathname === '/api/admin/accounts/2/finance') return json({ customer: { username: 'alice', milk: 450 },
      core: { net: 13900 }, composition: [{ purpose: '运行环境槽位租用', net: 11200 },
        { purpose: '客户额外运行环境月费', net: 2800 }, { purpose: '退款样本', net: -100 }],
      spend: Array.from({ length: followup ? 18 : 1 }, (_, i) => ({
        period: url.searchParams.get('spendPeriod') === '周' ? '2026-12-21' : url.searchParams.get('spendPeriod') === '月' ? '2026-12' : '2026-12-25',
        purpose: ['运行环境槽位租用', '闲置运行环境存储费'][i] ?? '消费分类 ' + i, amount: i === 2 ? -5 : 15,
      })),
      rental: { active: 2800, prepaid: 8400, periods: [{ starts: 1796054400000, end: 1798732800000, slots: 3, paid: 2800, status: '当月生效' },
        { starts: 1798732800000, end: 1801411200000, slots: 3, paid: 2800, status: '未来预付' }] },
      forecast: { rented: [], capacity: 1073741824 }, balance: [], trend: [], ledger: [], purposes: [], total: 0, size: 80 });
  }
  if (imageCleanupFixture && url.pathname.includes('/home-storage/')) {
    const candidate = { id: 'a'.repeat(64), image: '原始副本.png', bytes: 1024, duplicate: '成品/海报.png', state: '已确认无引用，可清理副本', selectable: true };
    if (url.pathname.endsWith('/images')) return json({ entries: [candidate,
      { id: 'b'.repeat(64), image: '留存.png', bytes: 1024, state: '仍有会话引用或归属会话仍保留', selectable: false }] });
    if (url.pathname.endsWith('/images/plan')) {
      const data = await read();
      if (data.images?.length !== 1 || data.images[0] !== candidate.id) throw new Error('Invalid image plan');
      return json({ id: 'fixture', expires: Date.now() + 120000, entries: [{ image: candidate.image, export: candidate.duplicate, bytes: 1024 }] });
    }
    if (url.pathname.endsWith('/images/execute')) {
      const data = await read();
      if (data.id !== 'fixture' || data.confirmation !== '清理生图副本') throw new Error('Missing cleanup confirmation');
      return json({ results: [{ status: '完成' }] });
    }
    if (url.pathname.endsWith('/history')) return json([]);
    return json({ home: '/home/test', scanned: Date.now(), skipped: { inaccessible: 0, mounts: 0 }, size: { allocated: 2000 },
      groups: {}, largest: [], sessions: [], databases: [], trash: 0 });
  }
  if (q215Review && url.pathname === '/api/account/milk') return json({ balance: 450, frozen: 0, available: 450,
    quota: 2 * 1024 ** 3, version: 3, entries: [{ purpose: 'transfer_up_base', delta: -2, occurred: Date.now() }, { purpose: 'transfer_up_tail', delta: -1, occurred: Date.now() }],
    options: [{ bytes: 2.5 * 1024 ** 3, amount: 1300 }, { bytes: 3 * 1024 ** 3, amount: 3500 }] });
  if (q215Review && url.pathname === '/api/account/balance') return json({ balance: 450, available: 450 });
  if (q215Review && url.pathname === '/api/q15/qr') { q215Qr = url.searchParams.get('enabled') !== '0'; return json({ ok: true }); }
  if (q215Review && url.pathname === '/api/account/recharge') return json({ qr: q215Qr ? q215Image : null,
    monthly: [[30, 3000]], recharge: [[10, 1000], [20, 2050]], slotPrices: [0, 1200, 2000, 2800], slotYuanPrices: [0, 12, 20, 28], taskSlotYuan: 5 });
  if (q2155Review && url.pathname === '/api/account/monthly-plans')
    return json([{ tier: 50, starts: Date.now(), ends: Date.now() + 86400000, milk: 5100, released: null }]);
  if (q2155Review && url.pathname === '/api/account/activity-rewards') return json([{ startHour: 0, endHour: 8, earned: true, amount: 15 }]);
  if (q2155Review && url.pathname === '/api/q15/preview-count') return json({ previewRequests });
  if (q2155Review && url.pathname === '/api/files/media') {
    previewRequests++;
    const image = Buffer.from(q215Image.split(',')[1], 'base64');
    response.writeHead(200, { 'content-type': 'image/png', 'content-length': image.length, 'cache-control': 'no-store' });
    return response.end(image);
  }
  if (q2155Review && url.pathname === '/api/files') return json({ files: [
    { name: '缓存样本.png', path: '缓存样本.png', size: 71, version: 'fixture-1', modified: '2026-12-15T23:59:00Z', realPath: '/fixture/缓存样本.png' },
    { name: '切换样本.png', path: '切换样本.png', size: 71, version: 'fixture-2', modified: '2026-12-15T23:58:00Z', realPath: '/fixture/切换样本.png' },
    { name: '统计目录', path: '统计目录', directory: true, version: 'directory-fixture', realPath: '/fixture/统计目录' },
  ] });
  if (q2155Review && url.pathname === '/api/files/directory-sizes')
    return json({ results: [{ path: '统计目录', bytes: 2048 }] });
  if (q2155Review && url.pathname.endsWith('/model-catalog'))
    return json({ models: [{ model: 'fixture-model', label: '模型样本', efforts: ['low', 'high'] }] });
  if (q215Review && url.pathname === '/api/account/recharge/slot-quote') {
    const { slots, months } = await read();
    const quote = fixtureSlotQuote(slots, months, 2, 3);
    return json({ ...quote, yuan: quote.total / 100, milkPerYuan: 100 });
  }
  if (q215Review && url.pathname === '/api/admin/quota/reserve-slots') return json({ override: null, automatic: 1 });
  if (q215Review && (url.pathname === '/api/account/task-slots' || url.pathname.endsWith('/task-slots')))
    return json({ base: 2, environments: environments.map(env => ({ ...env, slots: 2 })), rentals: [], total: 4 });
  if (q215Review && url.pathname.endsWith('/runtime-slots')) return json({
    environments: environments.map((env, index) => ({ ...env, slot: index ? null : 0 })),
    current: 3, fees: slotFees, periods: [{ month: 1 }, { month: 2 }], leases: [], idleDaily: 20
  });
  if (q215Review && url.pathname.endsWith('/runtime-slots/quote')) {
    const { slots, months } = await read();
    return json(fixtureSlotQuote(slots, months, 3, 2));
  }
  if (q215Review && url.pathname.endsWith('/runtime-slots/purchase')) {
    slotSettlementRequests.push({ path: url.pathname, ...await read() });
    await new Promise(resolve => setTimeout(resolve, 300));
    if (slotSettlementRequests.length === 1) {
      response.writeHead(503, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ error: '结算服务暂不可用，请稍后重试' }));
    }
    return json({ balance: 5000 });
  }
  if ((q215Review || q216Review) && url.pathname === '/api/admin/operations') return json({ qr: q215Image, telegramConfigured: false, chat: null });
  if (q215Review && url.pathname === '/api/admin/recharge-tickets') return json([{ id: 'fixture-payment', username: 'alice', created: Date.now(), yuan: 92, status: 'pending', notified: 0 }]);
  if (q215Review && url.pathname === '/api/admin/recharge-tickets/fixture-payment') return json({
    username: 'alice', yuan: 92, status: 'pending', items: { slotYuan: 12, monthlyYuan: 60, exchange: 20, exchangeMilk: 2050, slots: 1, slotMonths: 1, months: 2, monthly: 30 }, proof: [q215Image] });
  if (sendOrder && url.pathname === '/api/send-order') {
    if (request.method === 'POST') releaseSend?.();
    return json({ deliveredEarly });
  }
  if (sendOrder && url.pathname.endsWith('/messages') && request.method === 'POST') {
    const { text } = await read();
    if (text === '拒绝这条消息') {
      await new Promise(resolve => setTimeout(resolve, 200));
      response.writeHead(409, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ error: '测试拒绝发送' }));
    }
    if (!firstTurn) {
      firstTurn = { ...idleTurn, busy: true, status: '实时事件先到', turnId: 'turn-1', userItemId: 'early', userText: text, revision: 1 };
      await new Promise(resolve => { releaseSend = resolve; });
      firstTurn = { ...firstTurn, busy: false, status: '已完成', revision: 2 };
      return json({ accepted: true, state: firstTurn });
    }
    await new Promise(resolve => setTimeout(resolve, 300));
    const receipt = { ...idleTurn, busy: true, status: '等待原生历史', nativeUserItems: true, turnId: 'turn-2', userText: text, revision: 3 };
    secondTurn = receipt;
    setTimeout(() => { secondTurn = { ...receipt, busy: false, userItemId: 'native-second', revision: 4 }; }, 500);
    return json({ accepted: true, state: receipt });
  }
  if (sendOrder && url.pathname.endsWith('/live')) {
    if (firstTurn?.busy) deliveredEarly = true;
    return json(secondTurn ?? firstTurn ?? idleTurn);
  }
  if (sendOrder && url.pathname.endsWith('/events')) {
    const events = [legacyUser];
    if (firstTurn?.busy === false) events.push({ ...legacyUser, id: 'first-event', itemId: firstTurn.userItemId, turnId: firstTurn.turnId, text: firstTurn.userText });
    if (secondTurn?.busy === false) events.push({ ...legacyUser, id: 'second-event', itemId: secondTurn.userItemId, turnId: secondTurn.turnId, text: secondTurn.userText });
    const cursor = Number(url.searchParams.get('cursor'));
    return json({ events: events.slice(cursor), cursor: events.length, generation: '1:1',
      ...(!cursor && { turns: [legacyTurn, ...[firstTurn, secondTurn].filter(turn => turn?.busy === false)] }) });
  }
  if (fileViewReview && url.pathname === '/api/desktop/update') return json({ profile: 'SG_TEST', build: '20261227.120000.002', sha256: 'a'.repeat(64) });
  if (url.pathname === '/api/bootstrap') { if (bootstrapDelay) await new Promise(resolve => setTimeout(resolve, bootstrapDelay)); return json({ required: !bound, surface: clientView ? 'client' : 'admin', enrollmentAllowed: true }); }
  if (url.pathname === '/api/me') { if (loggedIn) return json({ account: account(), csrf: 'fixture-only' }); response.writeHead(401, { 'content-type': 'application/json' }); response.end('{"error":"fixture: not logged in"}'); return; }
  if (url.pathname === '/api/admin/totp/start') { loggedIn = true; return json({ account: account(), csrf: 'fixture-only', secret: key, uri: 'otpauth://totp/UI%20fixture?secret=' + key + '&issuer=UI%20fixture&digits=6&period=30' }); }
  if (url.pathname === '/api/admin/totp/confirm') { bound = true; return json({ account: account(), csrf: 'fixture-only' }); }
  if (url.pathname === '/api/fixture-state') return json({ accountPosts, workbenchRequests, delayed, usedCards, slotSettlementRequests });
  if (firstCodexReview && !alternate) {
    const account = { id: 'first', type: 'chatgpt', email: 'first@example.test' };
    if (url.pathname === '/api/codex/account') return json(firstCodexBound ? { status: 'ready', account } : { status: 'required' });
    if (url.pathname === '/api/codex/binding') return json({ bound: firstCodexBound, generation: firstCodexBound ? 'active' : 'empty' });
    if (url.pathname === '/api/codex/bindings') return json({
      current: firstCodexBound ? account.id : null, generation: firstCodexBound ? 'active' : 'empty', accounts: firstCodexBound ? [account] : [],
    });
    if (url.pathname === '/api/fixture/authorize-first-codex' && request.method === 'POST') {
      if (!firstCodexPending) throw Error('Demo authorization needs a pending login');
      firstCodexAuthorized = true;
      return json({ ok: true });
    }
    if (url.pathname === '/api/codex/bindings/login') {
      if (request.method === 'POST') {
        const body = await read();
        if (url.searchParams.get('environment') !== environments[0].id || body.generation !== 'empty' || body.mode !== 'device')
          throw Error('Invalid first bind request');
        firstCodexPending = true;
      }
      if (firstCodexPending && firstCodexAuthorized) {
        firstCodexPending = false;
        firstCodexBound = true;
        return json({ status: 'ready' });
      }
      return json({ status: 'pending', mode: 'device', code: 'FIXTURE-CODE', url: 'https://auth.openai.com/codex/device' });
    }
  }
  if (q210Review && url.pathname === '/api/codex/logout') { q210Codex = false; return json({ ok: true }); }
  if (q261225 && url.pathname === '/api/codex/bindings/switch' && request.method === 'POST') {
    const body = await read();
    changingCodex = true;
    await new Promise(resolve => setTimeout(resolve, 800));
    selectedCodex = body.id; changingCodex = false;
    return json(codexBindings());
  }
  if (q261225 && ['/api/codex/bindings','/api/codex/binding','/api/codex/account'].includes(url.pathname)) {
    if (stallAccount && url.pathname.endsWith('/account')) return;
    if (changingCodex) {
      response.writeHead(409, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ code: 'CODEX_ACCOUNT_SWITCHING', error: '正在切换 Codex 账号，请稍后重试' }));
    }
    if (url.pathname.endsWith('/bindings')) return json(codexBindings());
    if (url.pathname.endsWith('/binding')) return json({ bound: true, generation: selectedCodex, credentialGeneration: selectedCodex });
    return json({ status: 'ready', account: { email: selectedCodex + '@example.test', type: 'chatgpt' } });
  }
  if (url.pathname === '/api/codex/binding') return json({ bound: !q210Review || q210Codex, generation: q210Codex ? 'bound' : 'unbound' });
  if (url.pathname === '/api/files/capacity') return json({ used: 2_500_000, total: 512_000_000 });
  if (q210Review && url.pathname === '/api/account/totp/start') return json({ uri: 'otpauth://totp/Codex%3Aalice?secret=' + key });
  if (q210Review && url.pathname === '/api/account/milk') return json({ balance: 450, frozen: 0, available: 450, quota: 512_000_000, storage: [], entries: [] });
  if (q210Review && url.pathname.endsWith('/subagents')) return json(url.searchParams.has('child') ? {
    messages: [{ id: 'child-latest', role: 'operation', text: '', step: { id: 'changed', label: '已创建', text: 'notes.md', done: true } }],
    generation: '2:1', before: null,
  } : { children: [{ id: 'child', nativeId: 'agent-child', title: 'Araq', marker: 'child-latest' }] });
  if (q210Review && url.pathname === '/api/trash') return json({ entries: [] });
  if (q210Review && url.pathname === '/api/files/text') {
    if (request.method === 'PUT') { q210Text = (await read()).text; return json({ version: 'edit-2' }); }
    const name = url.searchParams.get('path');
    return json({ name, text: name === 'README.md' ? q210Text : '相邻文件', editable: true, version: 'edit-1' });
  }
  if (settingsReview && url.pathname === '/api/rules') {
    const id = url.searchParams.get('session');
    if (request.method === 'POST') {
      const body = await read();
      if (body.action === 'configure') fixtureRules.set(body.scope === 'session' ? id : 'user', body.config);
      return json({ ok: true });
    }
    const pathRules = ['path-base-on-CODEX_UPLOAD v2.md', 'path-base-on-CODEX_UPLOAD v3.md'];
    const user = fixtureRules.get('user') ?? { schemaVersion: 1, scope: 'user', enabled: true,
      rules: ruleChoiceReview ? pathRules.map((file, index) => ({ file, enabled: index === 1, injectContent: index === 0 })) : [] };
    const session = fixtureRules.get(id) ?? { schemaVersion: 1, scope: 'session', sessionId: id, enabled: true, rules: [] };
    return json({ files: ruleChoiceReview ? ['synthetic.md', ...pathRules] : ['synthetic.md'], user: { version: 'fixture', value: user }, session: { version: 'fixture', value: session },
      changedRules: ['previous.md'], effective: user.rules.filter(rule => user.enabled && rule.enabled).map(rule => ({ filename: rule.file, scope: 'user', injectContent: rule.injectContent })) });
  }
  if (settingsReview && url.pathname.endsWith('/messages') && request.method === 'POST') {
    await read();
    await new Promise(resolve => setTimeout(resolve, 650));
    return json({ accepted: true });
  }
  if (settingsReview && clientWorkspace && url.pathname.endsWith('/events')) return json({
    events: Number(url.searchParams.get('cursor')) ? [] : [
      { id: 'attachment-sample', role: 'user', text: '查看附件', attachments: [{ path: 'sample.txt', image: false }] },
      { id: 'code-sample', role: 'assistant', text: '\x60\x60\x60ts\nconst ready = await initialize();\n\x60\x60\x60' },
    ],
    cursor: 2, generation: '1:1',
  });
  if (settingsReview && !process.argv.includes('--idle-composer') && url.pathname.endsWith('/live')) return json({
    busy: true, turnId: 'fixture-turn', userText: '会话进度样本', status: '正在处理',
    messages: [], progress: [{ id: 'step', label: '会话钩子', text: '可见输出样本' }], revision: 1,
  });
  if ((expandedRound || q2 || poolReview) && url.pathname === '/api/admin/client-activity') {
    const page = Number(url.searchParams.get('page'));
    const size = Number(url.searchParams.get('size'));
    return json({ total: 151, records: Array.from({ length: page === 1 ? size : 1 }, (_, i) =>
      ({ id: (page - 1) * size + i + 1, username: '客户-' + (i + 1 + (page - 1) * size), label: '运行环境甲', kind: 'question', ip: '192.0.2.1', occurred: 1796500000000 })) });
  }
  if (expandedRound && url.pathname === '/api/admin/milk') return json({ total: 1, records: [{ id: 1, username: 'alice', delta: 450, note: '测试发放', occurred: 1796500000000 }] });
  if (expandedRound && url.pathname === '/api/quota/reset-card') { usedCards++; return json({ outcome: 'reset' }); }
  if (expandedRound && url.pathname === '/api/login') { loggedIn = true; return json({ account: account(), csrf: 'fixture-only' }); }
  if ((expandedRound || uploadBatchReview) && url.pathname === '/api/transfers' && request.method === 'POST') {
    const { id } = await read();
    if (uploadBatchReview) { fixtureBatch.id = id; fixtureBatch.frozen = 2; }
    return json({ id });
  }
  if ((expandedRound || uploadBatchReview) && /^\/api\/transfers\/[^/]+\/end$/.test(url.pathname) && request.method === 'POST') {
    if (uploadBatchReview && url.pathname === '/api/transfers/' + fixtureBatch.id + '/end') {
      if (++fixtureBatch.endRequests === 1) {
        response.writeHead(503, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ error: '隔离测试暂时无法结算' }));
      }
      fixtureBatch.frozen = 0;
    }
    return json({ ok: true });
  }
  if (uploadBatchReview && url.pathname === '/api/fixture/upload-batch') return json(fixtureBatch);
  const rejectUploadFixture = (name, id, task) => {
    fixtureBatch.rejected.push({ name, id, task });
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: '文件类型禁止上传' }));
  };
  if ((expandedRound || uploadBatchReview) && url.pathname === '/api/uploads/chunks') {
    const body = await read();
    if (uploadBatchReview && body.name.endsWith('.exe')) return rejectUploadFixture(body.name, body.id, body.transferTask);
    const index = fixtureUploads.size + 1;
    fixtureUploads.set(body.id, { ...body, index });
    return json({ id: body.id, received: 0, chunkSize: 2 * 1024 ** 2 });
  }
  if ((expandedRound || uploadBatchReview) && url.pathname.startsWith('/api/uploads/chunks/')) {
    const row = fixtureUploads.get(url.pathname.split('/')[4]);
    if (request.method === 'PUT') {
      let received = 0;
      for await (const block of request) received += block.length;
      if (uploadBatchReview && row.transferTask === fixtureBatch.id) fixtureBatch.frozen = 3;
      return json({ received });
    }
    if (uploadBatchReview && row.name === 'bad-signature.png') return rejectUploadFixture(row.name, row.id, row.transferTask);
    const uploaded = '20261208/' + row.index + '_' + row.name;
    if (uploadBatchReview) fixtureBatch.completed.push(row.name);
    return json({ path: uploaded, originalName: row.name, realPath: uploadRoot + '/' + uploaded, image: row.mime.startsWith('image/') });
  }
  if (url.pathname === '/api/files' || url.pathname.startsWith('/api/sessions') || ['/api/models', '/api/quota'].includes(url.pathname)) {
    workbenchRequests++;
    if (process.argv.includes('--codex-auth')) {
      response.writeHead(409, { 'content-type': 'application/json' });
      return response.end('{"error":"fixture: Codex 尚未登录"}');
    }
  }
  if (poolReview && url.pathname === '/api/admin/recharge-tickets') return json([{ id: 'rent', username: 'alice', created: Date.now(), yuan: 17.01, status: 'pending' }]);
  if (poolReview && url.pathname === '/api/admin/recharge-tickets/rent') return json({ id: 'rent', username: 'alice', status: 'pending',
    items: { slots: 1, slotMonths: 1, slotYuan: 12, taskSlots: 1, taskMonths: 1, taskYuan: 5.01 }, proof: [q215Image] });
  if (poolReview && url.pathname === '/api/admin/recharge-tickets/rent/projects/parallel')
    return json({ kind: 'parallel', yuan: 5.01, reference: 'fixture', months: 1, quantity: 1 });
  if (poolReview && url.pathname === '/api/admin/recharge-tickets/rent/runtime-quote')
    return json({ currentSlots: 10, slots: 11, minimum: 10, maximum: 11, total: 10000, yuan: 100, milkPerYuan: 100,
      details: [{ month: 1, starts: Date.now(), before: 10, slots: 11, amount: 800 }, { month: 2, starts: Date.now() + 2678400000, before: 0, slots: 11, amount: 9200 }] });
  if (quotaLimitReview && url.pathname === '/api/admin/codex-pool') return json({ accounts: quotaRows, environments: [] });
  if (quotaLimitReview && url.pathname === '/api/admin/codex-pool/daily-limit' && request.method === 'PUT') {
    const { ids, limit } = await read();
    const accounts = quotaRows.filter(row => ids.includes(row.id));
    for (const row of accounts) row.quota = quotaFixture(limit, row.quota.remaining);
    return json({ accounts, limit });
  }
  if (poolReview && url.pathname === '/api/admin/codex-pool') return json({ accounts: poolRows, environments: [poolEnv] });
  if (poolReview && url.pathname === '/api/admin/linux-users/1000/codex-accounts') return json({
    environment: poolEnv, accounts: poolRows.filter(row => row.bindings.length).map(row => ({ ...row, current: row.bindings[0].current })),
  });
  if (poolReview && url.pathname.startsWith('/api/admin/codex-pool/')) {
    const { environment, ids } = await read();
    if (environment !== poolEnv.id) throw Error('Unexpected environment');
    const bind = url.pathname.endsWith('/bind');
    if (bind && ++poolBindAttempts === 1) {
      return json({ results: ids.map(id => ({ id, status: 'failed', error: '环境不可用，请刷新核对' })) });
    }
    if (bind) poolEnv.offline = false;
    return json({ results: ids.map(id => {
      const row = poolRows.find(item => item.id === id);
      if (bind && row.bindings.length) throw Error('Repeated binding');
      row.bindings = bind ? [{ ...poolEnv, current: id === poolRows[0].id }] : [];
      return { id, status: bind ? 'bound' : 'unbound' };
    }) });
  }
  if (url.pathname === '/api/admin/accounts') {
    if (request.method === 'POST') {
      let data = ''; for await (const chunk of request) data += chunk;
      const b = JSON.parse(data); accountPosts++;
      const id = 10 + accountPosts; customers.push({ id, username: b.username, enabled: true, admin: false, worker_uid: null }); return json({ id });
    }
    return json({ accounts: customers });
  }
  if (url.pathname === '/api/admin/linux-users') return json({ users: managedTerminal ? [{ uid: 1000, username: 'codex-user-fixture', home: '/home/codex-user-fixture', label: '测试环境', bound: true }] : [] });
  if (q2 && url.pathname === '/api/admin/linux-users/1000/codex-status') return json({ status: 'signed_in' });
  if (q2 && /^\/api\/admin\/accounts\/\d+\/activity$/.test(url.pathname)) return json({ lastAccess: 1796500000000, records: [{ id: 'fixture-event', kind: 'question', label: '测试环境', occurred: 1796500000000 }], next: null });
  if (managedTerminal && url.pathname === '/api/admin/linux-users/1000/terminal') return json({ id: 'fixture-terminal' });
  if (managedTerminal && url.pathname === '/api/admin/terminals/fixture-terminal') {
    if (request.method !== 'GET') return json({ ok: true });
    return json({ cursor: 1, closed: false, output: url.searchParams.get('cursor') === '0' ? [Buffer.from('fixture-shell> ').toString('base64')] : [] });
  }
  if (url.pathname === '/api/admin/audit') return json({ records: [{ id: 1, actorId: 1, ip: '2001:db8::1', started: '2026-12-05T00:00:00Z', groupName: '创建客户 Linux 环境', target: { username: 'alice', linuxUser: 'codex-user-alice', uid: 1000 }, steps: [{ action: '创建 Linux 用户', outcome: 'succeeded' }, { action: '绑定 Web 客户与 Linux 用户', outcome: 'skipped' }] }], nextBefore: null });
  if (url.pathname === '/api/models') return json({ models: [{model:'fixture-model',label:'Fixture model',efforts:['medium','high'],defaultEffort:'medium'}] });
  if (url.pathname === '/api/codex/account') {
    if (mercuryReview) return json({ status: 'ready', account: { email: 'fixture@example.test', type: 'chatgpt' } });
    if (q210Review) return json(q210Codex ? { status: 'ready', account: { name: '账号样本', email: 'fixture@example.test', type: 'chatgpt' } } : { status: 'required' });
    if (!process.argv.includes('--codex-auth')) return json({ status: 'ready' });
    return json(pendingLogin ? { status: 'pending', mode: 'device', code: 'FIXTURE-ONLY', url: 'https://auth.openai.com/codex/device' } : { status: 'required' });
  }
  if (url.pathname === '/api/codex/login') {
    pendingLogin = request.method === 'POST';
    return json(pendingLogin ? { status: 'pending', mode: 'device', code: 'FIXTURE-ONLY', url: 'https://auth.openai.com/codex/device' } : { status: 'required' });
  }
  if (url.pathname === '/api/prompts') {
    if (request.method === 'POST') { const value = { id: 'fixture-' + Date.now(), text: (await read()).text }; prompts.push(value); return json(value); }
    return json({ prompts });
  }
  if (url.pathname.startsWith('/api/prompts/')) {
    const id = url.pathname.split('/').at(-1);
    if (request.method === 'DELETE') prompts = prompts.filter(item => item.id !== id);
    if (request.method === 'PUT') { const item = prompts.find(item => item.id === id); item.text = (await read()).text; }
    return json({ ok: true });
  }
  if (url.pathname.endsWith('/preferences')) {
    const id = url.pathname + ':' + alternate;
    if (request.method === 'PUT') preferences.set(id, await read());
    return json(preferences.get(id) || {});
  }
  if (q261225 && url.pathname === '/api/quota') {
    const generation = selectedCodex;
    if (stalledQuota) {
      stalledQuota = false;
      response.once('close', () => { quotaClosed++; });
      return;
    }
    if (delayQuota && generation === 'plus') {
      delayQuota = false;
      await new Promise(resolve => setTimeout(resolve, 1350));
    }
    const firstRead = generation === 'plus' && ++plusReads <= 2 && process.argv.includes('--quota-first-read');
    const remaining = generation === 'plus' && !firstRead ? [30, process.argv.includes('--quota-first-read') ? 0 : 1] : [90, 9];
    return json({ available: true, signedIn: true, credentialGeneration: generation, bindingGeneration: generation,
      account: { email: generation + '@example.test', type: 'chatgpt' }, windows: [
      { minutes: 300, remaining: remaining[0] }, { minutes: 10080, remaining: remaining[1] },
    ] });
  }
  if (q261225 && url.pathname === '/api/fixture-delay-quota') {
    stalledQuota = url.searchParams.has('stall');
    delayQuota = !stalledQuota;
    return json({ ok: true, quotaClosed });
  }
  if (q261225 && url.pathname === '/api/fixture-quota-state') {
    if (url.searchParams.has('stallAccount')) stallAccount = true;
    return json({ quotaClosed });
  }
  if (url.pathname === '/api/quota') return json({ available:true, signedIn: firstCodexReview ? firstCodexBound : !q210Review || q210Codex,
    bindingGeneration: q210Review ? q210Codex ? 'bound' : 'unbound' : 'fixture', account: { email: 'demo@example.test', type: 'chatgpt' },
    windows:[{minutes:300,remaining:68,resetsAt:1796500000},{minutes:10080,remaining:81,resetsAt:1796800000}],
    ...(quotaLimitClient && { dailyQuota: { ...quotaFixture(quotaLimit, 81), available: quotaAvailable } }),
    ...(quotaLimitUnknown && { dailyQuota: { ...quotaFixture(16, 81), verified: false, available: null } }),
    resetCredits: expandedRound ? { count: usedCards ? 0 : 1, cards: usedCards ? [] : [{ id: 'fixture-card', title: '测试卡', expiresAt: 1797000000 }] } : undefined });
  if (chatRegression && url.pathname.endsWith('/messages') && request.method === 'POST') {
    const { text } = await read(), number = turns.length + 1;
    turns.push({ busy: true, revision: number * 2, turnId: 't' + number, userItemId: 'u' + number, userText: text, status: '正在处理',
      messages: [{ id: 'a' + number, text: '回覆 ' + number, done: false, order: 3 }], approvals: [],
      progress: [{ id: 'command-' + number, order: 1, label: '终端命令', text: 'printf fixture', output: 'fixture stdout' },
        ...(number === 1 ? [{ id: 'image-1', order: 2, label: '生成图片', imageState: 'running' }] : [])] });
    return json({ accepted: true });
  }
  if (chatRegression && url.pathname === '/api/fixture-finish-turn') {
    const turn = turns.at(-1);
    turn.busy = false; turn.revision++; turn.messages[0].done = true;
    for (const task of turn.progress) {
      task.done = true;
      if (task.imageState) Object.assign(task, { imageState: 'completed', imageSource: 'generated', image: 'thread/example.png' });
    }
    if (turn.turnId === 't1') {
      const same = uploadRoot + '/111/example.png';
      turn.messages[0].text += '\n\n![同一张图](' + same + ')\n\n[同一张图](' + same + ')\n\n![重复图](' + same + ')';
    }
    persist = turns.length === 2;
    return json({ ok: true });
  }
  if (chatRegression && url.pathname === '/api/sessions/demo-session/live' && turns.length) return json(turns.at(-1));
  if (chatRegression && url.pathname.endsWith('/log')) return json({ text: '回放 fixture log', truncated: false });
  if ((questionsReview || chatRegression || messageDebug) && url.pathname === '/api/files/preview') {
    response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
    return response.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kvygAAAAASUVORK5CYII=', 'base64'));
  }
  if (chatRegression && url.pathname.endsWith('/events')) {
    if (url.pathname !== '/api/sessions/demo-session/events') return json({ events: [], cursor: 0, generation: '1:2', more: false });
    const history = [
      { id: 'old-u', role: 'user', text: '历史问题' },
      { id: 'old-a', role: 'assistant', text: '历史答复 [生成图](sandbox:' + uploadRoot + '/111/example.png)' },
      ...(persist ? turns.flatMap(turn => [
        { id: turn.userItemId, itemId: turn.userItemId, turnId: turn.turnId, role: 'user', text: turn.userText },
        ...turn.messages.map(message => ({ id: message.id, itemId: message.id, turnId: turn.turnId, role: 'assistant', text: message.text })),
      ]) : []),
    ];
    const cursor = Number(url.searchParams.get('cursor') ?? 0);
    const pageSize = 2;
    const next = Math.min(history.length, cursor + pageSize);
    return json({ events: history.slice(cursor, next), cursor: next, more: next < history.length, generation: '1:1',
      ...(cursor === 0 ? { turns: turns.filter(turn => !turn.busy) } : {}) });
  }
  if (url.pathname.endsWith('/live')) return json(q2
    ? { busy: true, messages: [{ id: 'reply', text: '实时正文' }], userText: '', status: '正在回复', progress: [{ id: 'reasoning', label: '思考摘要', text: '公开进展' }], revision: 2 }
    : { ...idleTurn, approvals: [] });
  if (url.pathname === '/api/admin/workers') return json({ workers: [{ uid: 1000, username:"codex-user-alice", ready: true }, { uid: 1001, username:"codex-user-bob", ready: false }] });
  if (url.pathname === '/api/logout') { loggedIn = false; return json({ ok: true }); }
  if (expandedRound && url.pathname === '/api/files' && url.searchParams.get('path') === 'src') {
    delayed++; await new Promise(resolve => setTimeout(resolve, 1200)); return json({ uploadRoot, files: [] });
  }
  if (fileViewReview && clientWorkspace && url.pathname === '/api/files') return json({ uploadRoot,
    files: Array.from({ length: 35 }, (_, index) => {
      const name = `示例-${String(index).padStart(2, '0')}.md`;
      return { name, path: name, realPath: `${uploadRoot}/${name}`, uploadedAt: new Date(1796500000000 - index * 1000).toISOString(), size: 500 };
    }) });
  if (mercuryReview && url.pathname === '/api/files') return json({ uploadRoot,
    files: url.searchParams.get('path') ? [] : mercuryFolders.map(name => ({ name, path: name, realPath: uploadRoot + '/' + name, directory: true })) });
  if (mercuryReview && url.pathname === '/api/files/directory-sizes') {
    const { paths } = await read();
    return json({ results: paths.map(path => ({ path, bytes: (mercuryFolders.indexOf(path) + 1) * 196608 })) });
  }
  if (clientWorkspace && url.pathname === '/api/files') return json({ uploadRoot, files: alternate ? [{ name: '复核材料.md', path: 'review.md', realPath: '/home/fixture/review.md', size: 410 }] : [{ name: 'src', path: 'src', realPath: '/home/demo/project/src', directory: true }, { name: 'README.md', path: 'README.md', realPath: '/home/demo/project/README.md', size: 2840 }, { name: '需求说明.md', path: '需求说明.md', realPath: '/home/demo/project/需求说明.md', size: 8192 }] });
  if (q2 && url.pathname === '/api/sessions/demo-older' && request.method === 'DELETE') {
    response.writeHead(409, { 'content-type': 'application/json' });
    return response.end(JSON.stringify({ error: '旧会话缺少原生 ID。可以从 Web 列表移除，原始记录会保留。' }));
  }
  if (q2 && url.pathname === '/api/sessions/demo-older/hide' && request.method === 'POST') { hiddenOlder = true; return json({ ok: true }); }
  if (clientWorkspace && url.pathname === '/api/sessions') {
    if (mercuryReview && !alternate) return json({ sessions: [
      '检查归档规则与导出目录', '整理界面设计稿', '校对交付清单', '检查项目资料与目录',
      '桌面布局回归', '移动端样式验证', '校对权限设置', '记录项目工作流', '准备交付资料',
    ].map((title, index) => ({ id: index === 3 ? 'demo-session' : 'visual-' + index, title,
      modified: '2026-12-19T02:30:00Z', pinned: index < 3 })) });
    if (process.argv.includes('--session-timestamps')) return json({ sessions: [
      { id: 'demo-session', title: '这是用于核对会话列表和悬停提示的完整长标题', modified: '2026-12-14T23:21:30Z', pinned: true },
      { id: 'demo-older', title: '检查文件上传与目录权限', modified: '2026-12-14T09:37:24Z' }
    ] });
    return json({ sessions: alternate ? [{ id: 'alternate-thread', title: '复核环境专用会话', modified: '今天 11:00' }] : [...(newSessionFixture ? [newSessionFixture] : []), { id: 'demo-session', title: '完善项目登录与页面布局', modified: '今天 10:30', hasSubagents: q210Review }, ...(!hiddenOlder ? [{ id: 'demo-older', title: '检查文件上传与目录权限', modified: '昨天 18:20' }] : [])] });
  }
  if (q2 && url.pathname.endsWith('/events')) {
    response.writeHead(413, { 'content-type': 'application/json' });
    return response.end(JSON.stringify({ error: '测试历史读取错误' }));
  }
  if (expandedRound && url.pathname.endsWith('/events')) {
    const cursor = Number(url.searchParams.get('cursor')) || 0, before = Number(url.searchParams.get('before')) || 42, begin = Math.max(0, before - 25);
    return json({ events: cursor ? [] : Array.from({ length: before - begin }, (_, i) =>
      ({ id: 'history-' + (begin + i), role: i % 2 ? 'user' : 'assistant', text: '历史记录-' + (begin + i) })), cursor: 42, generation: '1:1', ...(cursor ? {} : { older: begin || null }) });
  }
  if (mercuryReview && url.pathname.endsWith('/events')) return json({
    events: Number(url.searchParams.get('cursor')) ? [] : mercuryHistory, cursor: mercuryHistory.length, generation: '1:1',
  });
  if (clientWorkspace && url.pathname.includes('/events')) return json({ events: Number(url.searchParams.get('cursor')) ? [] : [{ id: 'message-1', role: 'user', text: '请检查项目结构，并优化页面在手机上的使用体验。', time: '10:30' }, { id: 'message-2', role: 'assistant', text: '已检查项目结构。接下来会统一表单间距，保留清晰的操作入口。\n\n```ts\nconst ready = await initialize();\n```', time: '10:31' }], cursor: 2, generation: '1:1' });
  if (url.pathname.startsWith('/api/')) { response.writeHead(404); response.end(); return; }
  const file = path.resolve(web, '.' + (url.pathname === '/' || workflowReview && url.pathname === '/workflow' || q216Support && url.pathname === '/support/' || fileViewReview && url.pathname === '/desktop-download' ? '/index.html' : url.pathname));
  if (!file.startsWith(web + path.sep)) { response.writeHead(403); response.end(); return; }
  try {
    let body = await readFile(file); const ext = path.extname(file);
    if (ext === '.html') {
      const probe = `<script>document.documentElement.dataset.passwordFlash='false';let sessionChosen=false;new MutationObserver(()=>{if(${!adminView && !clientWorkspace}&&document.querySelector('input[type="password"],input[autocomplete="username"]'))document.documentElement.dataset.passwordFlash='true';if(${clientWorkspace}&&!sessionChosen){const candidate=document.querySelectorAll('.session')[${mercuryReview ? 3 : 0}];if(candidate){sessionChosen=true;candidate.click();}}if(${process.argv.includes('--files-tab')}&&document.querySelector('.mobile-tabs button[data-tab=files]'))document.querySelector('.mobile-tabs button[data-tab=files]').click();if(${process.argv.includes('--conversation-tab')}&&document.querySelector('.mobile-tabs button[data-tab=conversation]'))document.querySelector('.mobile-tabs button[data-tab=conversation]').click();}).observe(document.documentElement,{subtree:true,childList:true});setTimeout(()=>{const forms=[...document.querySelectorAll('.admin-form')].map(form=>{const controls=[...form.querySelectorAll('.el-input__wrapper,.el-select__wrapper')];const button=form.querySelector(':scope>button');const bottoms=controls.map(e=>e.getBoundingClientRect().bottom);if(button)bottoms.push(button.getBoundingClientRect().bottom);return{controls:controls.length,bottomSpread:bottoms.length?Math.max(...bottoms)-Math.min(...bottoms):0}});document.documentElement.dataset.uiMetrics=JSON.stringify({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,forms,visiblePanels:[...document.querySelectorAll('.workspace>.panel')].filter(e=>!e.inert&&getComputedStyle(e).display!=='none').map(e=>e.className),passwordInputs:document.querySelectorAll('input[type="password"]').length});},2000);</script>`;
      body = Buffer.from(body.toString().replace('<head>', '<head>' + probe));
    }
    response.writeHead(200, { 'content-type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : ext === '.png' ? 'image/png' : 'text/html; charset=utf-8', 'cache-control': 'no-store' }); response.end(body);
  } catch { response.writeHead(404); response.end(); }
});
const sockets = q216Review && clientWorkspace ? new SocketServer(app, { serveClient: false }) : undefined;
app.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ frontendFixture: true, url: 'http://127.0.0.1:' + app.address().port, pid: process.pid, sshTunnel: false })));
function close() { if (sockets) void sockets.close(); else app.close(); }
process.once('SIGINT', close);
process.once('SIGTERM', close);
