<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { ElMessageBox } from 'element-plus';
import { cancelled } from './browser-state';
import { displayTime } from './display-time';
import QuotaWindows from './QuotaWindows.vue';
import DailyQuotaMeter from './DailyQuotaMeter.vue';
import CodexUsagePanel from './CodexUsagePanel.vue';
import CodexSignIn from './CodexSignIn.vue';
import RuleLibrary from './RuleLibrary.vue';
import PromptLibrary from './PromptLibrary.vue';
import ClientTotp from './ClientTotp.vue';
import ComposerGlow from './ComposerGlow.vue';
import MilkHistory from './MilkHistory.vue';
import { gibibyte, mebibyte } from '../../../packages/storage-units';
import TaskSlotSummary from './TaskSlotSummary.vue';
import RuntimeSlotManagement from './RuntimeSlotManagement.vue';
import ClientRecharge from './ClientRecharge.vue';
import MyRechargeTickets from './MyRechargeTickets.vue';
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import { clientThemes, type ClientTheme } from './theme/client-themes';
import ruleDocument from '../../../doc/biz/奶粉罐 · 计费规则.md?raw';

const props = defineProps<{ request: (url: string, method?: string, body?: any, signal?: AbortSignal) => Promise<any>; environment: string; totpEnabled?: boolean; totpCount?: number; active: boolean }>();
const emit = defineEmits<{ close: []; identity: [result: any]; codexLogout: [environment: string]; environments: [];
  wallet: [value: { balance: number; available: number }] }>();
const theme = defineModel<ClientTheme>('theme', { required: true });
type Card = { id: string | null; title: string | null; expiresAt: number | null };
const cards = ref<{ count: number; cards: Card[] | null }>();
const identity = ref<{ email?: string; name?: string; workspaceName?: string; type: string }>();
const capacity = ref<{ used: number; total: number }>();
const formatMB = (bytes: number) => new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(bytes / mebibyte) + ' MB';
const signedIn = ref(false), quota = ref<any>();
const sessions = ref<{ id: string; title: string }[]>([]);
const loading = ref(false), using = ref(false), quotaError = ref(''), quotaResult = ref(''), resetError = ref('');
const saving = ref(false), passwordError = ref(''), passwordResult = ref('');
const oldPassword = ref(''), password = ref(''), repeat = ref('');
const closeButton = ref<{ ref?: HTMLElement }>();
const skill = ref(''), skillBusy = ref(false), skillResult = ref(''), skillError = ref('');
const skillListOpen = ref(false), skillListBusy = ref(false), skillListError = ref('');
const skillList = ref<{ user: { name: string; removable: boolean }[]; system: { name: string }[] }>();
async function loadSkills() {
  const environment = props.environment;
  if (!environment || skillListBusy.value) return;
  skillListOpen.value = true;
  skillListBusy.value = true;
  skillListError.value = '';
  try {
    const list = await props.request(scoped('/codex/skills', environment));
    if (environment === props.environment) skillList.value = list;
  } catch (error: any) { if (environment === props.environment) skillListError.value = error.message; }
  finally { skillListBusy.value = false; }
}
async function removeSkill(name: string) {
  const environment = props.environment;
  if (!environment || skillListBusy.value) return;
  try { await ElMessageBox.confirm(`卸载技能「${name}」？`, '确认卸载技能', { type: 'warning', confirmButtonText: '卸载', cancelButtonText: '取消' }); }
  catch { return; }
  if (environment !== props.environment) return;
  skillListBusy.value = true; skillListError.value = '';
  try {
    await props.request(scoped('/codex/skills/' + encodeURIComponent(name), environment), 'DELETE');
    const list = await props.request(scoped('/codex/skills', environment));
    if (environment === props.environment) skillList.value = list;
  } catch (error: any) { if (environment === props.environment) skillListError.value = error.message; }
  finally { skillListBusy.value = false; }
}
const logoutBusy = ref(false), logoutError = ref(''), logoutResult = ref('');
const milkWallet = ref<{ balance: number; frozen: number; available: number; quota: number; version: number; options: { bytes: number; amount: number }[] }>();
const milkError = ref(''), milkHistoryOpen = ref(false);
const rulesOpen = ref(false), plansOpen = ref(false), plansError = ref('');
const plans = ref<{ tier: number; starts: number; ends: number; milk: number; released: number | null }[]>([]);
const rewards = ref<{ startHour: number; endHour: number; earned: boolean; amount: number }[]>([]);
const rewardHour = (hour: number) => String(hour).padStart(2, '0') + ':00';
const billingRules = DOMPurify.sanitize(new MarkdownIt({ html: false }).render(ruleDocument));
async function openPlans() {
  plansOpen.value = true; plansError.value = '';
  try { plans.value = await props.request('/account/monthly-plans'); }
  catch (error: any) { plansError.value = error.message; }
}
const taskSlots = ref();
watch(() => props.active, async (active, _old, cleanup) => {
  if (!active) return;
  let current = true, pending = false;
  async function refresh() {
    if (pending || document.hidden) return;
    pending = true;
    try {
      await Promise.allSettled([
        props.request('/account/task-slots').then(value => { if (current) taskSlots.value = value; }),
        props.request('/account/activity-rewards').then(value => { if (current) rewards.value = value; }),
      ]);
    }
    finally { pending = false; }
  }
  const timer = setInterval(refresh, 3000);
  document.addEventListener('visibilitychange', refresh);
  cleanup(() => { clearInterval(timer); document.removeEventListener('visibilitychange', refresh); current = false; });
  await refresh();
});
const expanding = ref(false);
const settingsOverlay = ref<HTMLElement>(), storageCard = ref<HTMLElement>(), milkCard = ref<HTMLElement>();
const totpCard = ref<HTMLElement>(), totpForm = ref<InstanceType<typeof ClientTotp>>();
const runtimeManagement = ref<InstanceType<typeof RuntimeSlotManagement>>();
type BillingCard = 'storage' | 'milk';
const highlightedCard = ref<BillingCard>();
let scrollRevision = 0, highlightTimer: ReturnType<typeof setTimeout> | undefined;
function clearCardHighlight() {
  scrollRevision++;
  clearTimeout(highlightTimer);
  highlightedCard.value = undefined;
}
watch(() => props.active, active => { if (!active) clearCardHighlight(); });
async function focusBillingCard(section: BillingCard) {
  clearCardHighlight();
  const revision = scrollRevision;
  await nextTick();
  const panel = settingsOverlay.value, card = section === 'storage' ? storageCard.value : milkCard.value;
  if (!panel || !card || revision !== scrollRevision || !props.active) return;
  const target = () => Math.max(0, Math.min(panel.scrollHeight - panel.clientHeight,
    panel.scrollTop + card.getBoundingClientRect().top - panel.getBoundingClientRect().top -
      (panel.querySelector('.panel-heading')?.getBoundingClientRect().height ?? 0) - 12));
  const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  panel.scrollTo({ top: target(), behavior: smooth ? 'smooth' : 'instant' });
  const deadline = performance.now() + 850;
  while (revision === scrollRevision && Math.abs(panel.scrollTop - target()) > 2 && performance.now() < deadline)
    await new Promise(requestAnimationFrame);
  if (revision !== scrollRevision || !props.active) return;
  if (Math.abs(panel.scrollTop - target()) > 2) panel.scrollTo({ top: target(), behavior: 'instant' });
  highlightedCard.value = section;
  highlightTimer = setTimeout(() => { if (revision === scrollRevision) highlightedCard.value = undefined; }, 5000);
}
async function startTotpBinding() {
  await nextTick();
  if (!props.active || props.totpEnabled) return;
  totpCard.value?.scrollIntoView({ block: 'start' });
  await totpForm.value?.start();
}
function openRuntimeOverview() { return runtimeManagement.value?.openOverview(); }
defineExpose({ focusBillingCard, startTotpBinding, openRuntimeOverview });
async function loadWallet() {
  try { milkWallet.value = await props.request('/account/milk'); }
  catch (error: any) { if (!cancelled(error)) milkError.value = '奶粉或配额暂时无法读取。'; }
}
async function expandStorage(option: { bytes: number; amount: number }) {
  const wallet = milkWallet.value;
  if (!wallet || expanding.value) return;
  expanding.value = true; milkError.value = '';
  try {
    await ElMessageBox.confirm(`花费 ${option.amount}g 奶粉，将每个运行环境的网盘总容量扩至 ${option.bytes / gibibyte} GB？`, '确认网盘扩容',
      { confirmButtonText: '确认扩容', cancelButtonText: '取消' });
    const result = await props.request('/account/storage/expand', 'POST',
      { id: crypto.randomUUID(), version: wallet.version, current: wallet.quota, target: option.bytes });
    milkWallet.value = { ...wallet, ...result };
    if (capacity.value) capacity.value.total = result.quota;
    void loadWallet();
  } catch (error: any) {
    if (error !== 'cancel' && error !== 'close' && !cancelled(error)) { milkError.value = error.message; void loadWallet(); }
  } finally { expanding.value = false; }
}
let epoch = 0;
let quotaRead: AbortController | undefined;
let bindingListRead: AbortController | undefined;
const quotaReadTimeout = 27_000;
function invalidateAccountReads() {
  epoch++;
  quotaRead?.abort(); quotaRead = undefined;
  bindingListRead?.abort(); bindingListRead = undefined;
  loading.value = false;
}
let binding: { generation?: string; credentialGeneration?: string } | undefined;
let nextQuotaRead = 0, quotaRetryAfter = 0;
function clearQuota() {
  binding = undefined;
  identity.value = undefined;
  quota.value = undefined;
  cards.value = undefined;
  quotaResult.value = resetError.value = '';
  nextQuotaRead = quotaRetryAfter = 0;
}
type CodexBinding = { id: string; type: string; email?: string; name?: string; plan?: string };
const boundCodex = ref<{ current: string | null; generation: string; accounts: CodexBinding[]; unmanaged?: boolean }>();
const bindingReadError = ref('');
function codexChangePending(error: { code?: string }) {
  return error?.code === 'CODEX_ACCOUNT_SWITCHING' || error?.code === 'CODEX_CREDENTIAL_CHANGED';
}
const bindingDialog = ref<{ environment: string; generation: string; expected?: string }>();
const switching = ref<{ environment: string; id: string }>();
const bindingBusy = computed(() => switching.value?.environment === props.environment);
const currentBinding = computed(() => boundCodex.value?.accounts.find(account => account.id === boundCodex.value?.current));
async function listBindings() {
  const environment = props.environment;
  if (!environment || !props.active || bindingBusy.value || bindingListRead) return;
  const controller = bindingListRead = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(quotaReadTimeout)]);
  try {
    const response = await props.request(scoped('/codex/bindings', environment), 'GET', undefined, signal);
    if (bindingListRead === controller && props.active && !signal.aborted) {
      bindingReadError.value = '';
      boundCodex.value = response;
    }
  } catch (error: any) {
    if (bindingListRead === controller && !controller.signal.aborted && (signal.aborted || !cancelled(error)))
      bindingReadError.value = codexChangePending(error) ? '' : signal.aborted ? '读取 Codex 账号列表超时，请重试。' : error.message;
  } finally { if (bindingListRead === controller) bindingListRead = undefined; }
}
function startBinding(expected?: string) {
  if (boundCodex.value && !boundCodex.value.unmanaged)
    bindingDialog.value = { environment: props.environment, generation: boundCodex.value.generation, expected };
}
async function stagedRequest(url: string, method?: string, body?: any) {
  const dialog = bindingDialog.value;
  if (!dialog) throw Error('账号绑定已关闭');
  const target = url === '/codex/callback' ? '/codex/bindings/callback' : '/codex/bindings/login';
  return props.request(scoped(target, dialog.environment), method, method === 'POST' && target.endsWith('/login')
    ? { ...body, generation: dialog.generation, expected: dialog.expected } : body);
}
async function bindingChanged() {
  const environment = props.environment;
  invalidateAccountReads();
  bindingDialog.value = undefined;
  logoutError.value = ''; bindingReadError.value = ''; quotaError.value = '';
  clearQuota();
  emit('codexLogout', environment);
  await Promise.all([loadCards(), listBindings()]);
}
async function closeBinding() {
  const dialog = bindingDialog.value;
  bindingDialog.value = undefined;
  if (dialog) await props.request(scoped('/codex/bindings/login', dialog.environment), 'DELETE').catch(() => {});
}
async function switchBinding(account: CodexBinding) {
  const environment = props.environment, generation = boundCodex.value?.generation;
  if (!generation || switching.value || logoutBusy.value || using.value) return;
  switching.value = { environment, id: account.id };
  invalidateAccountReads();
  logoutError.value = ''; quotaError.value = '';
  try {
    const updated = await props.request(scoped('/codex/bindings/switch', environment), 'POST', { id: account.id, generation });
    if (environment === props.environment) {
      boundCodex.value = updated;
      switching.value = undefined;
      await bindingChanged();
    }
  } catch (error: any) {
    if (environment === props.environment && !cancelled(error) && !codexChangePending(error)) logoutError.value = error.message;
  }
  finally { switching.value = undefined; }
}
const attempts = new Map<string, string>();

function scoped(url: string, environment: string) {
  return url + (url.includes('?') ? '&' : '?') + new URLSearchParams({ environment });
}
const ruleRequest = (url: string, method?: string, body?: any) => props.request(scoped(url, props.environment), method, body);
async function loadCards(refreshQuota = true, replace = false) {
  const environment = props.environment, operation = epoch;
  if (!environment || bindingBusy.value || !props.active || (quotaRead && !replace) ||
      (!refreshQuota && Date.now() < quotaRetryAfter)) return;
  quotaRead?.abort();
  const controller = quotaRead = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(quotaReadTimeout)]);
  const current = () => quotaRead === controller && epoch === operation && props.active && props.environment === environment;
  const read = async (url: string) => {
    const data = await props.request(scoped(url, environment), 'GET', undefined, signal);
    signal.throwIfAborted();
    return data;
  };
  if (refreshQuota) { loading.value = true; quotaError.value = ''; }
  try {
    if (!refreshQuota && binding && !quotaRetryAfter && Date.now() < nextQuotaRead) {
      const state = await read('/codex/binding');
      if (!current()) return;
      if (state.bound === signedIn.value && state.generation === binding.generation && state.credentialGeneration === binding.credentialGeneration) {
        return;
      }
    }
    loading.value = true;
    const result = await read('/quota');
    if (!current()) return;
    const signedInNow = result.signedIn === true;
    const changed = binding?.generation !== result.bindingGeneration || binding?.credentialGeneration !== result.credentialGeneration;
    if (signedIn.value && !signedInNow) emit('codexLogout', environment);
    if (changed || !signedInNow) clearQuota();
    signedIn.value = signedInNow;
    binding = { generation: result.bindingGeneration, credentialGeneration: result.credentialGeneration };
    identity.value = result.account;
    quota.value = signedInNow ? result : undefined;
    cards.value = result.resetCredits ?? undefined;
    quotaError.value = ''; quotaRetryAfter = 0;
    // Recheck a newly bound account once promptly, then refresh only while settings is visible.
    nextQuotaRead = Date.now() + (signedInNow && changed ? 8_000 : 60_000);
  } catch (error: any) {
    if (current() && (signal.aborted || !cancelled(error))) {
      if (codexChangePending(error)) {
        clearQuota();
        quotaError.value = '';
      } else {
        quotaError.value = signal.aborted ? 'Codex 额度刷新超时，请重试。' : error.message;
        quotaRetryAfter = Date.now() + 60_000;
      }
    }
  }
  finally {
    if (quotaRead === controller) { quotaRead = undefined; loading.value = false; }
  }
}
watch(() => props.environment, () => {
  invalidateAccountReads();
  void closeBinding(); boundCodex.value = undefined; bindingReadError.value = '';
  skillListOpen.value = false; skillList.value = undefined; skillListError.value = '';
  clearQuota();
  signedIn.value = false; sessions.value = []; capacity.value = undefined;
  quotaError.value = skill.value = skillResult.value = skillError.value = logoutError.value = logoutResult.value = '';
});
watch([() => props.active, () => props.environment], ([active, environment]) => {
  if (!active) { invalidateAccountReads(); clearQuota(); return; }
  void nextTick(() => closeButton.value?.ref?.focus());
  void loadCards(); void loadWallet();
  void listBindings();
  if (environment) void props.request(scoped('/files/capacity', environment)).then(data => {
    if (props.environment === environment) capacity.value = data;
  }).catch(() => {});
}, { immediate: true });
function refreshVisibleBinding() {
  if (!props.active || document.hidden) return;
  void loadCards();
  if (!bindingDialog.value) void listBindings();
}
const bindingTimer = setInterval(() => {
  if (!document.hidden && props.active) { void loadCards(false); if (!bindingDialog.value) void listBindings(); }
}, 8000);
document.addEventListener('visibilitychange', refreshVisibleBinding);
window.addEventListener('online', refreshVisibleBinding);
async function rulesOpening() {
  const environment = props.environment;
  try {
    const result = await props.request(scoped('/sessions', environment));
    if (environment === props.environment) sessions.value = result.sessions;
  } catch { /* Rules for the environment are still available. */ }
}
onBeforeUnmount(() => {
  invalidateAccountReads();
  clearInterval(bindingTimer);
  document.removeEventListener('visibilitychange', refreshVisibleBinding);
  window.removeEventListener('online', refreshVisibleBinding);
  clearCardHighlight();
});
async function readSkill(event: Event) {
  const input = event.target as HTMLInputElement, file = input.files?.[0];
  input.value = '';
  if (!file) return;
  const environment = props.environment;
  skillError.value = '';
  try {
    if (file.name.toLowerCase() !== 'skill.md' || file.size > 64 * 1024) throw new Error('请选择不超过 64 KiB 的 SKILL.md。');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    if (environment === props.environment) skill.value = text;
  } catch (error: any) { if (environment === props.environment) skillError.value = error.message; }
}
async function submitSkill() {
  if (skillBusy.value || !props.environment || !skill.value.trim()) return;
  const environment = props.environment;
  skillBusy.value = true; skillResult.value = skillError.value = '';
  try {
    const result = await props.request(scoped('/codex/skills', environment), 'POST', { text: skill.value });
    if (environment !== props.environment) return;
    skillResult.value = '已安装 ' + result.name + '。' + result.reason;
    skill.value = '';
  } catch (error: any) { if (environment === props.environment && !cancelled(error)) skillError.value = error.message; }
  finally { skillBusy.value = false; }
}
async function signOutCodex(account?: CodexBinding) {
  if (logoutBusy.value || !props.environment) return;
  const environment = props.environment;
  logoutBusy.value = true; logoutError.value = logoutResult.value = '';
  try {
    if (!props.totpEnabled) {
      try { await ElMessageBox.confirm('请先绑定两步验证密钥，再解绑 Codex 账号。', '需要两步验证', { confirmButtonText: '去绑定', cancelButtonText: '取消' }); }
      catch { return; }
      await startTotpBinding();
      return;
    }
    let totp: string;
    try {
      totp = (await ElMessageBox.prompt('输入当前 6 位动态验证码，确认解绑此运行环境的 Codex 账号。', '解绑 Codex 账号', {
        confirmButtonText: '验证并解绑', cancelButtonText: '取消', inputPattern: /^\d{6}$/, inputErrorMessage: '请输入 6 位动态验证码',
      })).value;
    } catch { return; }
    if (environment !== props.environment) return;
    if (account) {
      await props.request(scoped('/codex/bindings/unbind', environment), 'POST', { totp, id: account.id, generation: boundCodex.value?.generation });
      if (environment === props.environment) {
        logoutResult.value = '已解绑此 OpenAI 账号。';
        if (boundCodex.value?.current === account.id) await bindingChanged();
        else await listBindings();
      }
      return;
    }
    await props.request(scoped('/codex/logout', environment), 'POST', { totp });
    clearQuota();
    emit('codexLogout', environment);
    if (environment === props.environment) {
      invalidateAccountReads(); signedIn.value = false;
      logoutResult.value = '已解绑 Codex。返回工作台后可登录另一个 OpenAI 账号。';
    }
  } catch (error: any) { if (environment === props.environment && !cancelled(error)) logoutError.value = error.message; }
  finally { logoutBusy.value = false; }
}
async function consume(card: Card) {
  if (!card.id || using.value || loading.value) return;
  const environment = props.environment, operation = epoch;
  using.value = true; resetError.value = ''; quotaResult.value = '';
  try {
    try {
      await ElMessageBox.confirm('是否使用「' + (card.title || '额度重置卡') + '」重置当前运行环境的额度？', '确认使用重置卡', { confirmButtonText: '继续', cancelButtonText: '取消' });
      if (operation !== epoch) return;
      await ElMessageBox.confirm('使用后将扣除这张重置卡。请再次确认。', '再次确认', { type: 'warning', confirmButtonText: '确认使用', cancelButtonText: '取消', distinguishCancelAndClose: true });
    } catch { return; }
    if (operation !== epoch) return;
    const key = environment + ':' + card.id;
    const idempotencyKey = attempts.get(key) ?? crypto.randomUUID();
    attempts.set(key, idempotencyKey);
    const result = await props.request(scoped('/quota/reset-card', environment), 'POST', { creditId: card.id, idempotencyKey });
    if (operation !== epoch) return;
    attempts.delete(key);
    await loadCards();
    if (props.environment === environment) quotaResult.value = ({
      reset: '重置成功，额度已刷新。', alreadyRedeemed: '此前的使用请求已成功，额度已刷新。',
      nothingToReset: '当前没有可重置的额度。', noCredit: '该账号没有可使用的重置卡。',
    } as Record<string, string>)[result.outcome] ?? '未能确认结果，请刷新核对。';
  } catch (error: any) { if (operation === epoch && !cancelled(error)) resetError.value = error.message; }
  finally { using.value = false; }
}
async function submitPassword() {
  if (saving.value) return;
  passwordError.value = ''; passwordResult.value = '';
  if (password.value !== repeat.value) { passwordError.value = '两次新密码不一致。'; return; }
  saving.value = true;
  try {
    const result = await props.request('/account/password', 'POST', { oldPassword: oldPassword.value, password: password.value, repeat: repeat.value });
    emit('identity', result);
    oldPassword.value = password.value = repeat.value = '';
    passwordResult.value = '密码已修改。其他登录会话需要使用新密码重新登录。';
  } catch (error: any) { if (!cancelled(error)) passwordError.value = error.message; }
  finally { saving.value = false; }
}
</script>

<template>
  <div ref="settingsOverlay" class="settings-overlay" role="dialog" aria-modal="true" aria-label="设置" @keydown.esc.self="emit('close')">
  <section class="client-settings">
    <header class="panel-heading"><h1>设置</h1><el-button ref="closeButton" @click="emit('close')">返回工作台</el-button></header>
    <el-alert v-if="logoutResult" :title="logoutResult" type="success" :closable="false" />
    <section class="settings-card">
      <h2 id="client-theme-heading">主题风格</h2>
      <el-radio-group v-model="theme" aria-labelledby="client-theme-heading">
        <el-radio-button v-for="choice in clientThemes" :key="choice.value" :value="choice.value">{{ choice.label }}</el-radio-button>
      </el-radio-group>
    </section>
    <section v-if="environment" class="settings-card">
      <div class="panel-heading"><h2>Codex 账号</h2><el-button :disabled="!boundCodex || boundCodex.unmanaged || bindingBusy" @click="startBinding()">绑定新账号</el-button></div>
      <p v-if="boundCodex?.unmanaged">当前认证无法识别为独立文件账号。</p>
      <div v-for="account in boundCodex?.accounts" :key="account.id" class="settings-row codex-binding-row">
        <span>{{ account.email || account.name || 'OpenAI 账号' }}<small>{{ [account.email ? account.name : '', account.plan, boundCodex?.current === account.id ? signedIn ? '当前使用' : '当前账号 · 登录不可用' : '已绑定'].filter(Boolean).join(' · ') }}</small></span>
        <span class="codex-binding-actions">
          <el-button v-if="boundCodex?.current !== account.id" :disabled="bindingBusy || using" @click="switchBinding(account)">切换使用</el-button>
          <el-button :disabled="bindingBusy" @click="startBinding(account.id)">重新登录</el-button>
          <el-button type="danger" plain :disabled="logoutBusy || bindingBusy" @click="signOutCodex(account)">解绑</el-button>
        </span>
        <ComposerGlow :active="bindingBusy && switching?.id === account.id" :cycle="1150" :fade-out="0" />
      </div>
      <el-dialog :model-value="!!bindingDialog" append-to-body title="绑定 OpenAI 账号" @close="closeBinding">
        <CodexSignIn v-if="bindingDialog" :request="stagedRequest" active manage @ready="$event && bindingChanged()" />
      </el-dialog>
      <el-alert v-if="logoutError || bindingReadError" :title="logoutError || bindingReadError" type="error" :closable="false" />
      <p v-if="currentBinding || identity" class="codex-binding-current">当前使用：{{ currentBinding?.email || currentBinding?.name || identity?.email || identity?.name || (identity?.type === 'apiKey' ? 'API Key' : 'OpenAI 账号') }}</p>
    </section>
    <section v-if="signedIn || environment" class="settings-card">
      <div class="panel-heading">
        <h2>Codex 额度</h2>
        <el-button v-if="environment" text :aria-busy="loading" :disabled="bindingBusy || using" @click="loadCards(true, true)">刷新额度</el-button>
      </div>
      <div v-if="loading || bindingBusy" class="quota-loading" role="status">
        <span aria-hidden="true"></span>正在刷新 Codex 额度…
      </div>
      <template v-else>
        <el-alert v-if="quotaError" :title="quotaError" type="error" :closable="false" show-icon />
        <QuotaWindows v-if="signedIn && (quota || !quotaError)" :windows="quota?.windows" />
      </template>
      <DailyQuotaMeter v-if="!loading && !bindingBusy && typeof quota?.dailyQuota?.limit === 'number'"
        :daily-quota="quota.dailyQuota" :active="active" />
      <CodexUsagePanel v-if="environment" :environment="environment" :active="active" :request="request" />
    </section>
    <section v-if="signedIn" class="settings-card">
      <div class="panel-heading"><h2>额度重置卡<span v-if="cards"> · {{ cards.count }} 张</span></h2><el-button v-if="environment" text :loading="loading" :disabled="using" @click="loadCards()">刷新</el-button></div>
      <p v-if="!environment">绑定运行环境后可查看重置卡。</p>
      <p v-else-if="!loading && !cards && !quotaError">当前账号未返回重置卡信息。</p>
      <p v-else-if="cards?.count === 0">没有尚未使用的重置卡。</p>
      <div v-for="(card, i) in cards?.cards || []" :key="card.id ?? i" class="settings-row">
        <span><strong>{{ card.title || '额度重置卡' }}</strong><small>{{ card.expiresAt == null ? '无使用期限' : '最迟使用 ' + displayTime(card.expiresAt * 1000) }}</small></span>
        <el-button :disabled="!card.id || using || loading" @click="consume(card)">使用</el-button>
      </div>
      <p v-if="cards && cards.count > (cards.cards?.length || 0)">OpenAI 仅返回了部分卡片明细。</p>
      <el-alert v-if="resetError || quotaResult" :title="resetError || quotaResult" :type="resetError ? 'error' : 'info'" :closable="false" show-icon />
    </section>
    <section class="settings-card">
      <h2>提示词与规则</h2>
      <div class="milk-actions">
        <PromptLibrary :request="request" :active="active" fullscreen />
        <RuleLibrary v-if="environment" :environment="environment" :sessions="sessions" session="" label="规则" :request="ruleRequest" @opened="rulesOpening" />
        <el-button v-else disabled title="绑定运行环境后可管理规则">规则</el-button>
      </div>
    </section>
    <section v-if="environment" class="settings-card">
        <div class="installed-skill-heading"><h2>安装技能</h2><el-button @click="loadSkills">已安装的技能</el-button></div>
      <p>选择 SKILL.md 或粘贴正文。当前运行环境的 Codex 会先检查风险。</p>
      <el-form label-position="top" @submit.prevent="submitSkill">
        <label>选择 SKILL.md <input type="file" accept=".md,text/markdown" :disabled="skillBusy" @change="readSkill"></label>
        <el-form-item label="技能内容"><el-input v-model="skill" type="textarea" :rows="6" :disabled="skillBusy" /></el-form-item>
        <el-alert v-if="skillResult || skillError" :title="skillError || skillResult" :type="skillError ? 'error' : 'success'" :closable="false" />
        <el-button type="primary" native-type="submit" :disabled="!skill.trim()" :loading="skillBusy">{{ skillBusy ? '正在检查技能' : '检查并安装' }}</el-button>
      </el-form>
        <el-dialog v-if="skillListOpen" v-model="skillListOpen" fullscreen append-to-body title="已安装的技能">
          <div v-loading="skillListBusy" class="installed-skill-list">
            <el-alert v-if="skillListError" :title="skillListError" type="error" />
            <el-button v-if="skillListError" text @click="loadSkills">重试</el-button>
            <template v-if="skillList">
              <h3>自行安装的技能</h3>
              <el-empty v-if="!skillList.user.length" description="暂无自行安装的技能" :image-size="48" />
              <div v-for="entry in skillList.user" :key="entry.name" class="installed-skill-row">
                <span>{{ entry.name }}</span><el-button v-if="entry.removable" text type="danger" :disabled="skillListBusy" @click="removeSkill(entry.name)">卸载</el-button>
              </div>
              <h3>系统保留的技能</h3>
              <el-empty v-if="!skillList.system.length" description="当前环境未发现系统保留技能" :image-size="48" />
              <div v-for="entry in skillList.system" :key="entry.name" class="installed-skill-row">{{ entry.name }}</div>
            </template>
          </div>
        </el-dialog>
      </section>
    <section class="settings-card">
      <h2>修改客户密码</h2>
      <el-form label-position="top" @submit.prevent="submitPassword">
        <el-form-item label="旧密码"><el-input v-model="oldPassword" type="password" autocomplete="current-password" required /></el-form-item>
        <el-form-item label="新密码"><el-input v-model="password" type="password" autocomplete="new-password" required placeholder="至少 9 个字符，包含字母和数字" /></el-form-item>
        <el-form-item label="重复新密码"><el-input v-model="repeat" type="password" autocomplete="new-password" required /></el-form-item>
        <el-alert v-if="passwordError || passwordResult" :title="passwordError || passwordResult" :type="passwordError ? 'error' : 'success'" :closable="false" show-icon />
        <el-button type="primary" native-type="submit" :loading="saving">提交</el-button>
      </el-form>
    </section>
    <section ref="totpCard" class="settings-card">
      <h2>登录验证</h2>
      <ClientTotp ref="totpForm" :request="request" :enabled="totpEnabled" :count="totpCount" @bound="emit('identity', $event)" />
    </section>
    <section id="storage-management" ref="storageCard" class="settings-card billing-card">
      <ComposerGlow :active="highlightedCard === 'storage'" :cycle="1150" />
      <div class="panel-heading"><h2>网盘管理</h2>
        <el-popover trigger="click" placement="bottom-end" :width="250" content="服务器资源有限，扩容需要每月负担更多升级成本。此处一次性扩容定价合理。">
          <template #reference><el-button text circle aria-label="网盘扩容费用说明">ⓘ</el-button></template>
        </el-popover>
      </div>
      <p v-if="capacity">当前环境已用 {{ formatMB(capacity.used) }} / 总容量 {{ formatMB(capacity.total) }}</p>
      <p v-else-if="milkWallet">当前环境已用容量暂不可用 / 总容量 {{ formatMB(milkWallet.quota) }}</p>
      <div v-if="milkWallet?.options?.length" class="storage-options">
        <el-button v-for="option in milkWallet.options" :key="option.bytes" :disabled="expanding || !environment" @click="expandStorage(option)">扩容至 {{ option.bytes / gibibyte }} GB · {{ option.amount }}g</el-button>
      </div>
      <el-alert v-if="milkError" :title="milkError" type="error" />
    </section>
    <details class="settings-card slot-settings">
      <summary><h2>并行任务槽位</h2></summary>
      <div class="slot-settings-content"><TaskSlotSummary :value="taskSlots" /></div>
    </details>
    <section class="settings-card">
      <h2>运行环境槽位管理</h2>
      <RuntimeSlotManagement ref="runtimeManagement" :request="request" endpoint="/account/runtime-slots" allow-application @changed="emit('environments')" />
    </section>
    <MilkHistory v-model="milkHistoryOpen" fullscreen :request="request" @wallet="emit('wallet', $event)" />
    <section id="milk-jar" ref="milkCard" class="settings-card billing-card">
      <ComposerGlow :active="highlightedCard === 'milk'" :cycle="1150" :fade-out="0" />
      <h2>奶粉罐</h2>
      <div class="milk-actions">
        <el-button @click="openPlans">月费套餐</el-button>
        <ClientRecharge :request="request" />
        <MyRechargeTickets :request="request" />
        <el-button @click="milkHistoryOpen = true">奶粉流水</el-button>
        <el-button @click="rulesOpen = true">计费规则</el-button>
      </div>
      <div v-if="rewards.length" class="reward-list">
        <strong>今日活跃奖励</strong>
        <span v-for="reward in rewards" :key="reward.startHour">{{ rewardHour(reward.startHour) }}–{{ rewardHour(reward.endHour) }} · {{ reward.earned ? '已到账' : '待获得' }} {{ reward.amount }}g</span>
        <small>每段首次成功发送消息或完成有效文件传输时发放。</small>
      </div>
    </section>
    <el-dialog v-model="rulesOpen" append-to-body align-center title="计费规则" width="min(760px, 94vw)">
      <article class="milk-rule-document" v-html="billingRules"></article>
    </el-dialog>
    <el-dialog v-model="plansOpen" append-to-body align-center title="月费套餐" width="min(830px, 94vw)">
      <el-alert v-if="plansError" :title="plansError" type="error" />
      <el-table :data="plans" empty-text="暂无已安排的月费套餐">
        <el-table-column label="套餐"><template #default="{ row }">{{ row.tier }} 元/月</template></el-table-column>
        <el-table-column label="生效时间" min-width="140"><template #default="{ row }">{{ displayTime(row.starts) }}</template></el-table-column>
        <el-table-column label="到期时间" min-width="140"><template #default="{ row }">{{ displayTime(row.ends) }}</template></el-table-column>
        <el-table-column label="奶粉到账"><template #default="{ row }">{{ row.released ? '已到账' : '待发放' }} {{ row.milk }}g</template></el-table-column>
      </el-table>
    </el-dialog>
    <section class="settings-card settings-download">
      <img src="/favicon.png" width="44" height="44" alt="">
      <div><h2>桌面客户端下载</h2><p>Windows · 本地与服务器文件传输</p></div>
      <a href="/desktop-download" target="_blank" rel="noopener noreferrer">Codex 托儿所 ↗</a>
    </section>
  </section>
  </div>
</template>

<style scoped>
.quota-loading {
  min-height: 148px;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 14px;
  font-weight: 600;
  color: var(--el-color-primary);
  background: var(--app-subtle);
  border-radius: 12px;
}
.quota-loading span {
  width: 46px;
  height: 46px;
  border: 4px solid var(--app-line);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: quota-spin .85s linear infinite;
}
@keyframes quota-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .quota-loading span { animation: none; } }
.installed-skill-heading,.installed-skill-row { display:flex; justify-content:space-between; align-items:center; gap:12px; }
.installed-skill-list { min-height:150px; max-width:920px; margin:auto; }
.installed-skill-row { padding:12px 0; border-bottom:1px solid var(--el-border-color-lighter); overflow-wrap:anywhere; }
.client-settings { max-width: 760px; margin: 0 auto; padding: calc(var(--settings-heading-height) + 12px) 16px 32px; }
.settings-overlay { --settings-heading-height: 62px; position: fixed; inset: var(--app-header-height) 0 0; z-index: 50; overflow: auto; overscroll-behavior: contain; scroll-padding-top: var(--settings-heading-height); background: var(--app-bg, #f4f6fb); }
.client-settings > .panel-heading { position: fixed; top: var(--app-header-height); left: 50%; transform: translateX(-50%); z-index: 2; width: min(100%, 760px); box-sizing: border-box; height: var(--settings-heading-height); margin: 0; padding: 0 16px; background: var(--app-bg, #f4f6fb); border-bottom: 1px solid var(--app-line); }
.client-settings h1 { font-size: 24px; margin: 0; }
.settings-card { margin: 12px 0; padding: 16px; border: 1px solid var(--app-line); border-radius: 8px; background: var(--app-surface); }
.billing-card { position: relative; }
.storage-options { display: flex; flex-wrap: wrap; gap: 8px 12px; }
.storage-options :deep(.el-button) { margin: 0; }
.slot-settings summary { cursor: pointer; }
.slot-settings summary h2 { display: inline; margin-inline-start: 4px; }
.slot-settings-content { color: var(--app-muted); font-size: .88rem; margin-block-start: 8px; }
.slot-settings-content :deep(h3) { font-size: 1em; color: inherit; }
.milk-actions, .reward-list { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.milk-actions :deep(.el-button) { margin: 0; }
.reward-list { margin-block-start: 14px; color: var(--app-muted); font-size: 13px; gap: 8px 12px; }
.milk-rule-document { max-height: 65dvh; overflow: auto; padding-inline-end: 12px; line-height: 1.7; }
.milk-rule-document :deep(table) { border-collapse: collapse; margin-block: 12px; width: 100%; }
.milk-rule-document :deep(th), .milk-rule-document :deep(td) { border: 1px solid var(--app-line); padding: 6px 10px; text-align: start; }
.settings-card h2 { font-size: 16px; margin: 0 0 10px; }
.settings-card .el-alert { margin: 8px 0; }
.settings-row { display: flex; align-items: center; justify-content: space-between; padding: 8px 0; border-top: 1px solid var(--app-line); }
.settings-row small { display: block; margin-top: 4px; }
.codex-binding-row { position: relative; gap: 8px 12px; padding-inline: 8px; border-radius: 9px; }
.codex-binding-row > span:first-child { min-width: 0; overflow-wrap: anywhere; }
.codex-binding-actions { display: flex; flex: none; flex-wrap: wrap; gap: 8px; }
.codex-binding-actions :deep(.el-button) { margin: 0; }
.codex-binding-current { margin: 8px 0 0; padding: 10px 0 0; border-top: 1px solid var(--app-line); text-align: center; overflow-wrap: anywhere; }
@media (max-width: 600px) {
  .codex-binding-row { display: grid; grid-template-columns: minmax(0, 1fr); }
  .codex-binding-actions { justify-content: end; }
  .codex-binding-actions :deep(.el-button) { padding-inline: 9px; }
}
.settings-download { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.settings-download h2, .settings-download p { margin: 0; }
.settings-download p { margin-top: 4px; font-size: 13px; color: var(--app-muted); }
.settings-download a { margin-left: auto; padding: 8px 12px; border-radius: 8px; background: #e8f0ff; color: #0952aa; text-decoration: none; }
</style>
