<script setup lang="ts">
import AdminMilkRefund from './AdminMilkRefund.vue';
import LoggedInDevices from './LoggedInDevices.vue';
import { computed, defineAsyncComponent, h, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { ElMessageBox, ElNotification } from 'element-plus';
import { displayTime } from './display-time';
import { cancelled } from './browser-state';
import AdminSystem from './AdminSystem.vue';
import CustomerTaskBoard from './CustomerTaskBoard.vue';
import { gibibyte, mebibyte } from '../../../packages/storage-units';
import TaskSlotSummary from './TaskSlotSummary.vue';
import { milkRecordLabel } from './milk-records';
import RuntimeSlotManagement from './RuntimeSlotManagement.vue';
import AdminRecharge from './AdminRecharge.vue';
import AdminGeneralTickets from './AdminGeneralTickets.vue';
import CodexUsagePanel from './CodexUsagePanel.vue';
import AdminBackups from './AdminBackups.vue';
import CodexPoolPanel from './CodexPoolPanel.vue';
import { taskRentalChanges } from '../../../packages/task-rental';
const CustomerFinance = defineAsyncComponent(() => import('./CustomerFinance.vue'));
const HomeStorage = defineAsyncComponent(() => import('./HomeStorage.vue'));
const homeAccount = ref<any>();
const deviceAccount = ref<{ id: number; username: string }>();
const props = defineProps<{
  request: (url: string, method?: string, body?: any, signal?: AbortSignal) => Promise<any>;
  workflowRequest: (url: string, method?: string, body?: unknown) => Promise<any>;
}>();
const AdminWorkflow = defineAsyncComponent(() => import('./workflow/AdminWorkflow.vue'));
const accounts = ref<any[]>([]), workers = ref<any[]>([]), users = ref<any[]>([]), audit = ref<any[]>([]), tab = ref('accounts');
const name = ref(''), password = ref(''), linuxName = ref(''), linuxPassword = ref(''), forAccount = ref<number>();
const pending = reactive<Record<string, boolean>>({}), notices = reactive<Record<string, { text: string; type: 'success' | 'error' }>>({});
const AdminTerminal = defineAsyncComponent({
  loader: () => import('./AdminTerminal.vue'),
  loadingComponent: () => h('p', { role: 'status' }, '正在加载 Linux 终端…'),
  errorComponent: () => h('p', { role: 'alert' }, '终端组件加载失败。请刷新后台页面后重试。'),
  timeout: 12_000,
});
const terminalUser = ref<{uid: number; username: string}>(), terminalOpen = ref(false);
const codexListUser = ref<{uid: number; username: string}>();
const terminalMinimized = ref(false), terminalFullscreen = ref(false);
const codexStates = reactive<Record<number, string>>({});
const usersLoaded = ref(false);
const inspectedAt = new Map<number, number>();
const clientAudit = reactive({ page: 1, size: 150, total: 0, records: [] as any[], loaded: false });
const reserveSlots = ref<{ override: number | null; automatic: number }>();
const manualSlots = ref(false), slotCap = ref(0);
async function reserveConfig(save = false) {
  await action('reserve-slots', async () => {
    const result = save
      ? await props.request('/admin/quota/reserve-slots', 'PUT', { override: manualSlots.value ? slotCap.value : null })
      : await tabRequest('/admin/quota/reserve-slots');
    reserveSlots.value = result; manualSlots.value = result.override !== null; slotCap.value = result.override ?? result.automatic;
  });
}
const milkRecords = reactive({ page: 1, size: 150, total: 0, records: [] as any[], loaded: false });
const activityKinds: Record<string, string> = { question: '提问', upload: '上传文件', download: '下载文件', codex_login: '登录 OpenAI 账号', web_login: '登录 Web 账号', desktop_login: '登录桌面客户端', support_login: '管理员支持登录', restricted_login: '受限账号登录', create_session: '创建会话', create_folder: '新建目录', rename_file: '移动或重命名', trash_file: '移入回收站', restore_file: '从回收站恢复', rename_session: '修改会话标题', delete_session: '删除会话', change_password: '修改 Web 密码', consume_reset_card: '使用额度重置卡' };
const formatTime = (value: number | null) => value ? displayTime(value) : '暂无记录';
const editingAccount = ref<any>(), accountOpen = ref(false);
const supportPath = ref('');
const modelPolicy = reactive({ pairs: [] as { model: string; effort: string }[], fastDisabled: false });
const modelCatalog = ref<{ model: string; label: string; efforts: string[] }[]>([]);
const accountForm = reactive({ enabled: true, reason: '', expires: '', note: '', storageMb: gibibyte / mebibyte });
const taskSlots = ref(), baseSlots = ref(2), rentalExpiries = ref<string[]>([]);
const adjustingAccount = ref<any>(), milkOpen = ref(false);
const milkForm = reactive({ direction: 1, amount: 1, note: '' });
const paymentOpen = ref(false), paymentTarget = ref<any>(), paymentOptions = ref<any>();
const paymentForm = reactive({ kind: 'recharge', yuan: 10, reference: '', end: '' });
const paymentPrice = computed(() => paymentOptions.value?.[paymentForm.kind]?.find(([yuan]: number[]) => yuan === paymentForm.yuan)?.[1] ?? 0);
async function showPayment(account: any) {
  paymentTarget.value = account;
  paymentForm.kind = 'recharge'; paymentForm.yuan = 10; paymentForm.reference = ''; paymentForm.end = '';
  await action('payment', async () => {
    paymentOptions.value = await props.request('/admin/accounts/' + account.id + '/payment');
    paymentOpen.value = true;
  });
}
async function recordPayment() {
  const endAt = paymentForm.end ? new Date(paymentForm.end).getTime() : undefined;
  await action('payment', async () => {
    await props.request('/admin/accounts/' + paymentTarget.value.id + '/payment', 'POST',
      { kind: paymentForm.kind, yuan: paymentForm.yuan, reference: paymentForm.reference.trim(), endAt, expectedMilk: paymentPrice.value });
    paymentOpen.value = false;
    await refresh();
  });
}
const accountSelections = reactive<Record<number, number | undefined>>({});
const auditPage = ref(1), auditTotal = ref(0);
let auditRequest = 0;
const outcomes: Record<string, { label: string; type: 'success' | 'danger' | 'warning' | 'info' }> = {
  succeeded: { label: '成功', type: 'success' },
  failed: { label: '失败', type: 'danger' },
  running: { label: '处理中', type: 'info' },
  skipped: { label: '未执行', type: 'info' },
  unconfirmed: { label: '结果待核对', type: 'warning' },
};
const hasBinding = (a: any) => a.environments?.length > 0 || a.worker_uid !== null || a.legacyBinding === true;
function auditTarget(target: { username?: string; accountId?: number; linuxUser?: string; uid?: number }) {
  const web = target.username || (target.accountId ? 'Web 账号 #' + target.accountId : '');
  const linux = [target.linuxUser, Number.isInteger(target.uid) ? 'UID ' + target.uid : ''].filter(Boolean).join(' · ');
  return [web, linux].filter(Boolean).join(' → ') || '—';
}
const fieldErrors = reactive({ name: '', password: '', linuxName: '', linuxPassword: '', forAccount: '' });
const scan = ref<any>(), scanOpen = ref(false), confirmation = ref('');
const customerTotp = ref<{ id: number; username: string; info?: { enabled: boolean; boundAt: number | null; keys?: { id: string; boundAt: number | null }[] }; error?: string }>();
async function openCustomerTotp(account: { id: number; username: string }) {
  customerTotp.value = { id: account.id, username: account.username };
  const view = customerTotp.value;
  try { const info = await props.request(`/admin/accounts/${account.id}/totp`); if (customerTotp.value === view) view.info = info; }
  catch (error: any) { if (customerTotp.value === view) view.error = error.message; }
}
async function removeCustomerTotp(key?: { id: string; boundAt: number | null }, index = 0) {
  const view = customerTotp.value;
  if (!view?.info?.enabled) return;
  const label = key ? `密钥 ${index + 1}${key.boundAt ? '（' + formatTime(key.boundAt) + '）' : ''}` : '全部 TOTP 密钥';
  try { await ElMessageBox.confirm(`解绑 ${view.username} 的${label}？此客户已记住设备的免验凭据会失效。`, '解绑客户 TOTP', { type: 'warning' }); }
  catch { return; }
  await action('customer-totp', async () => {
    const target = key ? '/keys/' + key.id : '';
    const info = await props.request(`/admin/accounts/${view.id}/totp${target}/unbind`, 'POST', {});
    if (customerTotp.value === view) { view.info = info; view.error = undefined; }
  });
}
const scanStages = ref<string[]>([]), scanRunning = ref(false), scanProblem = ref('');
const scanLabels: Record<string, string> = {
  started: '管理进程已接收请求', mounts: '检查挂载和账号归属', home: '核对 HOME 文件',
  processes: '核对客户进程', worker: '核对 Worker 配置和账号残留', 'stop-worker': '停止 Worker 和监听 Socket',
  rescan: '停止后重新核对残留', 'remove-worker': '清理 Worker 配置', 'remove-account': '删除 Linux 账号',
  'remove-home': '清理 HOME', reload: '重新加载 systemd 配置',
};
function scanStageLabel(stage: string) {
  return stage.startsWith('owned ') ? '扫描文件系统 ' + stage.slice(6) : scanLabels[stage] || stage;
}
function notice(key: string, text: string, type: 'success' | 'error') {
  notices[key] = { text, type };
  ElNotification({ title: type === 'success' ? '操作成功' : '操作未完成', message: text, type, position: 'bottom-right', duration: type === 'success' ? 7000 : 10000 });
}
async function action(key: string, work: () => Promise<void>) {
  if (pending[key]) return; pending[key] = true; delete notices[key];
  try { await work(); } catch (e: any) { if (!cancelled(e)) notice(key, e.message || '请求未完成，请重试', 'error'); } finally { pending[key] = false; }
}
async function refresh() {
  if (tab.value === 'users') void refreshUsers(true);
  const a = await props.request('/admin/accounts');
  accounts.value = a.accounts;
}
let loadingWorkers: Promise<void> | undefined;
let loadingUsers: { signal: AbortSignal; request: Promise<boolean> } | undefined;
function refreshWorkers() {
  return loadingWorkers ??= props.request('/admin/workers').then(w => { workers.value = w.workers; })
    .catch(error => { if (!cancelled(error)) notice('workers', error.message, 'error'); }).finally(() => { loadingWorkers = undefined; });
}
async function refreshUsers(inspect = false, force = false) {
  const signal = tabReads.signal;
  if (loadingUsers?.signal !== signal) {
    pending.users = true;
    const request = props.request('/admin/linux-users', 'GET', undefined, signal).then(result => {
      if (signal.aborted) return false;
      users.value = result.users;
      usersLoaded.value = true;
      delete notices.users;
      return true;
    }).catch(error => {
      if (!signal.aborted && !cancelled(error)) notices.users = { type: 'error', text: usersLoaded.value
        ? '刷新失败，当前显示上次加载的 Linux 客户。' : '无法加载 Linux 客户，请点击刷新重试。' };
      return false;
    }).finally(() => {
      if (loadingUsers?.signal === signal) { loadingUsers = undefined; pending.users = false; }
    });
    loadingUsers = { signal, request };
  }
  if (await loadingUsers.request && inspect && !signal.aborted) void refreshCodexStates(signal, force);
}
let inspectingUsers: AbortSignal | undefined;
async function refreshCodexStates(signal: AbortSignal, force: boolean) {
  if (inspectingUsers === signal) return;
  inspectingUsers = signal;
  try {
    const targets = users.value.filter(({ uid }) => force || Date.now() - (inspectedAt.get(uid) ?? 0) >= 30_000);
    for (let offset = 0; offset < targets.length && !signal.aborted; offset += 2) {
      await Promise.all(targets.slice(offset, offset + 2).map(async ({ uid }) => {
        try {
          const result = await props.request('/admin/linux-users/' + uid + '/codex-status', 'GET', undefined, signal);
          if (signal.aborted) return;
          codexStates[uid] = ({ stopped: '未运行', signed_in: '运行中，已登录', signed_out: '运行中，未登录' } as Record<string, string>)[result.status] || '查询失败';
          inspectedAt.set(uid, Date.now());
        } catch { if (!signal.aborted) codexStates[uid] = '查询失败'; }
      }));
    }
  } finally { if (inspectingUsers === signal) inspectingUsers = undefined; }
}
const pageVersions = { activity: 0, milk: 0 };
const pagesInFlight: Partial<Record<keyof typeof pageVersions, { query: string; signal: AbortSignal }>> = {};
async function readPage(kind: keyof typeof pageVersions, reset = false) {
  const table = kind === 'activity' ? clientAudit : milkRecords;
  if (reset) table.page = 1;
  const query = new URLSearchParams({ page: String(table.page), size: String(table.size) }).toString();
  const signal = tabReads.signal;
  if (pagesInFlight[kind]?.query === query && pagesInFlight[kind]?.signal === signal) return;
  const version = ++pageVersions[kind];
  pagesInFlight[kind] = { query, signal };
  pending[kind] = true; delete notices[kind];
  try {
    const result = await props.request((kind === 'activity' ? '/admin/client-activity' : '/admin/milk') + '?' + query, 'GET', undefined, signal);
    if (!signal.aborted && version === pageVersions[kind]) { table.total = result.total; table.records = result.records; table.loaded = true; }
  } catch (error: any) {
    if (!signal.aborted && !cancelled(error) && version === pageVersions[kind]) {
      const reason = error?.status ? `HTTP ${error.status}` : error?.name === 'TimeoutError' ? '请求超时' : '请求未完成';
      const message = table.loaded ? '刷新失败，当前显示上次加载的记录' : '无法加载记录';
      notice(kind, `${message}（${reason}）。`, 'error');
    }
  }
  finally {
    if (version === pageVersions[kind]) { pending[kind] = false; delete pagesInFlight[kind]; }
  }
}
function editAccount(account: any) {
  delete notices['account-edit'];
  editingAccount.value = account;
  modelPolicy.pairs = (account.modelPolicy?.disabled ?? []).map((pair: { model: string; effort: string }) => ({ ...pair }));
  modelCatalog.value = [];
  void props.request('/admin/accounts/' + account.id + '/model-catalog').then(result => {
    if (editingAccount.value?.id === account.id) modelCatalog.value = result.models;
  }).catch((error: any) => {
    if (editingAccount.value?.id === account.id) notice('model-policy', error.message, 'error');
  });
  modelPolicy.fastDisabled = account.modelPolicy?.fastDisabled ?? false;
  const expires = account.expires_at ? new Date(account.expires_at) : null;
  Object.assign(accountForm, { enabled: !!account.enabled, reason: account.disabled_reason || '', note: account.note || '',
    storageMb: Math.round((account.storage_quota ?? gibibyte) / mebibyte),
    expires: expires ? new Date(expires.getTime() - expires.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : '' });
  taskSlots.value = undefined;
  void loadTaskSlots(account.id).catch(() => notice('task-slots', '暂时无法读取并行任务槽位。', 'error'));
  accountOpen.value = true;
}
async function refreshAccountDetails() {
  const id = editingAccount.value?.id;
  await action('account-details', async () => {
    await refresh();
    if (!accountOpen.value || editingAccount.value?.id !== id) return;
    const fresh = accounts.value.find(account => account.id === id);
    if (fresh) editAccount(fresh);
    else { accountOpen.value = false; editingAccount.value = undefined; }
  });
}
const financeAccount = ref<number>();
const refundAccount = ref<number>();
function openFinancialSummary(account = editingAccount.value) { financeAccount.value = account?.id; }
async function createSupportLink(account = editingAccount.value) {
  const id = account.id;
  await action('support-link', async () => {
    const result = await props.request('/admin/accounts/' + id + '/support-link', 'POST');
    supportPath.value = result.path;
  });
}
const customerMenu = ref<{ account: any; left: number; top: number }>();
const customerMenuElement = ref<HTMLElement>();
const customerActions = [
  { name: '调整奶粉', run: editMilk },
  { name: '登记收款', run: showPayment },
  { name: '财务汇总', run: openFinancialSummary },
  { name: '修改 Web 密码', run: reset },
  { name: '管理 TOTP 密钥', run: openCustomerTotp },
  { name: 'HOME 存储维护', run: (account: any) => { homeAccount.value = account; }, disabled: (account: any) => !account.environments?.length },
  { name: '一次性支持链接', run: createSupportLink },
  { name: '套餐取消与退款', run: (account: any) => { refundAccount.value = account.id; } },
];
function openCustomerMenu(event: MouseEvent, account: any) {
  event.preventDefault();
  customerMenu.value = { account, left: Math.max(4, Math.min(event.clientX, innerWidth - 204)),
    top: Math.max(4, Math.min(event.clientY, innerHeight - 304)) };
  void nextTick(() => customerMenuElement.value?.querySelector('button')?.focus());
}
function customerContext(row: any, column: { property?: string }, _cell: HTMLElement, event: MouseEvent) {
  if (column.property === 'username') openCustomerMenu(event, row);
}
function customerCellClick(row: any, column: { property?: string }) {
  if (column.property === 'username') editAccount(row);
}
function customerKeyboardMenu(event: KeyboardEvent, account: any) {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  openCustomerMenu(new MouseEvent('contextmenu', { clientX: rect.left, clientY: rect.bottom }), account);
}
function runCustomerAction(action: typeof customerActions[number]) {
  const menu = customerMenu.value;
  customerMenu.value = undefined;
  if (menu && !action.disabled?.(menu.account)) void action.run(menu.account);
}
const closeCustomerMenu = () => { customerMenu.value = undefined; };
function copySupportLink() { return action('support-link', async () => navigator.clipboard.writeText(supportPath.value)); }
async function saveModelPolicy() {
  const target = editingAccount.value;
  await action('model-policy', async () => {
    if (modelPolicy.pairs.some(pair => !pair.model || !pair.effort)) throw new Error('请为每组限制选择模型和推理强度。');
    const disabled = modelPolicy.pairs;
    const saved = await props.request('/admin/accounts/' + target.id + '/model-policy', 'PUT', { disabled, fastDisabled: modelPolicy.fastDisabled });
    target.modelPolicy = saved;
    notice('model-policy', '模型限制已保存。', 'success');
  });
}
async function loadTaskSlots(id: number) {
  const result = await props.request('/admin/accounts/' + id + '/task-slots');
  if (editingAccount.value?.id !== id) return;
  taskSlots.value = result;
  rentalPreviewAt.value = result.now ?? Date.now();
  rentalAvailable.value = undefined;
  baseSlots.value = result.base;
  const values: string[] = [];
  for (const slot of result.rentals) {
    const expiry = new Date(slot.expires);
    values[slot.slot - 1] = slot.expires > Date.now() ? new Date(expiry.getTime() - expiry.getTimezoneOffset() * 60_000).toISOString().slice(0, 19) : '';
  }
  rentalExpiries.value = Array.from(values, value => value ?? '');
}
const rentalPreviewAt = ref(Date.now());
const rentalAvailable = ref<number>();
const rentalOriginal = computed(() => {
  const rows: { slot: number; expires: number }[] = taskSlots.value?.rentals ?? [];
  return Array.from({ length: rows.at(-1)?.slot ?? 0 }, (_, index) => rows.find(row => row.slot === index + 1)?.expires ?? null);
});
const rentalDates = computed(() => rentalExpiries.value.map(expiry => expiry ? new Date(expiry).getTime() : null));
const rentalAdjustments = computed(() => taskRentalChanges(rentalOriginal.value, rentalDates.value, rentalPreviewAt.value, taskSlots.value?.price));
const rentalTotal = computed(() => rentalAdjustments.value.reduce((sum, value) => sum + value, 0));
const rentalLowBalance = computed(() => rentalTotal.value > 0 && (rentalAvailable.value ?? Number(editingAccount.value?.milk ?? 0)) - rentalTotal.value < 20);
const rentalAmount = (value: number) => value > 0 ? '应扣 ' + value + 'g' : value < 0 ? '应退 ' + (-value) + 'g' : '差额 0g';
async function saveSlots() {
  const target = editingAccount.value;
  if (!target) return;
  await action('task-slots', async () => {
    const input = { base: baseSlots.value, expiries: rentalDates.value };
    const endpoint = '/admin/accounts/' + target.id + '/task-slots';
    const displayed = rentalAdjustments.value;
    const settlement = await props.request(endpoint + '/quote', 'POST', input);
    if (editingAccount.value?.id !== target.id) return;
    rentalPreviewAt.value = settlement.pricedAt;
    if (taskSlots.value) taskSlots.value.price = settlement.price;
    rentalAvailable.value = settlement.available;
    target.milk = settlement.balance;
    if (settlement.total > 0 && settlement.available - settlement.total < 20) return;
    if (settlement.changes.some((value: number, index: number) => value !== (displayed[index] ?? 0)) ||
      displayed.slice(settlement.changes.length).some(value => value !== 0)) {
      try {
        await ElMessageBox.confirm('最新报价已更新。' + rentalAmount(settlement.total), '核对槽位结算', {
          type: 'warning', confirmButtonText: '确认结算', cancelButtonText: '取消',
        });
      } catch { return; }
    }
    await props.request(endpoint, 'PUT', { ...input, settlement });
    target.milk = settlement.balance - settlement.total;
    const row = accounts.value.find(account => account.id === target.id);
    if (row) row.milk = target.milk;
    await loadTaskSlots(target.id);
    notice('task-slots', '并行任务槽位已结算。' + rentalAmount(settlement.total), 'success');
  });
}
async function saveAccount() {
  const target = editingAccount.value;
  if (!target) return;
  await action('account-edit', async () => {
    const expiresAt = accountForm.expires ? new Date(accountForm.expires).getTime() : null;
    const changedQuota = accountForm.storageMb !== Math.round((target.storage_quota ?? gibibyte) / mebibyte);
    await props.request('/admin/accounts/' + target.id, 'PATCH', { enabled: accountForm.enabled, reason: accountForm.reason, expiresAt, note: accountForm.note,
      ...(changedQuota ? { storageQuota: accountForm.storageMb * mebibyte } : {}) });
    await refresh(); notice('account-edit', '账号设置已保存。', 'success');
  });
}
function editMilk(account: any) {
  delete notices['milk-adjust'];
  adjustingAccount.value = account;
  Object.assign(milkForm, { direction: 1, amount: 1, note: '' });
  milkOpen.value = true;
}
async function saveMilk() {
  const target = adjustingAccount.value;
  if (!target) return;
  await action('milk-adjust', async () => {
    const result = await props.request('/admin/accounts/' + target.id + '/milk', 'POST', { delta: milkForm.direction * milkForm.amount, note: milkForm.note });
    milkOpen.value = false; await refresh(); notice('row-' + target.id, '奶粉余额已更新为 ' + result.milk + 'g。', 'success');
  });
}
async function create() {
  fieldErrors.name = /^[a-zA-Z0-9_.-]{3,48}$/.test(name.value) ? '' : '账号名须为3～48个字母、数字或 _.−';
  fieldErrors.password = password.value.length >= 12 && password.value.length <= 256 ? '' : '密码须为12～256个字符';
  if (fieldErrors.name || fieldErrors.password) { notice('create', '请修正表单中标红的项目，尚未创建账号。', 'error'); return; }
  await action('create', async () => { await props.request('/admin/accounts', 'POST', { username: name.value, password: password.value }); const created = name.value; name.value = ''; password.value = ''; await refresh(); notice('create', 'Web 账号“' + created + '”已创建。下一步可绑定或创建 Linux 环境。', 'success'); });
}
function linuxLabel(uid: number | null, username?: string) { return uid === null ? '未绑定' : (username || workers.value.find(w => w.uid === uid)?.username || '用户名不可用') + ' · UID ' + uid; }

async function bind(a: any) {
  const uid = accountSelections[a.id];
  if (!uid) return;
  try {
    await ElMessageBox.confirm('为“' + a.username + '”新增运行环境 ' + linuxLabel(uid) + '？', '确认绑定运行环境', { confirmButtonText: '绑定', cancelButtonText: '取消', type: 'warning' });
  } catch { return; }
  await action('row-' + a.id, async () => {
    await props.request('/admin/accounts/' + a.id + '/environments', 'POST', { uid });
    delete accountSelections[a.id]; await refresh();
    notice('row-' + a.id, '已绑定 ' + linuxLabel(uid) + '。', 'success');
  });
}
async function unbind(a: any, environment: any) {
  const label = environment.uid === null ? '历史绑定' : linuxLabel(environment.uid, environment.username);
  try {
    await ElMessageBox.confirm('解除“' + a.username + '”的 ' + label + '？', '确认解绑', { confirmButtonText: '解除绑定', cancelButtonText: '取消', type: 'warning' });
  } catch { return; }
  await action('row-' + a.id, async () => {
    await props.request('/admin/accounts/' + a.id + '/environments/' + environment.id, 'DELETE');
    await refresh(); notice('row-' + a.id, '已解除 ' + label + '。', 'success');
  });
}
async function renameEnvironment(user: any) {
  let label: string;
  try {
    const result = await ElMessageBox.prompt('备注名会显示在客户前台的运行环境切换中。', '运行环境备注名', {
      inputValue: user.label || '', inputValidator: text => text.trim().length <= 64 || '最多64个字符',
      confirmButtonText: '保存', cancelButtonText: '取消',
    });
    label = result.value;
  } catch { return; }
  await action('user-' + user.uid, async () => {
    await props.request('/admin/linux-users/' + user.uid + '/label', 'PATCH', { label });
    await refresh(); notice('user-' + user.uid, '备注名已更新。', 'success');
  });
}
function openTerminal(user: {uid: number; username: string}) {
  if (terminalUser.value?.uid !== user.uid) terminalFullscreen.value = false;
  terminalMinimized.value = false;
  terminalUser.value = user; terminalOpen.value = true;
}
async function update(a: any, body: any, message: string) { await action('row-' + a.id, async () => { await props.request('/admin/accounts/' + a.id, 'PATCH', body); await refresh(); notice('row-' + a.id, message, 'success'); }); }
async function reset(a: any) {
  try { const p = await ElMessageBox.prompt('Web 密码须为12～256个字符，与 Linux 密码独立。', '重置“' + a.username + '”的密码', { inputType: 'password', inputValidator: value => !!value && value.length >= 12 && value.length <= 256 || '请输入12～256个字符', confirmButtonText: '设置密码', cancelButtonText: '取消' }); await update(a, { password: p.value }, '“' + a.username + '”的 Web 密码已更新。'); } catch { /* 用户取消 */ }
}
async function remove(a: any) {
  try { await ElMessageBox.confirm('删除 Web 账号“' + a.username + '”？不会删除 Linux 用户或其文件。', '确认删除 Web 账号', { type: 'warning', confirmButtonText: '删除账号', cancelButtonText: '取消' }); } catch { return; }
  await action('accounts', async () => { await props.request('/admin/accounts/' + a.id, 'DELETE'); await refresh(); notice('accounts', 'Web 账号“' + a.username + '”已删除。', 'success'); });
}
async function provision() {
  fieldErrors.forAccount = forAccount.value ? '' : '请选择 Web 客户账号';
  fieldErrors.linuxName = /^codex-user-[a-z][a-z0-9-]{0,20}$/.test(linuxName.value) ? '' : '使用 codex-user- 前缀，后接1～21个小写字母、数字或连字符';
  const length = new TextEncoder().encode(linuxPassword.value).length;
  fieldErrors.linuxPassword = length >= 12 && length <= 256 && !/[\x00-\x1f\x7f]/.test(linuxPassword.value) ? '' : 'Linux 密码须为12～256字节，无控制字符';
  if (fieldErrors.forAccount || fieldErrors.linuxName || fieldErrors.linuxPassword) { notice('provision', '请修正标红的项目，尚未创建 Linux 用户。', 'error'); return; }
  try { await ElMessageBox.confirm('创建“' + linuxName.value + '”并绑定选定客户？若返回部分完成，请先核对，避免重复创建。', '创建客户 Linux 环境', { type: 'warning', confirmButtonText: '创建并绑定', cancelButtonText: '取消' }); } catch { return; }
  await action('provision', async () => {
    try {
      const r = await props.request('/admin/provision', 'POST', { accountId: forAccount.value, linuxUser: linuxName.value, password: linuxPassword.value });
      await refresh();
      if (!r.bound) { notice('provision', r.error + '；已创建 ' + r.linuxUser + ' · UID ' + r.uid + '。不要重复创建。', 'error'); return; }
      notice('provision', r.linuxUser + ' · UID ' + r.uid + ' 已创建，Worker 已就绪，Web 账号绑定成功。', 'success'); linuxName.value = ''; forAccount.value = undefined;
    } finally { linuxPassword.value = ''; }
  });
}
async function readAudit(page = auditPage.value) {
  const operation = ++auditRequest;
  pending.audit = true; delete notices.audit;
  try {
    const result = await tabRequest('/admin/audit?page=' + page);
    if (operation !== auditRequest) return;
    audit.value = result.records; auditTotal.value = result.total; auditPage.value = result.page;
  } catch (error: any) {
    if (operation === auditRequest && !cancelled(error)) notice('audit', error.message, 'error');
  } finally { if (operation === auditRequest) pending.audit = false; }
}
async function trackLinuxOperation(url: string, settings: Record<string, unknown> = {}) {
  const progressId = crypto.randomUUID();
  const progressUrl = '/admin/linux-users/operations/' + progressId;
  scanStages.value = []; scanProblem.value = ''; scanRunning.value = true;
  let polling = true;
  let timer: ReturnType<typeof setTimeout>;
  async function update() {
    try {
      const { stages } = await props.request(progressUrl);
      if (polling && stages?.length) scanStages.value = stages;
    } catch { /* 主请求仍负责报告操作结果。 */ }
    if (polling) timer = setTimeout(update, 600);
  }
  timer = setTimeout(update, 350);
  try {
    const result = await props.request(url, 'POST', { ...settings, progressId });
    polling = false;
    try {
      const { stages } = await props.request(progressUrl);
      if (stages?.length) scanStages.value = stages;
    } catch { /* 已确认主操作结果。 */ }
    return result;
  } catch (e: any) {
    scanProblem.value = e.message || '操作未能完成';
    throw e;
  } finally { polling = false; clearTimeout(timer); scanRunning.value = false; }
}
async function inspect(u: any) {
  if (scanRunning.value) return;
  await action('user-' + u.uid, async () => {
    scan.value = undefined; confirmation.value = ''; scanOpen.value = true;
    scan.value = await trackLinuxOperation('/admin/linux-users/' + u.uid + '/scan');
  });
}
async function stopProcess(process: { pid: number; name: string; started: string; canStop: boolean; description: string }) {
  const target = scan.value;
  if (!target || !process.canStop || !process.started) return;
  try { await ElMessageBox.confirm(process.name + '（PID ' + process.pid + '）\n' + process.description, '确认停止进程', { type: 'warning', confirmButtonText: '停止进程', cancelButtonText: '取消' }); } catch { return; }
  await action('stop-process', async () => {
    const base = '/admin/linux-users/' + target.uid;
    const result = await props.request(base + '/stop-process', 'POST', { process: process.pid + ':' + process.started });
    scan.value = await trackLinuxOperation(base + '/scan');
    confirmation.value = '';
    notice('stop-process', result.stopped ? '进程已退出。' : '已发送停止信号，进程仍在退出中。', 'success');
  });
}
async function deleteLinux() {
  if (!scan.value || scanRunning.value || confirmation.value !== scan.value.username) return;
  await action('delete-linux', async () => { await trackLinuxOperation('/admin/linux-users/' + scan.value.uid + '/delete', { confirmation: scan.value.confirmation }); scanOpen.value = false; await refresh(); notice('users', '受管 Linux 用户及扫描确认的残留已删除。', 'success'); });
}
let webStatesTimer: ReturnType<typeof setInterval>;
let tabReads = new AbortController();
watch(tab, value => {
  tabReads.abort(); tabReads = new AbortController();
  changeTab(value);
}, { flush: 'sync' });
function tabRequest(url: string, method = 'GET', body?: unknown) {
  return props.request(url, method, body, method === 'GET' ? tabReads.signal : undefined);
}
function changeTab(value: string | number) {
  if (value === 'audit') void readAudit();
  else if (value === 'users') void refreshUsers(true);
  else if (value === 'activity' || value === 'milk') void readPage(value);
  else if (value === 'reserve') void reserveConfig();
}
onMounted(() => {
  void action('accounts', refresh);
  window.addEventListener('click', closeCustomerMenu);
  window.addEventListener('resize', closeCustomerMenu);
  webStatesTimer = setInterval(() => {
    if (tab.value === 'users' && !document.hidden && !pending.users)
      void refreshUsers(!usersLoaded.value);
  }, 5000);
});
let menuFrame = 0;
function stopMenuScroll() {
  cancelAnimationFrame(menuFrame);
  menuFrame = 0;
}
function scrollMenu(event: PointerEvent) {
  if (event.pointerType !== 'mouse') return;
  const arrow = (event.target as Element).closest('.el-tabs__nav-prev, .el-tabs__nav-next');
  if (!arrow || arrow.contains(event.relatedTarget as Node | null)) return;
  const track = arrow.parentElement?.querySelector('.el-tabs__nav');
  if (!track) return;
  const direction = arrow.classList.contains('el-tabs__nav-prev') ? -1 : 1;
  stopMenuScroll();
  let last = performance.now();
  function tick(now: number) {
    if (!arrow?.isConnected || arrow.classList.contains('is-disabled')) return;
    // Use the tabs' own wheel handler so clicks, keyboard navigation and the active tab share one offset.
    track?.dispatchEvent(new WheelEvent('wheel', { deltaX: direction * Math.min(32, now - last) * 0.18, cancelable: true }));
    last = now;
    menuFrame = requestAnimationFrame(tick);
  }
  menuFrame = requestAnimationFrame(tick);
}
function leaveMenu(event: PointerEvent) {
  const arrow = (event.target as Element).closest('.el-tabs__nav-prev, .el-tabs__nav-next');
  if (arrow && !arrow.contains(event.relatedTarget as Node | null)) stopMenuScroll();
}
onUnmounted(() => {
  stopMenuScroll();
  tabReads.abort();
  clearInterval(webStatesTimer);
  window.removeEventListener('click', closeCustomerMenu);
  window.removeEventListener('resize', closeCustomerMenu);
});
</script>

<template>
  <main class="admin">
    <div v-show="!accountOpen" class="page-heading"><div><span class="eyebrow">管理控制台</span><h1>账号与环境<span class="heading-dot">.</span></h1><p>客户、独立环境与操作轨迹。</p></div><div class="page-meta"><span><b>{{ accounts.length }}</b> 客户账号</span><span><b>{{ accounts.filter(hasBinding).length }}</b> 已绑定</span></div></div>
    <el-tabs v-show="!accountOpen" v-model="tab" class="admin-main-tabs" @pointerover="scrollMenu" @pointerout="leaveMenu" @pointercancel="stopMenuScroll">
      <el-tab-pane label="客户账号" name="accounts">
        <section class="admin-panel">
          <div class="section-heading"><span class="section-index">01</span><div><h2>Web 账号</h2><p>创建客户的前台登录账号。</p></div></div>
          <el-form label-position="top" class="admin-form account-form" @submit.prevent="create">
            <el-form-item label="Web 账号" :error="fieldErrors.name"><el-input v-model="name" placeholder="3～48个字母、数字或 _.−" autocomplete="off" /></el-form-item>
            <el-form-item label="初始 Web 密码" :error="fieldErrors.password"><el-input v-model="password" type="password" placeholder="12～256个字符" autocomplete="new-password" show-password /></el-form-item>
            <el-button native-type="submit" type="primary" :loading="pending.create">创建 Web 账号</el-button>
          </el-form>
          <el-alert v-if="notices.create" :type="notices.create.type" :title="notices.create.text" show-icon :closable="false" class="operation-result" />
          <div class="table-heading"><span>客户列表 <span class="count-badge">{{ accounts.length }}</span></span><el-button text :loading="pending.accounts" @click="action('accounts', refresh)">刷新列表</el-button></div>
          <el-alert v-if="notices.accounts" :type="notices.accounts.type" :title="notices.accounts.text" show-icon :closable="false" />
          <el-table :data="accounts" class="accounts-table" empty-text="暂无客户账号，请先创建一个 Web 账号。"
            @cell-contextmenu="customerContext" @cell-click="customerCellClick">
            <el-table-column prop="username" label="Web 账号" min-width="150" class-name="customer-name-cell">
              <template #default="{ row }"><button type="button" class="customer-name-link" @click.stop="editAccount(row)"
                @keydown.shift.f10.prevent="customerKeyboardMenu($event, row)">{{ row.username }}</button></template>
            </el-table-column>
            <el-table-column label="最后访问" min-width="160"><template #default="s">{{ formatTime(s.row.lastAccess) }}</template></el-table-column>
            <el-table-column label="有效状态" min-width="150"><template #default="s"><el-tag size="small" :type="s.row.unavailableReason ? 'info' : 'success'" effect="plain">{{ s.row.unavailableReason ? '无效' : '有效' }}</el-tag><small class="account-expiration">{{ s.row.unavailableReason || (s.row.expires_at ? formatTime(s.row.expires_at) + ' 到期' : '长期有效') }}</small></template></el-table-column>
            <el-table-column label="奶粉" width="105"><template #default="s">{{ s.row.milk ?? 0 }}g</template></el-table-column>
            <el-table-column label="Linux 环境" min-width="300">
              <template #default="s">
                <div v-for="env in s.row.environments || []" :key="env.id" class="binding-row">
                  <span>{{ env.uid === null ? '历史绑定' : [env.label, linuxLabel(env.uid, env.username)].filter(Boolean).join(' · ') }}</span>
                  <el-button text :disabled="pending['row-' + s.row.id]" @click="unbind(s.row, env)">解绑</el-button>
                </div>
                <div class="binding-row">
                  <el-select v-model="accountSelections[s.row.id]" clearable placeholder="选择待绑定环境" aria-label="选择待绑定环境"
                    :loading="pending['workers-pick']" @visible-change="(open: boolean) => { if (open) void action('workers-pick', refreshWorkers); }">
                    <el-option v-for="w in workers.filter(w => !w.bound && w.uid !== s.row.worker_uid)" :key="w.uid" :value="w.uid"
                      :label="w.label ? w.label + ' · ' + linuxLabel(w.uid, w.username) : linuxLabel(w.uid, w.username)" :disabled="!w.ready" />
                  </el-select>
                  <el-button text type="primary" :disabled="!accountSelections[s.row.id] || pending['row-' + s.row.id]" @click="bind(s.row)">绑定</el-button>
                </div>
                <p v-if="notices['row-' + s.row.id]" class="row-result" :class="notices['row-' + s.row.id].type" role="status">{{ notices['row-' + s.row.id].text }}</p>
              </template>
            </el-table-column>
            <el-table-column label="操作" min-width="190"><template #default="s"><el-button text @click="editAccount(s.row)">客户详情</el-button><el-tooltip :content="hasBinding(s.row) ? '先在 Linux 环境中清除绑定，再删除' : '删除 Web 账号'"><span><el-button text type="danger" :disabled="hasBinding(s.row) || pending.accounts" @click="remove(s.row)">删除</el-button></span></el-tooltip></template></el-table-column>
          </el-table>
        </section>
        <section class="admin-panel">
          <div class="section-heading"><span class="section-index">02</span><div><h2>创建客户 Linux 环境</h2><p>Linux 密码与 Web 密码独立；新建账号自动标记为本系统受管客户。</p></div></div>
          <el-form label-position="top" class="admin-form provision-form" @submit.prevent="provision">
            <el-form-item label="Web 客户账号" :error="fieldErrors.forAccount"><el-select v-model="forAccount" placeholder="选择客户账号"><el-option v-for="a in accounts" :key="a.id" :value="a.id" :label="a.username" /></el-select></el-form-item>
            <el-form-item label="Linux 用户名" :error="fieldErrors.linuxName"><el-input v-model="linuxName" placeholder="codex-user-alice" autocomplete="off" /></el-form-item>
            <el-form-item label="初始 Linux 密码" :error="fieldErrors.linuxPassword"><el-input v-model="linuxPassword" type="password" show-password placeholder="12～256字节" autocomplete="new-password" /></el-form-item>
            <el-button native-type="submit" type="primary" :loading="pending.provision">创建并绑定</el-button>
          </el-form>
          <el-alert v-if="notices.provision" :title="notices.provision.text" :type="notices.provision.type" show-icon :closable="false" class="operation-result" />
        </section>
      </el-tab-pane>
      <el-tab-pane label="受管 Linux 客户" name="users">
        <section class="admin-panel"><div class="section-heading"><span class="section-index">03</span><div><h2>受管 Linux 客户</h2><p>仅列出本系统标记的普通客户。先解绑，再扫描残留；核对确认后才能删除。</p></div></div>
          <el-alert v-if="notices.users" :title="notices.users.text" :type="notices.users.type" show-icon :closable="false" />
          <div class="table-heading"><span>Linux 用户列表</span><el-button text :loading="pending.users" @click="refreshUsers(true, true)">刷新</el-button></div>
          <el-table :data="users" :empty-text="usersLoaded ? '暂无本系统创建的普通 Linux 客户。' : pending.users ? '正在加载 Linux 客户…' : 'Linux 客户列表尚未加载。'">
            <el-table-column prop="username" label="Linux 用户名" min-width="190" />
            <el-table-column prop="uid" label="UID" width="90" />
            <el-table-column label="运行环境备注名" min-width="160">
              <template #default="s"><span class="environment-label"><span :title="s.row.label">{{ s.row.label || '<空>' }}</span><button class="environment-edit" type="button" title="编辑备注名" aria-label="编辑备注名" @click="renameEnvironment(s.row)">🖉</button></span></template>
            </el-table-column>
            <el-table-column label="Codex 状态" min-width="130"><template #default="s">{{ codexStates[s.row.uid] || '待查询' }}</template></el-table-column>
            <el-table-column prop="webState" label="Web 状态" min-width="100" />
            <el-table-column label="管理" min-width="340">
              <template #default="s">
                <el-button text title="打开客户终端" aria-label="打开客户终端" @click="openTerminal(s.row)">&gt;_</el-button>
                <el-button text @click="codexListUser = s.row">Codex账号列表</el-button>
                <el-button text :loading="pending['user-' + s.row.uid]" @click="inspect(s.row)">扫描残留 / 删除</el-button>
                <small v-if="s.row.bound" class="binding-warning">删除前须解绑</small>
                <p v-if="notices['user-' + s.row.uid]" class="row-result" :class="notices['user-' + s.row.uid].type" role="status">{{ notices['user-' + s.row.uid].text }}</p>
              </template>
            </el-table-column>
          </el-table>
        </section>
      </el-tab-pane>
      <el-tab-pane label="操作审计" name="audit">
        <section class="admin-panel">
          <div class="table-heading"><span>后台操作审计</span><el-button text :loading="pending.audit" @click="readAudit()">刷新</el-button></div>
          <el-alert v-if="notices.audit" :title="notices.audit.text" type="error" show-icon :closable="false" />
          <el-table :data="audit" v-loading="pending.audit && !audit.length" row-key="id" empty-text="暂无业务操作记录。">
            <el-table-column label="时间" min-width="165"><template #default="s">{{ new Date(s.row.started).toLocaleString('zh-CN') }}</template></el-table-column>
            <el-table-column label="身份" width="105"><template #default="s">管理员 #{{ s.row.actorId }}</template></el-table-column>
            <el-table-column label="IP" min-width="160"><template #default="s">{{ s.row.ip || '—' }}</template></el-table-column>
            <el-table-column prop="groupName" label="操作组名" min-width="160" />
            <el-table-column label="操作目标" min-width="185"><template #default="s">{{ auditTarget(s.row.target) }}</template></el-table-column>
            <el-table-column label="具体操作及结果" min-width="310">
              <template #default="s">
                <div v-for="(step, index) in s.row.steps" :key="index" class="audit-step">
                  <span>{{ step.action }}</span>
                  <el-tag :type="outcomes[step.outcome]?.type || 'info'" effect="plain">{{ outcomes[step.outcome]?.label || '结果待核对' }}</el-tag>
                </div>
                <span v-if="!s.row.steps.length">结果待核对</span>
              </template>
            </el-table-column>
          </el-table>
          <el-pagination :current-page="auditPage" :page-size="150" :total="auditTotal" layout="total, prev, pager, next" @current-change="readAudit" />
        </section>
      </el-tab-pane>
      <el-tab-pane label="Web 客户审计" name="activity">
        <section class="admin-panel">
          <div class="table-heading"><span>Web 客户审计</span><el-button text :loading="pending.activity" @click="readPage('activity')">刷新</el-button></div>
          <el-alert v-if="notices.activity" :title="notices.activity.text" type="error" show-icon :closable="false" />
          <el-table class="audit-table" v-if="clientAudit.loaded || pending.activity" :data="clientAudit.records" v-loading="pending.activity && !clientAudit.loaded" row-key="id" :empty-text="clientAudit.loaded ? '暂无客户活动记录' : '正在加载记录'">
            <el-table-column prop="username" label="Web 账号" min-width="150" />
            <el-table-column label="IP" min-width="160"><template #default="s">{{ s.row.ip || '—' }}</template></el-table-column>
            <el-table-column label="运行环境" min-width="140"><template #default="s">{{ s.row.label || '—' }}</template></el-table-column>
            <el-table-column label="活动" min-width="150"><template #default="s">{{ activityKinds[s.row.kind] ?? s.row.kind }}</template></el-table-column>
            <el-table-column label="时间" min-width="185"><template #default="s">{{ formatTime(s.row.occurred) }}</template></el-table-column>
          </el-table>
          <el-pagination v-if="clientAudit.loaded" v-model:current-page="clientAudit.page" v-model:page-size="clientAudit.size" :page-sizes="[25, 50, 100, 150, 250, 500]" :total="clientAudit.total" layout="total, sizes, prev, pager, next" @current-change="readPage('activity')" @size-change="readPage('activity', true)" />
        </section>
      </el-tab-pane>
      <el-tab-pane label="奶粉记录" name="milk">
        <section class="admin-panel">
          <div class="table-heading"><span>奶粉记录</span><el-button text :loading="pending.milk" @click="readPage('milk')">刷新</el-button></div>
          <el-alert v-if="notices.milk" :title="notices.milk.text" type="error" show-icon :closable="false" />
          <el-table v-if="milkRecords.loaded || pending.milk" :data="milkRecords.records" v-loading="pending.milk && !milkRecords.loaded" row-key="id" :empty-text="milkRecords.loaded ? '暂无奶粉记录' : '正在加载记录'">
            <el-table-column prop="username" label="Web 客户账号" min-width="140" />
            <el-table-column label="变动" width="100"><template #default="s">{{ s.row.delta > 0 ? '增加' : '减少' }}</template></el-table-column>
            <el-table-column label="数量" width="110"><template #default="s">{{ Math.abs(s.row.delta) }}g</template></el-table-column>
            <el-table-column label="备注" min-width="160"><template #default="{ row }">{{ milkRecordLabel(row.note) }}</template></el-table-column>
            <el-table-column label="时间" min-width="185"><template #default="s">{{ formatTime(s.row.occurred) }}</template></el-table-column>
          </el-table>
          <el-pagination v-if="milkRecords.loaded" v-model:current-page="milkRecords.page" v-model:page-size="milkRecords.size" :page-sizes="[25, 50, 100, 150, 250, 500]" :total="milkRecords.total" layout="total, sizes, prev, pager, next" @current-change="readPage('milk')" @size-change="readPage('milk', true)" />
        </section>
      </el-tab-pane>
      <el-tab-pane label="系统" name="system"><AdminSystem v-if="tab === 'system'" :request="tabRequest" /></el-tab-pane>
      <el-tab-pane label="客户任务看板" name="tasks"><CustomerTaskBoard v-if="tab === 'tasks'" :request="tabRequest" /></el-tab-pane>
      <el-tab-pane label="运营信息配置" name="operations"><AdminRecharge v-if="tab === 'operations'" mode="operations" :request="tabRequest" /></el-tab-pane>
      <el-tab-pane label="充值工单" name="recharge"><AdminRecharge v-if="tab === 'recharge'" mode="tickets" :request="tabRequest" /></el-tab-pane>
      <el-tab-pane label="通用工单" name="general-tickets"><AdminGeneralTickets v-if="tab === 'general-tickets'" :request="tabRequest" /></el-tab-pane>
      <el-tab-pane label="Codex 用量" name="codex-usage"><CodexUsagePanel v-if="tab === 'codex-usage'" admin :request="tabRequest" /></el-tab-pane>
      <el-tab-pane label="Codex 账号池" name="codex-pool"><CodexPoolPanel v-if="tab === 'codex-pool'" :request="tabRequest" /></el-tab-pane>
      <el-tab-pane label="工作流中心" name="workflow"><AdminWorkflow v-if="tab === 'workflow'" :request="workflowRequest" :customers="accounts" /></el-tab-pane>
      <el-tab-pane label="备份与还原" name="backups"><AdminBackups v-if="tab === 'backups'" :request="tabRequest" /></el-tab-pane>
      <el-tab-pane label="配额管理" name="reserve">
        <section class="admin-panel">
          <h2>公共备用并行任务槽位 <el-tooltip content="按注册客户数每 10 人分配 1 个，不足 10 人向上取整，自动值最多 5。管理员可手动设置非负整数，超过 5 也有效。"><button type="button" class="process-info" aria-label="公共备用槽位说明">ⓘ</button></el-tooltip></h2>
          <p>{{ reserveSlots ? '当前自动值 ' + reserveSlots.automatic : '正在读取自动值…' }}</p>
          <el-switch v-model="manualSlots" active-text="手动覆盖" :disabled="!reserveSlots || pending['reserve-slots']" />
          <el-input-number v-if="manualSlots" v-model="slotCap" :min="0" :precision="0" />
          <el-button :loading="pending['reserve-slots']" :disabled="!reserveSlots" @click="reserveConfig(true)">保存</el-button>
          <el-alert v-if="notices['reserve-slots']" :title="notices['reserve-slots'].text" :type="notices['reserve-slots'].type" />
        </section>
        <section class="admin-panel">
          <h2>钞能力长期任务槽位</h2>
          <p>当前提供单次使用的临时任务槽位。包月、包季及永久槽位预留。</p>
        </section>
      </el-tab-pane>
    </el-tabs>
    <el-dialog v-if="codexListUser" :model-value="true" :title="codexListUser.username + ' · Codex账号列表'"
      width="min(680px, 94vw)" append-to-body @close="codexListUser = undefined">
      <CodexPoolPanel :request="tabRequest" :uid="codexListUser.uid" />
    </el-dialog>
    <el-dialog v-model="paymentOpen" :title="'登记收款 · ' + (paymentTarget?.username || '')" width="min(460px, 94vw)" append-to-body>
      <el-form v-if="paymentOptions" label-position="top" @submit.prevent="recordPayment">
        <el-form-item label="收款用途">
          <el-select v-model="paymentForm.kind" @change="paymentForm.yuan = paymentOptions[paymentForm.kind][0][0]">
            <el-option value="recharge" label="普通充值" /><el-option value="monthly" label="基础月费开通或续费" />
          </el-select>
        </el-form-item>
        <el-form-item label="实收人民币">
          <el-select v-model="paymentForm.yuan"><el-option v-for="[yuan] in paymentOptions[paymentForm.kind]" :key="yuan" :value="yuan" :label="yuan + ' 元'" /></el-select>
        </el-form-item>
        <el-form-item label="转账参考号"><el-input v-model="paymentForm.reference" maxlength="100" required aria-describedby="transfer-reference-format" />
          <small id="transfer-reference-format">填写 3～100 位英文字母、数字或 _.:-。例如 WX-20261215-001。</small>
        </el-form-item>
        <template v-if="paymentForm.kind === 'monthly'">
          <el-form-item label="本期服务有效至"><input v-model="paymentForm.end" type="datetime-local" required /></el-form-item>
        </template>
        <p>到账 {{ paymentPrice }}g</p>
        <el-alert v-if="notices.payment" :title="notices.payment.text" type="error" />
        <el-button native-type="submit" type="primary" :loading="pending.payment">确认到账并结算</el-button>
      </el-form>
    </el-dialog>
    <button v-if="terminalOpen && terminalMinimized" class="terminal-restore" type="button" @click="terminalMinimized = false">{{ terminalUser?.username }} · 恢复终端</button>
    <el-dialog v-model="terminalOpen" :title="terminalUser ? terminalUser.username + ' · Linux 终端' : 'Linux 终端'" width="min(960px, 96vw)" :fullscreen="terminalFullscreen" :modal-class="terminalMinimized ? 'terminal-minimized' : ''" destroy-on-close :close-on-click-modal="false" :close-on-press-escape="!terminalMinimized" @closed="terminalFullscreen = terminalMinimized = false">
      <template #header="{ titleId }"><div class="terminal-header"><strong :id="titleId" class="el-dialog__title">{{ terminalUser?.username }} · Linux 终端</strong><div><el-button text @click="terminalMinimized = true">最小化</el-button><el-button text @click="terminalFullscreen = !terminalFullscreen">{{ terminalFullscreen ? '退出全屏' : '全屏' }}</el-button></div></div></template>
      <AdminTerminal v-if="terminalOpen && terminalUser" :key="terminalUser.uid" :uid="terminalUser.uid" :request="request" />
    </el-dialog>
    <section v-if="accountOpen && editingAccount" class="admin-panel customer-details">
      <div class="page-heading">
        <div><h1>{{ editingAccount.username }}</h1><p>客户详情 · 最后访问 {{ formatTime(editingAccount.lastAccess) }}</p></div>
        <div class="customer-details-nav">
          <el-button :loading="pending['account-details']" @click="refreshAccountDetails">刷新</el-button>
          <el-button @click="accountOpen = false">返回客户列表</el-button>
        </div>
      </div>
      <div class="customer-details-actions">
        <el-button @click="editMilk(editingAccount)">调整奶粉</el-button>
        <el-button @click="showPayment(editingAccount)">登记收款</el-button>
        <el-button @click="openFinancialSummary()">财务汇总</el-button>
        <el-button @click="deviceAccount = editingAccount">已登录设备</el-button>
        <el-button @click="reset(editingAccount)">修改 Web 密码</el-button>
        <el-button @click="openCustomerTotp(editingAccount)">管理 TOTP 密钥</el-button>
        <el-button v-if="editingAccount.environments?.length" @click="homeAccount = editingAccount">HOME 存储维护</el-button>
        <el-button :loading="pending['support-link']" @click="createSupportLink()">生成一次性支持链接</el-button>
      </div>
      <el-button class="customer-refund-button" @click="refundAccount = editingAccount.id">套餐取消与退款</el-button>
      <el-form label-position="top" @submit.prevent="saveAccount">
        <el-form-item label="有效状态"><el-switch v-model="accountForm.enabled" active-text="有效" inactive-text="无效" /></el-form-item>
        <el-form-item label="无效理由" v-if="!accountForm.enabled">
          <el-select v-model="accountForm.reason" filterable allow-create clearable placeholder="选择预置理由或填写其他原因">
            <el-option label="该账号已到期" value="该账号已到期" /><el-option label="该账号不可用" value="该账号不可用" />
          </el-select>
        </el-form-item>
        <el-form-item label="到期时间（本地时间，留空为长期有效）"><input v-model="accountForm.expires" type="datetime-local" /><el-button text @click="accountForm.expires = ''">清空</el-button></el-form-item>
        <el-form-item label="管理员备注"><el-input v-model="accountForm.note" type="textarea" :rows="3" maxlength="2000" /></el-form-item>
        <el-form-item label="每个运行环境的网盘配额（MB）">
          <el-input-number v-model="accountForm.storageMb" :min="1" :max="1000000" :precision="0" />
          <el-select :model-value="accountForm.storageMb" aria-label="选择网盘扩容档位" @change="(size: number) => accountForm.storageMb = size">
            <el-option v-for="(_, index) in 11" :key="index" :value="1024 + index * 512" :label="1 + index / 2 + ' GB'" />
          </el-select>
        </el-form-item>
        <el-alert v-if="notices['account-edit']" :title="notices['account-edit'].text" :type="notices['account-edit'].type" :closable="false" />
        <p v-if="notices['row-' + editingAccount.id]" class="row-result">{{ notices['row-' + editingAccount.id].text }}</p>
        <el-button type="primary" native-type="submit" :loading="pending['account-edit']">保存</el-button>
      </el-form>
      <hr class="customer-section-divider"><h2>禁用模型</h2>
      <el-form label-position="top" @submit.prevent="saveModelPolicy">
        <div v-for="(pair, index) in modelPolicy.pairs" :key="index" class="binding-row">
          <el-select v-model="pair.model" aria-label="模型" placeholder="模型" style="width: min(15rem, 100%)" @change="pair.effort = ''">
            <el-option v-for="entry in modelCatalog" :key="entry.model" :value="entry.model" :label="entry.label" />
          </el-select>
          <el-select v-model="pair.effort" aria-label="推理强度" placeholder="推理强度" :disabled="!pair.model" style="width: min(12rem, 100%)">
            <el-option value="*" label="全部推理强度" />
            <el-option v-for="effort in modelCatalog.find(model => model.model === pair.model)?.efforts ?? []" :key="effort" :value="effort" :label="effort" />
          </el-select>
          <el-button text type="danger" @click="modelPolicy.pairs.splice(index, 1)">移除</el-button>
        </div>
        <p v-if="notices['model-policy']" class="row-result">{{ notices['model-policy'].text }}</p>
        <el-button text :disabled="!modelCatalog.length || modelPolicy.pairs.length >= 30" @click="modelPolicy.pairs.push({ model: '', effort: '' })">添加禁用组合</el-button>
        <el-checkbox v-model="modelPolicy.fastDisabled">禁用闪电加速</el-checkbox>
        <el-button type="primary" native-type="submit" :loading="pending['model-policy']">保存</el-button>
      </el-form>
      <hr class="customer-section-divider"><h2>并行任务槽位</h2>
      <el-form v-if="taskSlots" label-position="top" @submit.prevent="saveSlots">
        <el-form-item label="每运行环境的基础任务槽位数"><el-input-number v-model="baseSlots" :min="1" :max="16" :precision="0" /></el-form-item>
        <el-form-item v-for="(_, index) in rentalExpiries" :key="index" :label="'附加租用槽位 #' + (index + 1) + ' 到期时间'">
          <input v-model="rentalExpiries[index]" type="datetime-local" step="1"><el-button text @click="rentalExpiries[index] = ''">清空到期时间</el-button>
          <span v-if="rentalAdjustments[index] || index >= rentalOriginal.length">本槽位 {{ rentalAmount(rentalAdjustments[index] ?? 0) }}</span>
        </el-form-item>
        <el-button text :disabled="rentalExpiries.length >= 16" @click="rentalExpiries.push('')">添加租用槽位</el-button>
        <p>本次合计 {{ rentalAmount(rentalTotal) }}</p>
        <el-alert v-if="rentalLowBalance" title="扣除后用户余额低于20g，将影响客户使用" type="warning" :closable="false" />
        <el-button type="primary" native-type="submit" :disabled="rentalLowBalance" :loading="pending['task-slots']">保存并结算奶粉</el-button>
      </el-form>
      <hr><TaskSlotSummary :value="taskSlots" />
      <h2>运行环境槽位管理</h2>
      <RuntimeSlotManagement :key="editingAccount.id" :request="request" :customer-name="editingAccount.username"
        :endpoint="'/admin/accounts/' + editingAccount.id + '/runtime-slots'" />
    </section>
    <Teleport to="body">
      <div v-if="customerMenu" ref="customerMenuElement" class="customer-context-menu"
        :style="{ left: customerMenu.left + 'px', top: customerMenu.top + 'px' }" role="group" aria-label="客户快捷操作" @click.stop @keydown.esc.prevent="closeCustomerMenu">
        <button v-for="item in customerActions" :key="item.name" type="button" :disabled="item.disabled?.(customerMenu.account)"
          @click="runCustomerAction(item)">{{ item.name }}</button>
      </div>
    </Teleport>
    <HomeStorage v-if="homeAccount" :id="homeAccount.id" :username="homeAccount.username"
      :environments="homeAccount.environments" :request="request" @close="homeAccount = undefined" />
    <CustomerFinance v-if="financeAccount" :id="financeAccount" :request="request" @close="financeAccount = undefined" />
    <AdminMilkRefund v-if="refundAccount" :account="refundAccount" :request="request" open @changed="refreshAccountDetails" @close="refundAccount = undefined" />
    <LoggedInDevices v-if="deviceAccount" :username="deviceAccount.username" :admin-account="deviceAccount.id" :request="request" @close="deviceAccount = undefined" />
    <el-dialog :model-value="!!supportPath" append-to-body title="一次性支持链接" @close="supportPath = ''" width="min(560px, 94vw)">
      <p>将下方路径拼接到 Web 前台域名，在自己的浏览器中打开，即可进入该客户的工作台。链接 120 秒内有效，仅限使用一次。</p>
      <el-input :model-value="supportPath" readonly />
      <el-button text @click="copySupportLink">复制路径</el-button>
    </el-dialog>
    <el-dialog :model-value="!!customerTotp" :title="(customerTotp?.username || '') + ' · 管理 TOTP 密钥'" width="min(420px, 94vw)" @close="customerTotp = undefined">
      <template v-if="customerTotp?.info?.enabled">
        <p>已绑定 {{ customerTotp.info.keys?.length ?? 1 }} 把 TOTP 密钥</p>
        <ul class="customer-totp-keys">
          <li v-for="(key, index) in customerTotp.info.keys ?? []" :key="key.id">
            <strong>密钥 {{ index + 1 }}</strong>
            <span>{{ key.boundAt ? '绑定于 ' + formatTime(key.boundAt) : '早期绑定，时间未记录' }}</span>
            <el-button text type="danger" :disabled="pending['customer-totp']" @click="removeCustomerTotp(key, index)">解绑</el-button>
          </li>
        </ul>
      </template>
      <p v-else-if="customerTotp?.info">还没有绑定 TOTP 密钥</p>
      <p v-if="customerTotp && !customerTotp.info && !customerTotp.error">正在读取…</p>
      <el-alert v-if="customerTotp?.error || notices['customer-totp']?.text" type="error" :title="customerTotp?.error || notices['customer-totp']?.text" />
      <el-button v-if="customerTotp?.info?.enabled" type="danger" :loading="pending['customer-totp']" @click="removeCustomerTotp()">
        解绑全部 TOTP 密钥
      </el-button>
    </el-dialog>
    <el-dialog v-model="milkOpen" :title="(adjustingAccount?.username || '') + ' · 调整奶粉'" width="min(480px, 94vw)">
      <el-form label-position="top" @submit.prevent="saveMilk">
        <el-form-item label="方向"><el-radio-group v-model="milkForm.direction"><el-radio :value="1">增加</el-radio><el-radio :value="-1">减少</el-radio></el-radio-group></el-form-item>
        <el-form-item label="数量（g）"><el-input-number v-model="milkForm.amount" :min="1" :max="1000000000" :precision="0" /></el-form-item>
        <el-form-item label="备注"><el-input v-model="milkForm.note" type="textarea" maxlength="250" /></el-form-item>
        <el-alert v-if="notices['milk-adjust']" :title="notices['milk-adjust'].text" type="error" :closable="false" />
        <el-button type="primary" native-type="submit" :loading="pending['milk-adjust']">确认调整</el-button>
      </el-form>
    </el-dialog>
    <el-dialog v-model="scanOpen" title="核对 Linux 用户与残留" width="min(820px, 94vw)" :close-on-click-modal="false" :show-close="!scanRunning" :close-on-press-escape="!scanRunning">
      <div v-if="scanRunning || scanStages.length" class="residual-preview" role="log" aria-live="polite">
        <p>{{ scanRunning ? '执行中' : '已结束' }}</p>
        <ol v-if="scanStages.length"><li v-for="(stage, index) in scanStages" :key="index">{{ scanStageLabel(stage) }}</li></ol>
        <p v-else>等待管理进程回应…</p>
      </div>
      <el-alert v-if="scanProblem" :title="scanProblem" type="error" :closable="false" />
      <template v-if="scan">
        <p><strong>{{ scan.username }} · UID {{ scan.uid }}</strong>。扫描完成后请逐项核对；删除不可恢复。</p>
        <el-alert v-for="reason in scan.blockers" :key="reason" :title="reason" type="error" :closable="false" show-icon />
        <el-table :data="scan.residuals?.processes || []" row-key="pid" empty-text="没有发现该用户的进程">
          <el-table-column prop="pid" label="PID" width="100" /><el-table-column prop="name" label="进程" min-width="160" />
          <el-table-column label="操作" min-width="150"><template #default="s">
            <el-button text type="danger" :disabled="scanRunning || !s.row.canStop || pending['stop-process'] || scan.blockers.some((reason: string) => reason.includes('Web账号绑定'))" @click="stopProcess(s.row)">停止</el-button>
            <el-tooltip :content="s.row.description || '辅助程序未返回身份信息，无法安全停止。'"><button type="button" class="process-info" :aria-label="'进程说明 ' + s.row.pid">ⓘ</button></el-tooltip>
          </template></el-table-column>
        </el-table>
        <el-alert v-if="notices['stop-process']" :title="notices['stop-process'].text" :type="notices['stop-process'].type" show-icon />
        <pre class="residual-preview">{{ JSON.stringify({ ...scan.residuals, processes: undefined }, null, 2) }}</pre>
        <el-input v-model="confirmation" :placeholder="'输入 ' + scan.username + ' 确认删除'" />
        <el-alert v-if="notices['delete-linux']" :title="notices['delete-linux'].text" type="error" :closable="false" show-icon />
      </template>
      <template #footer><el-button :disabled="scanRunning" @click="scanOpen = false">关闭</el-button><el-button type="danger" :disabled="scanRunning || !scan?.confirmation || scan.blockers?.length || confirmation !== scan.username" :loading="pending['delete-linux']" @click="deleteLinux">删除账号及确认的残留</el-button></template>
    </el-dialog>
  </main>
</template>

<style scoped>
.customer-totp-keys { list-style: none; padding: 0; margin: 12px 0 16px; }
.customer-totp-keys li { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; padding: 8px 0; border-bottom: 1px solid var(--el-border-color-lighter); }
.customer-totp-keys span { color: var(--el-text-color-secondary); }
.customer-details { width: 100%; min-width: 0; }
.customer-details .page-heading { flex-wrap: wrap; overflow-wrap: anywhere; }
.customer-details-actions, .customer-details-nav { display: flex; flex-wrap: wrap; gap: 8px; }
.customer-details-actions { margin-bottom: 20px; }
.customer-refund-button { margin-bottom: 14px; }
.accounts-table :deep(.customer-name-cell) { cursor: pointer; }
.customer-name-link { border: 0; padding: 0; background: none; color: var(--el-color-primary); font: inherit; cursor: pointer; }
.customer-context-menu { position: fixed; z-index: 2400; display: grid; width: 198px; max-height: calc(100dvh - 12px); overflow: auto;
  padding: 6px; border: 1px solid var(--app-line); border-radius: 10px; background: var(--el-bg-color); box-shadow: 0 10px 30px #17213324; }
.customer-context-menu button { border: 0; border-radius: 6px; padding: 7px 9px; text-align: start; background: transparent; font: inherit; cursor: pointer; }
.customer-context-menu button:is(:hover,:focus-visible) { background: var(--app-subtle); }
.customer-context-menu button:disabled { color: var(--app-muted); cursor: default; }
.customer-section-divider { border: 0; border-block-start: 1px solid var(--app-line); margin: 22px 0 16px; }
.customer-details-actions .el-button, .customer-details-nav .el-button { margin: 0; }
.customer-details input[type='datetime-local'] { min-width: 0; max-width: 100%; }
@media (max-width: 640px) {
  .customer-details .page-heading { display: grid; grid-template-columns: minmax(0, 1fr); margin-bottom: 10px; }
  .customer-details-actions, .customer-details-nav { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .customer-details-nav { border-block-end: 1px solid var(--app-line); padding-block-end: 12px; margin-block-end: 4px; }
  .customer-details-actions .el-button, .customer-details-nav .el-button { min-width: 0; min-height: 34px; height: auto; padding: 6px; white-space: normal; line-height: 1.25; }
  .customer-details :deep(.binding-row) { flex-wrap: wrap; }
}
.environment-label { display: inline-flex; align-items: center; gap: 5px; max-width: 100%; }
.environment-label > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.environment-edit { flex: none; border: 0; border-radius: 4px; padding: 2px 5px; color: inherit; background: transparent; cursor: pointer; }
.environment-edit:hover, .environment-edit:focus-visible { background: var(--el-fill-color); }
.binding-warning { display: block; white-space: nowrap; color: var(--el-text-color-secondary); }
.account-expiration { display: block; color: var(--app-muted); }
.process-info { border: 0; color: var(--app-accent); cursor: help; background: transparent; }
.terminal-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; padding-right: 28px; }
.terminal-restore { position: fixed; bottom: 18px; right: 20px; z-index: 4000; border: 1px solid var(--el-border-color); border-radius: 6px; padding: 8px 14px; background: var(--el-bg-color); color: var(--el-text-color-primary); cursor: pointer; }
:global(.terminal-minimized) { display: none; }
</style>
