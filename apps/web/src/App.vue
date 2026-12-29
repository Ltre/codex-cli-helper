<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { ElNotification } from 'element-plus';
import AdminConsole from './AdminConsole.vue';
import ClientWorkspace from './ClientWorkspace.vue';
import LoggedInDevices from './LoggedInDevices.vue';
import WebUpdate from './WebUpdate.vue';
import ClientSettings from './ClientSettings.vue';
import CustomerLogin from './CustomerLogin.vue';
import DesktopDownload from './DesktopDownload.vue';
import FileReferencePage from './FileReferencePage.vue';
import { cancelled, remember, remembered, retryAdminRead, sessionAborted } from './browser-state';
import QRCode from 'qrcode';
import { totpUriWithName } from './totp-label';
import { clearMediaCache, pruneMediaCache } from './media-cache';
import MilkHistory from './MilkHistory.vue';
import { clientThemes, defaultClientTheme } from './theme/client-themes';
import saverOne from '../../../prompt/resource/托儿索/1.svg?url';
import saverTwo from '../../../prompt/resource/托儿索/2.svg?url';
import saverThree from '../../../prompt/resource/托儿索/3.svg?url';
import saverFour from '../../../prompt/resource/托儿索/4.svg?url';
const screensavers = [saverOne, saverTwo, saverThree, saverFour];
const screensaver = ref('');
let blankClicks = 0, lastBlankClick = 0;
function headerClick(event: MouseEvent) {
  if (surface.value !== 'client' || !screensavers.length || event.target !== event.currentTarget || event.button !== 0) {
    blankClicks = 0;
    return;
  }
  const now = performance.now();
  blankClicks = now - lastBlankClick <= 440 ? blankClicks + 1 : 1;
  lastBlankClick = now;
  if (blankClicks === 5) {
    screensaver.value = screensavers[Math.floor(Math.random() * screensavers.length)];
    blankClicks = 0;
  }
}
const account = ref<any>(), csrf = ref(''), error = ref(''), busy = ref(false), bootstrap = ref(false);
const devicesOpen = ref(false);
const username = ref(''), password = ref('');
const loginChallenge = ref(''), loginCode = ref(''), loginCodeError = ref('');
const desktopPage = typeof window !== 'undefined' && window.location.pathname === '/desktop-download';
const referencePage = typeof window !== 'undefined' && window.location.pathname === '/file-reference';
const supportPage = typeof window !== 'undefined' && /^\/support\/?$/.test(window.location.pathname);
let supportToken = supportPage ? window.location.hash.slice(1) : '';
if (supportPage) window.history.replaceState(null, '', '/');
const separatePage = desktopPage || referencePage;
const settings = ref(false), signingOut = ref(false);
const WorkflowWorkbench = defineAsyncComponent(() => import('./workflow/WorkflowWorkbench.vue'));
const workflowOpen = ref(typeof window !== 'undefined' && /^\/workflow\/?$/.test(window.location.pathname));
const workflowVisited = ref(workflowOpen.value);
const workbench = ref<InstanceType<typeof ClientWorkspace>>();
function setWorkflow(open: boolean) {
  workflowOpen.value = open;
  if (open) { settings.value = false; workflowVisited.value = true; }
  history.replaceState(history.state, '', (open ? '/workflow' : '/') + location.search + location.hash);
}
async function openWorkflowTarget(environment: string, target: string, type: 'session' | 'directory') {
  if (!environments.value.some(item => item.id === environment)) {
    error.value = '此工作流的运行环境当前不可用';
    setWorkflow(false);
    return;
  }
  selectEnvironment(environment);
  setWorkflow(false);
  await nextTick();
  if (activeEnvironment.value !== environment) return;
  if (type === 'session') await workbench.value?.openSession(target);
  else workbench.value?.openUploadDirectory(target);
}
const settingsPanel = ref<InstanceType<typeof ClientSettings>>();
const walletOpen = ref(false);
type BillingGuide = 'storage' | 'milk';
const billingGuide = ref<BillingGuide>('storage'), billingGuideOpen = ref(false), quietBillingGuide = ref(false);
const totpReminder = ref(false), snoozeTotp = ref(false), savingReminder = ref(false), reminderError = ref('');
let reminderNext = 0, reminderFlight: number | undefined;
const guideDismissals = new Map<string, string | number>();
let balanceTimer: ReturnType<typeof setTimeout> | undefined;
type WalletSnapshot = { balance: number; frozen: number; available: number };
const walletSnapshot = ref<WalletSnapshot>();
let walletRevision = 0, walletPreviewRead: number | undefined;
function applyWallet(value: { balance: number; frozen?: number; available?: number }) {
  if (!account.value || account.value.admin || !Number.isFinite(value.balance)) return;
  ++walletRevision;
  account.value.milk = value.balance;
  if (typeof value.available === 'number' && Number.isFinite(value.available)) {
    walletSnapshot.value = { balance: value.balance, available: value.available, frozen: value.frozen ?? (value.balance - value.available) };
  } else if (walletSnapshot.value?.balance !== value.balance) {
    walletSnapshot.value = undefined;
  }
}
async function loadWalletPreview() {
  const epoch = identityEpoch;
  if (!account.value?.enabled || account.value.admin || signingOut.value || walletPreviewRead === epoch) return;
  const revision = walletRevision;
  walletPreviewRead = epoch;
  try {
    const snapshot = await api('/account/balance', 'GET', undefined, AbortSignal.timeout(8000));
    if (epoch === identityEpoch && revision === walletRevision) applyWallet(snapshot);
  } catch { /* The next hover or live update can refresh the preview. */ }
  finally { if (walletPreviewRead === epoch) walletPreviewRead = undefined; }
}
function openWallet() { walletOpen.value = true; }
async function openMilkJar() {
  walletOpen.value = false;
  await openBillingCard('milk');
}
async function openBillingCard(guide: BillingGuide) {
  if (separatePage || !account.value?.enabled || account.value.admin) return;
  settings.value = true;
  await nextTick();
  await settingsPanel.value?.focusBillingCard(guide);
}
function billingGuideKey(guide: BillingGuide) { return guide + '-guide:' + account.value.id + ':' + account.value.username; }
function singaporeDate() { return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10); }
function offerBillingGuide(guide: BillingGuide) {
  if (billingGuideOpen.value || separatePage || !account.value?.enabled || account.value.admin || signingOut.value) return;
  const key = billingGuideKey(guide);
  const dismissals = [guideDismissals.get(key), remembered<string | number>(key, '')];
  if (dismissals.some(dismissal => guide === 'storage' ? dismissal === singaporeDate() : Number(dismissal) > Date.now())) return;
  billingGuide.value = guide;
  quietBillingGuide.value = false;
  billingGuideOpen.value = true;
}
async function closeBillingGuide(proceed: boolean) {
  const guide = billingGuide.value;
  if (quietBillingGuide.value && account.value) {
    const key = billingGuideKey(guide), dismissal = guide === 'storage' ? singaporeDate() : Date.now() + 7 * 86400_000;
    remember(key, dismissal);
    guideDismissals.set(key, dismissal);
  }
  billingGuideOpen.value = false;
  if (proceed) await openBillingCard(guide);
}
function refreshBalance() {
  clearTimeout(balanceTimer);
  balanceTimer = setTimeout(() => { void api('/account/balance').then(applyWallet).catch(() => {}); }, 200);
}
const codexAuthRevision = ref<Record<string, number>>({});
function codexLoggedOut(environment: string) {
  codexAuthRevision.value[environment] = (codexAuthRevision.value[environment] ?? 0) + 1;
}
function brandHome(event: MouseEvent) {
  if (!settings.value && !workflowOpen.value || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (workflowOpen.value) setWorkflow(false);
  settings.value = false;
}
let identityEpoch = 0, statusTimer: ReturnType<typeof setInterval>;
let identityChannel: BroadcastChannel | undefined;
let nextMediaSweep = 0;
const surface = ref<'client' | 'admin'>(), initializing = ref(true), enrollmentAllowed = ref(false), totp = ref(''), totpSecret = ref(''), totpUri = ref('');
const savedTheme = remembered<string>('client-theme', defaultClientTheme);
const clientTheme = ref(clientThemes.find(theme => theme.value === savedTheme)?.value ?? defaultClientTheme);
watch([surface, clientTheme], ([target, choice]) => {
  if (target === 'client' && choice !== 'classic') document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
}, { flush: 'sync' });
watch(clientTheme, choice => remember('client-theme', choice));
watch(surface, (current, _previous, onCleanup) => {
  if (current !== 'client') return;
  const root = document.documentElement;
  const preventPinch = (event: Event) => {
    if (event.cancelable && window.matchMedia('(any-pointer: coarse)').matches) event.preventDefault();
  };
  const preventMultiTouchMove = (event: TouchEvent) => {
    if (event.touches.length > 1) preventPinch(event);
  };
  root.classList.add('client-touch-surface');
  document.addEventListener('touchmove', preventMultiTouchMove, { capture: true, passive: false });
  document.addEventListener('gesturestart', preventPinch, { capture: true, passive: false });
  document.addEventListener('gesturechange', preventPinch, { capture: true, passive: false });
  onCleanup(() => {
    root.classList.remove('client-touch-surface');
    document.removeEventListener('touchmove', preventMultiTouchMove, true);
    document.removeEventListener('gesturestart', preventPinch, true);
    document.removeEventListener('gesturechange', preventPinch, true);
  });
});
const totpQr = ref(''), totpName = ref('Codex Web'), totpAccountName = ref('管理员'), totpNameError = ref('');
let qrVersion = 0;
watch([totpUri, totpName, totpAccountName], async ([uri, name, accountName]) => {
  const version = ++qrVersion;
  totpQr.value = ''; totpNameError.value = '';
  if (!uri) return;
  try {
    const image = await QRCode.toDataURL(totpUriWithName(uri, name, accountName), { width: 280, margin: 4, errorCorrectionLevel: 'M' });
    if (version === qrVersion) totpQr.value = image;
  } catch (e: any) { if (version === qrVersion) totpNameError.value = e.message || '二维码生成失败'; }
});
async function api(url: string, method = 'GET', body?: any, signal?: AbortSignal, prefix = '/api') {
  const epoch = identityEpoch;
  const blocked = () => signingOut.value && url !== '/logout' && url !== '/me';
  if (blocked()) throw sessionAborted();
  const adminRead = method === 'GET' && /^\/admin\/(?:accounts|workers|linux-users|audit|client-activity|milk|system|tasks|recharge-tickets)(?:\?|$)/.test(url);
  if (adminRead) {
    const limit = AbortSignal.timeout(12_000);
    signal = signal ? AbortSignal.any([signal, limit]) : limit;
  }
  const send = () => {
    if (epoch !== identityEpoch || blocked()) throw sessionAborted();
    return fetch(prefix + url, { method, signal, cache: 'no-store', credentials: 'same-origin', headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), 'x-csrf-token': csrf.value }, body: body === undefined ? undefined : JSON.stringify(body) });
  };
  const response = await (adminRead && signal ? retryAdminRead(send, signal) : send());
  const value = await response.json().catch(error => {
    if (cancelled(error) || response.ok) throw error;
    return { error: response.status >= 500 ? '服务暂不可用，请稍后重试' : '请求未完成' };
  });
  if (epoch !== identityEpoch || blocked()) throw sessionAborted();
  if (!response.ok) {
    if (value.code === 'STORAGE_QUOTA') offerBillingGuide('storage');
    if (value.code === 'WEB_IDENTITY_CHANGED' && url !== '/logout') {
      void refreshEnvironments().catch(() => {});
      throw sessionAborted();
    }
    if (response.status === 401 && account.value && url !== '/login' && url !== '/logout' &&
        ['WEB_SESSION_EXPIRED', 'WEB_SESSION_MISSING'].includes(value.code)) {
      const state = await confirmExpiredSession();
      if (epoch !== identityEpoch || signingOut.value) throw sessionAborted();
      if (state === 'expired' || state === 'missing') { clearAccount(); throw sessionAborted(); }
    }
    if (value.code === 'ACCOUNT_UNAVAILABLE' && account.value && !account.value.admin) {
      account.value = { ...account.value, enabled: false, reason: value.error, environments: [] };
      settings.value = false;
      throw sessionAborted();
    }
    throw Object.assign(new Error(value.error || '请求失败'), { status: response.status, code: value.code });
  }
  if (account.value && !account.value.admin && method !== 'GET' && !['/login', '/logout', '/account/totp-reminder'].includes(url)) {
    if (typeof value.balance === 'number') applyWallet(value);
    else refreshBalance();
  }
  return value;
}
function workflowRequest(path: string, method = 'GET', body?: unknown, signal?: AbortSignal) {
  return api(path, method, body, signal, '/workflow/api');
}
type SessionProbe = 'missing' | 'expired' | 'uncertain';
let expiryCheck: Promise<SessionProbe> | undefined;
async function probeSession(): Promise<SessionProbe> {
  const probe = crypto.randomUUID();
  const response = await fetch('/api/me', { credentials: 'same-origin', cache: 'no-store',
    headers: { 'x-web-session-probe': probe }, signal: AbortSignal.timeout(4000) });
  if (response.status !== 401 || response.headers.get('x-web-session-probe') !== probe) return 'uncertain';
  const { code } = await response.json();
  return code === 'WEB_SESSION_EXPIRED' ? 'expired' : code === 'WEB_SESSION_MISSING' ? 'missing' : 'uncertain';
}
function confirmExpiredSession() {
  return expiryCheck ??= (async (): Promise<SessionProbe> => {
    const initial = await probeSession();
    return initial !== 'uncertain' && initial === await probeSession() ? initial : 'uncertain';
  })().catch(() => 'uncertain' as const).finally(() => { expiryCheck = undefined; });
}
async function run(action: () => Promise<any>) { error.value = ''; try { return await action(); } catch (e: any) { if (cancelled(e)) return; error.value = e.message || '操作失败'; ElNotification({ title: '操作未完成', message: error.value, type: 'error', position: 'bottom-right', duration: 10000 }); } }
function acceptIdentity(result: any) {
  const changedAccount = account.value?.id !== result.account.id;
  const previous = account.value?.id ?? tabAccount();
  const switched = previous !== undefined && previous !== result.account.id && !result.account.admin;
  if (changedAccount || csrf.value !== result.csrf) identityEpoch++;
  if (switched) {
    clearEnvironmentBinding(previous);
    error.value = '';
    devicesOpen.value = false;
    screensaver.value = '';
    clearTimeout(balanceTimer);
  }
  if (changedAccount) { settings.value = false; walletOpen.value = billingGuideOpen.value = totpReminder.value = false; }
  if (changedAccount || walletSnapshot.value?.balance !== result.account.milk) { walletSnapshot.value = undefined; ++walletRevision; }
  account.value = result.account; csrf.value = result.csrf;
  if (switched && !separatePage) environmentState(environments.value[0]?.id ?? '', true);
  if (changedAccount && !account.value.admin) void pruneMediaCache(account.value.id).catch(() => {});
  if (!account.value.admin) remember('last-web-account', account.value.username);
}
async function checkTotpReminder() {
  const epoch = identityEpoch;
  if (initializing.value || separatePage || document.hidden || signingOut.value || !account.value?.enabled || account.value.admin ||
      account.value.totpEnabled !== false || reminderFlight === epoch || totpReminder.value || Date.now() < reminderNext) return;
  reminderFlight = epoch;
  try {
    const reminder = await api('/account/totp-reminder', 'POST', {});
    if (epoch !== identityEpoch || account.value?.totpEnabled) return;
    reminderNext = reminder.nextAt ?? Date.now() + 60_000;
    if (reminder.due) { snoozeTotp.value = false; reminderError.value = ''; totpReminder.value = true; }
  } catch { /* Refresh the reminder after the connection recovers. */ }
  finally { if (reminderFlight === epoch) reminderFlight = undefined; }
}
async function dismissTotpReminder(bind: boolean) {
  if (savingReminder.value) return;
  const epoch = identityEpoch;
  const choice = snoozeTotp.value ? { snooze: true } : !bind ? { later: reminderNext } : undefined;
  if (choice) {
    savingReminder.value = true; reminderError.value = '';
    try { reminderNext = (await api('/account/totp-reminder', 'POST', choice)).nextAt ?? 0; }
    catch (reason: any) { if (!cancelled(reason)) reminderError.value = reason.message; return; }
    finally { savingReminder.value = false; }
  }
  if (epoch !== identityEpoch) return;
  totpReminder.value = false;
  if (!bind || !account.value?.enabled || account.value.totpEnabled) return;
  settings.value = true;
  await nextTick();
  await settingsPanel.value?.startTotpBinding();
}
watch([() => account.value?.id, () => account.value?.totpEnabled, () => account.value?.enabled], () => {
  reminderNext = 0;
  if (!account.value?.enabled || account.value.totpEnabled) totpReminder.value = false;
  void checkTotpReminder();
}, { flush: 'post' });
async function login() {
  if (busy.value) return;
  busy.value = true;
  error.value = loginCodeError.value = '';
  try {
    const r = await api('/login', 'POST', surface.value === 'admin' ? { totp: totp.value }
      : loginChallenge.value ? { challenge: loginChallenge.value, totp: loginCode.value } : { username: username.value, password: password.value });
    if (r.totpRequired) { loginChallenge.value = r.challenge; password.value = ''; return; }
    loginChallenge.value = loginCode.value = '';
    password.value = ''; totp.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; acceptIdentity(r); await start();
    if (!account.value?.admin) identityChannel?.postMessage('changed');
  } catch (reason: any) {
    if (cancelled(reason)) return;
    if (loginChallenge.value && reason.status !== 401) loginCodeError.value = reason.message;
    else { cancelClientTotp(); error.value = reason.message || '登录失败'; }
  } finally { busy.value = false; }
}
function cancelClientTotp() { loginChallenge.value = loginCode.value = loginCodeError.value = ''; }
async function beginTotp() { await run(async () => { const r = await api('/admin/totp/start', 'POST'); account.value = r.account; csrf.value = r.csrf; totpSecret.value = r.secret; totpUri.value = r.uri; }); }
async function confirmTotp() { if (!totpQr.value) return; await run(async () => { const r = await api('/admin/totp/confirm', 'POST', { totp: totp.value }); account.value = r.account; csrf.value = r.csrf; bootstrap.value = false; totp.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; await start(); }); }

const activeEnvironment = ref('');
const environments = computed<{id: string; label: string}[]>(() => account.value?.environments || []);
const availableEnvironment = computed(() => environments.value.some(env => env.id === activeEnvironment.value));
const environmentSelection = computed(() => availableEnvironment.value ? activeEnvironment.value : '');
function hashEnvironment() {
  let hash: string;
  try { hash = decodeURIComponent(location.hash); } catch { return location.hash.startsWith('#[env=') ? ':invalid:' : undefined; }
  if (!hash.startsWith('#[env=')) return undefined;
  return /^#\[env=([a-f0-9]{32})\]$/.exec(hash)?.[1] ?? ':invalid:';
}
function tabAccount() {
  if (surface.value !== 'client' || separatePage) return;
  try {
    const value = sessionStorage.getItem('workbench-account');
    if (value) return Number(value);
  } catch { /* The current account remains available in memory. */ }
}
function clearEnvironmentBinding(id = account.value?.id ?? tabAccount()) {
  if (surface.value !== 'client' || separatePage) return;
  if (hashEnvironment() !== undefined) history.replaceState(history.state, '', location.pathname + location.search);
  try {
    if (id !== undefined) sessionStorage.removeItem('environment:' + id);
    sessionStorage.removeItem('workbench-account');
  } catch { /* Storage may be unavailable. */ }
  activeEnvironment.value = '';
}
function environmentState(id: string, persist: boolean) {
  if (id !== activeEnvironment.value) settings.value = false;
  activeEnvironment.value = id;
  if (!persist || !availableEnvironment.value || !account.value || account.value.admin || separatePage) return;
  const key = 'environment:' + account.value.id;
  try {
    sessionStorage.setItem('workbench-account', String(account.value.id));
    sessionStorage.setItem(key, id);
  } catch { /* The URL still binds the current tab. */ }
  remember(key, id);
  history.replaceState(history.state, '', location.pathname + location.search + '#[env=' + id + ']');
}
function onEnvironmentHash() {
  if (separatePage || !account.value || account.value.admin) return;
  const selected = hashEnvironment();
  if (selected !== undefined) environmentState(selected, true);
  else if (availableEnvironment.value) environmentState(activeEnvironment.value, true);
}
const manageEnvironment = ':manage:';
function selectEnvironment(id: string) {
  if (id === manageEnvironment) {
    void settingsPanel.value?.openRuntimeOverview();
    return;
  }
  if (environments.value.some(item => item.id === id)) environmentState(id, true);
}
async function refreshEnvironments() {
  if (!account.value || account.value.admin || signingOut.value) return;
  const epoch = identityEpoch, previous = account.value.id;
  const result = await api('/me');
  if (epoch !== identityEpoch) return;
  acceptIdentity(result);
  if (!account.value.enabled) settings.value = false;
  if (previous === account.value.id && !activeEnvironment.value) await start();
}
watch(availableEnvironment, available => {
  if (!available && activeEnvironment.value) settings.value = false;
});
async function start() {
  if (account.value?.admin) {
    if (account.value.totpSetupRequired && enrollmentAllowed.value && !totpQr.value) await beginTotp();
    return;
  }
  if (!account.value || separatePage) return;
  const key = 'environment:' + account.value.id;
  let prior: string | null = null;
  try { prior = sessionStorage.getItem(key); } catch { /* URL binding remains available. */ }
  const recent = remembered(key, '');
  const initial = environments.value.find(env => env.id === recent) ?? environments.value[0];
  environmentState(hashEnvironment() ?? (prior || initial?.id || ''), true);
}
async function logout() {
  if (signingOut.value) return;
  signingOut.value = true; identityEpoch++;
  try {
    await run(async () => {
      try {
        try { await api('/logout', 'POST'); }
        catch (reason: any) {
          if (reason.status !== 403 || reason.code !== 'WEB_IDENTITY_CHANGED' || account.value?.admin) throw reason;
          // The cookie may now belong to another tab's login. Only retry logout with the current session's CSRF.
          const current = await api('/me');
          if (current.csrf === csrf.value) throw reason;
          if (typeof current.csrf !== 'string' || !current.csrf) throw reason;
          csrf.value = current.csrf;
          await api('/logout', 'POST');
        }
      } catch (reason: any) { if (reason.status !== 401) throw reason; }
      clearAccount();
      if (surface.value === 'client') identityChannel?.postMessage('changed');
    });
  } finally { signingOut.value = false; }
}
function clearAccount() {
  if (account.value && !account.value.admin) void clearMediaCache(account.value.id);
  clearEnvironmentBinding();
  clearTimeout(balanceTimer); walletOpen.value = billingGuideOpen.value = totpReminder.value = false;
  walletSnapshot.value = undefined;
  error.value = '';
  devicesOpen.value = false;
  screensaver.value = '';
  identityEpoch++;
  account.value = undefined; activeEnvironment.value = ''; csrf.value = ''; settings.value = false;
  totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; totp.value = '';
  if (surface.value === 'client') username.value = remembered('last-web-account', '');
}
async function copy(value: string) { await run(async () => { await navigator.clipboard.writeText(value); }); }
async function initialize() {
  initializing.value = true; error.value = '';
  try {
    const identity = supportPage ? undefined : api('/me').then(value => ({ value }), error => ({ error }));
    const state = await api('/bootstrap');
    if (state.surface !== 'client' && state.surface !== 'admin') throw new Error('无法识别当前入口');
    surface.value = state.surface; enrollmentAllowed.value = state.enrollmentAllowed; bootstrap.value = state.required;
    if (surface.value === 'client') username.value = remembered('last-web-account', '');
    document.title = surface.value === 'client' ? 'Codex 托儿所' : 'Codex 管理后台';
    if (supportPage) {
      const token = supportToken; supportToken = '';
      try {
        if (surface.value !== 'client') throw new Error('请使用 Web 前台域名打开一次性支持链接');
        if (!token) throw new Error('一次性支持链接无效，请重新生成完整链接');
        acceptIdentity(await api('/support/redeem', 'POST', { token }));
        await start();
        return;
      } catch (reason: any) { error.value = reason.message || '支持链接无法使用'; }
    }
    try {
      const result = await identity;
      if (result && 'error' in result) throw result.error;
      acceptIdentity(result ? result.value : await api('/me'));
      await start();
    }
    catch (e: any) {
      if (e.status !== 401) throw e;
      if (surface.value === 'client' && (e.code === 'WEB_SESSION_EXPIRED' || tabAccount() !== undefined)) clearEnvironmentBinding();
      if (surface.value === 'admin' && bootstrap.value && enrollmentAllowed.value) await beginTotp();
    }
  } catch (e: any) { surface.value = undefined; account.value = undefined; csrf.value = ''; error.value = '页面加载失败：' + (e.message || '请重试'); }
  finally { initializing.value = false; void checkTotpReminder(); }
}
onMounted(initialize);
function recheckIdentity() {
  if (!document.hidden && account.value && !account.value.admin && !signingOut.value)
    void refreshEnvironments().catch(() => {});
}
onMounted(() => {
  if (typeof BroadcastChannel !== 'undefined') {
    identityChannel = new BroadcastChannel('codex-web-identity');
    identityChannel.onmessage = () => { void refreshEnvironments().catch(() => {}); };
  }
  document.addEventListener('visibilitychange', recheckIdentity);
  window.addEventListener('pageshow', recheckIdentity);
  window.addEventListener('online', recheckIdentity);
  window.addEventListener('hashchange', onEnvironmentHash);
  window.addEventListener('keydown', closeSettingsOnEscape);
  document.addEventListener('visibilitychange', checkTotpReminder);
  window.addEventListener('online', checkTotpReminder);
  statusTimer = setInterval(() => {
    if (!document.hidden && account.value && !account.value.admin && !signingOut.value) {
      void refreshEnvironments().catch(() => {});
      void checkTotpReminder();
      if (Date.now() >= nextMediaSweep) {
        nextMediaSweep = Date.now() + 30 * 60_000;
        void pruneMediaCache(account.value.id).catch(() => {});
      }
    }
  }, 60_000);
});
function closeSettingsOnEscape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || !settings.value ||
      document.querySelector('.el-overlay:not([style*="display: none"]) [aria-modal="true"], .rules-overlay[aria-modal="true"]')) return;
  settings.value = false;
}
onUnmounted(() => {
  identityChannel?.close();
  document.removeEventListener('visibilitychange', recheckIdentity);
  window.removeEventListener('pageshow', recheckIdentity);
  window.removeEventListener('online', recheckIdentity);
  window.removeEventListener('hashchange', onEnvironmentHash);
  clearInterval(statusTimer); clearTimeout(balanceTimer);
  window.removeEventListener('keydown', closeSettingsOnEscape);
  document.removeEventListener('visibilitychange', checkTotpReminder);
  window.removeEventListener('online', checkTotpReminder);
});
</script>

<template>
  <svg v-if="surface === 'client' && clientTheme === 'mercury-gray-3'" class="mercury-folder-paint" width="0" height="0" aria-hidden="true">
    <defs>
      <linearGradient id="mercury-folder-front" x2="0" y2="1">
        <stop offset="0" stop-color="#a7b6cb" /><stop offset=".18" stop-color="#8c9db4" /><stop offset="1" stop-color="#65758c" />
      </linearGradient>
    </defs>
  </svg>
  <header class="app-header" :class="{ 'client-header': surface !== 'admin' }"
    @pointerdown.self="event => { if (surface === 'client' && event.button === 0) event.preventDefault(); }" @click="headerClick">
    <a v-if="surface !== 'admin'" class="brand brand-home" href="/" aria-label="Codex 托儿所" @click="brandHome"><img class="client-brand-icon" src="/favicon.png" alt="" width="36" height="36"><strong>Codex 托儿所</strong></a>
    <a v-else class="brand brand-home" href="/"><span class="brand-mark" aria-hidden="true">&gt;_</span><div><strong>Codex 辅助工作台</strong><small>管理后台</small></div></a>
    <div v-if="account" class="header-user">
    <el-button v-if="!separatePage && !account.admin && account.enabled" circle text aria-label="工作流工作台" title="工作流工作台" @click="setWorkflow(true)">
      <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
        <rect x="9" y="3" width="6" height="5" rx="1" /><rect x="3" y="16" width="6" height="5" rx="1" /><rect x="15" y="16" width="6" height="5" rx="1" />
        <path d="M12 8v4m-6 4v-4h12v4" />
      </svg>
    </el-button>
    <el-button v-if="!account.admin && account.enabled" circle text aria-label="设置" title="设置" @click="settings = !settings">
      <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M10 3h4l.6 2.5 2 .9 2.3-1.2 2 3.5-1.8 1.8.2 2.3 2 1.6-2 3.5-2.5-.8-2 1-.8 2.6h-4l-.6-2.5-2-.9-2.3 1.2-2-3.5L5 13.5l-.2-2.3-2-1.6 2-3.5 2.5.8 2-1z"/><circle cx="12" cy="12" r="3"/></svg>
    </el-button>
    <el-select v-if="account.enabled && !account.admin && (environments.length || !separatePage)" :model-value="environmentSelection" class="environment-switch" aria-label="切换运行环境" placeholder="切换运行环境" size="small" @update:model-value="selectEnvironment" @visible-change="(open: boolean) => { if (open) run(refreshEnvironments); }">
      <el-option v-for="env in environments" :key="env.id" :value="env.id" :label="env.label" />
      <el-option v-if="!separatePage" :value="manageEnvironment" label="管理..." />
    </el-select><template v-if="account.enabled"><span class="session-dot" aria-hidden="true"></span><span v-if="account.admin">{{ account.username }}</span>
      <button v-else type="button" class="account-device-button" @click="devicesOpen = true">{{ account.username }}</button>
      <el-tooltip v-if="!account.admin" effect="light" placement="bottom-end" :trigger="['hover', 'focus']" :enterable="false"
        :disabled="walletOpen" :show-after="120" popper-class="wallet-summary-popper" @before-show="loadWalletPreview">
        <template #content>
          <dl class="wallet-summary">
            <div><dt>账面</dt><dd>{{ account.milk ?? '—' }} g</dd></div>
            <div><dt>冻结</dt><dd>{{ walletSnapshot?.frozen ?? '—' }} g</dd></div>
            <div><dt>可用</dt><dd>{{ walletSnapshot?.available ?? '—' }} g</dd></div>
          </dl>
        </template>
        <button type="button" class="milk-balance" aria-label="查看奶粉记录" @click="openWallet">{{ account.milk ?? 0 }}g奶粉</button>
      </el-tooltip>
    </template><el-button text :loading="signingOut" @click="logout">退出</el-button></div></header>
  <el-alert v-if="error" class="notice" :title="error" type="error" show-icon :closable="true" @close="error = ''" />
  <main v-if="initializing || !surface" class="login" role="status"><p>{{ initializing ? '正在加载页面…' : '页面未能加载，请重试。' }}</p><el-button v-if="!initializing" @click="initialize">重新加载</el-button></main>
  <CustomerLogin v-else-if="!account && surface === 'client'" v-model:username="username" v-model:password="password" :busy="busy" @login="login" />
  <main v-else-if="!account" class="login"><h1>{{ bootstrap ? '扫码绑定后台TOTP' : '管理后台登录' }}</h1><template v-if="bootstrap"><p v-if="!enrollmentAllowed">首次绑定请通过SSH隧道访问127.0.0.1或localhost后台地址。</p><template v-else><p>正在准备绑定二维码，无需管理员账号、密码或初始化令牌。</p><el-button @click="beginTotp">显示绑定二维码</el-button></template></template><el-form v-else @submit.prevent="login"><el-form-item label="TOTP动态码"><el-input v-model="totp" maxlength="6" inputmode="numeric" autocomplete="one-time-code" placeholder="输入身份验证器的6位动态码" /></el-form-item><el-button native-type="submit" type="primary" :loading="busy">登录</el-button></el-form></main>
  <main v-else-if="account.totpSetupRequired" class="login">
    <h1>扫码绑定后台TOTP</h1>
    <p>先填写身份验证器中的备注名称，再扫码并输入6位动态码完成绑定。二维码仅在浏览器本地生成。</p>
    <el-form label-position="top" @submit.prevent>
      <el-form-item label="身份验证器备注" :error="totpNameError">
        <div style="display:flex;align-items:center;gap:8px;width:100%">
          <el-input v-model="totpName" aria-label="发行方（冒号左侧）" maxlength="64" placeholder="发行方" style="flex:1;min-width:0" />
          <span aria-hidden="true">:</span>
          <el-input v-model="totpAccountName" aria-label="账号标识（冒号右侧）" maxlength="64" placeholder="账号标识" style="flex:1;min-width:0" />
        </div>
      </el-form-item>
    </el-form>
    <p>左右两部分分别替换“Codex Web”和“管理员”，修改后二维码自动更新。</p>
    <el-button v-if="!totpSecret" @click="beginTotp">显示绑定二维码</el-button>
    <template v-else>
      <p v-if="totpQr">扫码备注：{{ totpName.trim() }}:{{ totpAccountName.trim() }}</p>
      <img v-if="totpQr" :src="totpQr" alt="TOTP绑定二维码" width="280" height="280" style="max-width:100%;height:auto" />
      <p v-else-if="!totpNameError">正在更新二维码…</p>
      <el-button @click="beginTotp">重新生成二维码</el-button>
      <details><summary>无法扫码？手工添加密钥</summary><p class="path"><code>{{ totpSecret }}</code></p><el-button @click="copy(totpSecret)">复制备用密钥</el-button></details>
      <el-form @submit.prevent="confirmTotp"><el-form-item label="身份验证器动态码"><el-input v-model="totp" inputmode="numeric" maxlength="6" autocomplete="one-time-code" /></el-form-item><el-button native-type="submit" type="primary" :disabled="!totpQr">验证并完成绑定</el-button></el-form>
    </template>
  </main>
  <AdminConsole v-else-if="account.admin" :request="api" :workflow-request="workflowRequest" />
  <main v-else-if="!account.enabled" class="login"><h1>账号无效</h1><p>{{ account.reason }}</p></main>
  <DesktopDownload v-else-if="desktopPage" :request="api" />
  <FileReferencePage v-else-if="referencePage" :request="api" />
  <WebUpdate v-if="surface === 'client' && !separatePage" />
  <LoggedInDevices v-if="devicesOpen && account && !account.admin" :username="account.username" :totp-enabled="account.totpEnabled"
    :request="api" @close="devicesOpen = false" @current-ended="devicesOpen = false; clearAccount()" />
  <ClientSettings v-if="!separatePage && account && !account.admin && account.enabled" v-show="settings" v-model:theme="clientTheme" ref="settingsPanel" :key="account.id + ':' + activeEnvironment" :active="settings" :request="api" :environment="availableEnvironment ? activeEnvironment : ''" :totp-enabled="account.totpEnabled" :totp-count="account.totpCount"
    @close="settings = false" @identity="acceptIdentity" @codex-logout="codexLoggedOut" @environments="run(refreshEnvironments)" @wallet="applyWallet" />
  <main v-if="!separatePage && account && !account.admin && account.enabled && !settings && !availableEnvironment" class="login">
    <h1>{{ activeEnvironment ? '指定的运行环境不可用' : '环境尚未绑定' }}</h1>
    <p>{{ activeEnvironment ? '请检查绑定或手动选择其他运行环境。' : '请管理员准备运行环境并绑定。' }}</p>
    <el-button @click="run(refreshEnvironments)">检查绑定</el-button>
    <el-button v-if="activeEnvironment && environments.length === 1" type="primary" @click="selectEnvironment(environments[0].id)">切换到 {{ environments[0].label }}</el-button>
  </main>
  <div v-if="!separatePage && account && !account.admin && account.enabled" :inert="settings || workflowOpen || undefined">
    <KeepAlive :key="account.id" :max="8">
      <ClientWorkspace v-if="availableEnvironment" ref="workbench" :key="account.id + ':' + activeEnvironment" :request="api" :csrf="csrf" :account-id="account.id" :environment="activeEnvironment" :compact-composer="clientTheme === 'mercury-gray-3'"
        :environment-label="environments.find(item => item.id === activeEnvironment)?.label" :auth-revision="codexAuthRevision[activeEnvironment] || 0" :covered="settings || workflowOpen || Boolean(screensaver)"
        @wallet="applyWallet" @storage-limit="offerBillingGuide('storage')" @recharge-needed="offerBillingGuide('milk')" />
    </KeepAlive>
  </div>
  <WorkflowWorkbench v-if="workflowVisited && !separatePage && account && !account.admin && account.enabled"
    :key="account.id" :visible="workflowOpen" :environment="activeEnvironment" :request="workflowRequest"
    @close="setWorkflow(false)" @session="(environment, id) => run(() => openWorkflowTarget(environment, id, 'session'))"
    @directory="(environment, path) => run(() => openWorkflowTarget(environment, path, 'directory'))" />
  <button v-if="screensaver" type="button" class="client-screensaver" aria-label="退出屏保" @click="screensaver = ''" @keydown.esc="screensaver = ''">
    <img :src="screensaver" alt="">
    <span class="debug-help">
      <strong>调试信息</strong>
      <span>连续单击消息卡片右上角 5 次，查看该消息的调试信息。</span>
      <span>连续单击会话列表或对话顶部的标题 5 次，查看该会话的调试信息。</span>
    </span>
  </button>
  <MilkHistory v-model="walletOpen" :request="api" :show-milk-jar="!separatePage" @wallet="applyWallet" @milk-jar="openMilkJar" />
  <el-dialog v-model="billingGuideOpen" :title="billingGuide === 'storage' ? '网盘容量超限' : '奶粉不足'" append-to-body align-center width="min(430px, 94vw)" :before-close="() => closeBillingGuide(false)">
    <p>{{ billingGuide === 'storage' ? '要使用奶粉扩容网盘吗？可在设置中查看可用档位和费用。' : '当前可用奶粉不足，要前往充值吗？' }}</p>
    <el-checkbox v-model="quietBillingGuide">{{ billingGuide === 'storage' ? '今天不再提醒' : '7天内不再提醒' }}</el-checkbox>
    <template #footer>
      <el-button @click="closeBillingGuide(false)">{{ billingGuide === 'storage' ? '暂不扩容' : '稍后' }}</el-button>
      <el-button type="primary" @click="closeBillingGuide(true)">{{ billingGuide === 'storage' ? '查看扩容' : '前往充值' }}</el-button>
    </template>
  </el-dialog>
  <el-dialog :model-value="totpReminder && !billingGuideOpen" title="两步验证" append-to-body align-center width="min(430px, 94vw)"
    :close-on-click-modal="false" :close-on-press-escape="!savingReminder" :before-close="() => dismissTotpReminder(false)">
    <p>你还没有绑定两步验证密钥，现在要吗？</p>
    <el-checkbox v-model="snoozeTotp" :disabled="savingReminder">三天内不再提醒</el-checkbox>
    <el-alert v-if="reminderError" :title="reminderError" type="error" :closable="false" />
    <template #footer><el-button :disabled="savingReminder" @click="dismissTotpReminder(false)">稍后</el-button><el-button type="primary" :loading="savingReminder" @click="dismissTotpReminder(true)">现在绑定</el-button></template>
  </el-dialog>
  <el-dialog :model-value="!!loginChallenge" title="TOTP 两步验证" align-center width="min(400px, 92vw)" @close="cancelClientTotp">
    <el-form @submit.prevent="login">
      <p>填写身份验证器生成的 6 位动态验证码。</p>
      <el-alert v-if="loginCodeError" :title="loginCodeError" type="error" />
      <el-input v-model="loginCode" aria-label="动态验证码" maxlength="6" inputmode="numeric" autocomplete="one-time-code" />
      <el-button text @click="cancelClientTotp">取消登录</el-button>
      <el-button type="primary" native-type="submit" :loading="busy" :disabled="!/^\d{6}$/.test(loginCode)">验证</el-button>
    </el-form>
  </el-dialog>
</template>

<style scoped>
:global(.milk-shortage-notification) { max-inline-size: calc(100vw - 32px); }
.client-screensaver { position: fixed; inset: 0; z-index: 8000; width: 100%; height: 100%; display: block; border: 0; padding: 0; background: #0c1020; cursor: pointer; }
.client-screensaver img { display: block; width: 100%; height: 100%; object-fit: fill; }
.debug-help { position: absolute; inset: max(12px, env(safe-area-inset-top)) auto auto max(12px, env(safe-area-inset-left));
  display: grid; gap: 6px; max-width: min(400px, 85vw); padding: 12px 16px; border-radius: 10px; color: #f4f7ff;
  background: #111a2ee6; text-align: left; user-select: none; }
</style>
