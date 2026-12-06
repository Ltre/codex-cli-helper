<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { ElNotification } from 'element-plus';
import AdminConsole from './AdminConsole.vue';
import ClientWorkspace from './ClientWorkspace.vue';
import QRCode from 'qrcode';
import { totpUriWithName } from './totp-label';
const account = ref<any>(), csrf = ref(''), error = ref(''), busy = ref(false), bootstrap = ref(false);
const username = ref(''), password = ref('');
const surface = ref<'client' | 'admin'>(), initializing = ref(true), enrollmentAllowed = ref(false), totp = ref(''), totpSecret = ref(''), totpUri = ref('');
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
async function api(url: string, method = 'GET', body?: any, signal?: AbortSignal) {
  const requestingIdentity = account.value ? csrf.value : undefined;
  const response = await fetch('/api' + url, { method, signal, credentials: 'same-origin', headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), 'x-csrf-token': csrf.value }, body: body === undefined ? undefined : JSON.stringify(body) });
  const value = await response.json();
  if (requestingIdentity && requestingIdentity !== csrf.value) throw new Error('登录状态已改变，请重新操作');
  if (!response.ok) { if (response.status === 401 && account.value && url !== '/login') { account.value = undefined; csrf.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; } throw Object.assign(new Error(value.error || '请求失败'), { status: response.status }); } return value;
}
async function run(action: () => Promise<any>) { error.value = ''; try { return await action(); } catch (e: any) { error.value = e.message || '操作失败'; ElNotification({ title: '操作未完成', message: error.value, type: 'error', position: 'bottom-right', duration: 10000 }); } }
async function login() { busy.value = true; await run(async () => { const r = await api('/login', 'POST', surface.value === 'admin' ? { totp: totp.value } : { username: username.value, password: password.value }); password.value = ''; totp.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; account.value = r.account; csrf.value = r.csrf; await start(); }); busy.value = false; }
async function beginTotp() { await run(async () => { const r = await api('/admin/totp/start', 'POST'); account.value = r.account; csrf.value = r.csrf; totpSecret.value = r.secret; totpUri.value = r.uri; }); }
async function confirmTotp() { if (!totpQr.value) return; await run(async () => { const r = await api('/admin/totp/confirm', 'POST', { totp: totp.value }); account.value = r.account; csrf.value = r.csrf; bootstrap.value = false; totp.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; await start(); }); }

const activeEnvironment = ref('');
const environments = computed<{id: string; label: string}[]>(() => account.value?.environments || []);
async function refreshEnvironments() {
  if (!account.value || account.value.admin) return;
  const result = await api('/me');
  account.value = result.account;
  if (!environments.value.some(item => item.id === activeEnvironment.value)) await start();
}
watch(activeEnvironment, id => {
  if (id && account.value && !account.value.admin) sessionStorage.setItem('environment:' + account.value.id, id);
});
async function start() {
  if (account.value?.admin) {
    if (account.value.totpSetupRequired && enrollmentAllowed.value && !totpQr.value) await beginTotp();
    return;
  }
  const prior = sessionStorage.getItem('environment:' + account.value.id);
  activeEnvironment.value = environments.value.find(it => it.id === prior)?.id || environments.value[0]?.id || '';
}
async function logout() {
  await run(async () => {
    await api('/logout', 'POST');
    account.value = undefined; activeEnvironment.value = ''; csrf.value = '';
    totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; totp.value = '';
  });
}
async function copy(value: string) { await run(async () => { await navigator.clipboard.writeText(value); }); }
async function initialize() {
  initializing.value = true; error.value = '';
  try {
    const state = await api('/bootstrap');
    if (state.surface !== 'client' && state.surface !== 'admin') throw new Error('无法识别当前入口');
    surface.value = state.surface; enrollmentAllowed.value = state.enrollmentAllowed; bootstrap.value = state.required;
    try { const r = await api('/me'); account.value = r.account; csrf.value = r.csrf; await start(); }
    catch (e: any) {
      if (e.status !== 401) throw e;
      if (surface.value === 'admin' && bootstrap.value && enrollmentAllowed.value) await beginTotp();
    }
  } catch (e: any) { surface.value = undefined; account.value = undefined; csrf.value = ''; error.value = '页面加载失败：' + (e.message || '请重试'); }
  finally { initializing.value = false; }
}
onMounted(initialize);
</script>

<template>
  <header class="app-header"><div class="brand"><span class="brand-mark" aria-hidden="true">&gt;_</span><div><strong>Codex 辅助工作台</strong><small>{{ surface === 'admin' ? '管理后台' : '文件与会话' }}</small></div></div><div v-if="account" class="header-user">
    <el-select v-if="environments.length" v-model="activeEnvironment" class="environment-switch" aria-label="切换运行环境" placeholder="切换运行环境" size="small" @visible-change="(open: boolean) => { if (open) run(refreshEnvironments); }">
      <el-option v-for="env in environments" :key="env.id" :value="env.id" :label="env.label" />
    </el-select><span class="session-dot" aria-hidden="true"></span><span>{{ account.username }}</span><el-button text @click="logout">退出</el-button></div></header>
  <el-alert v-if="error" class="notice" :title="error" type="error" show-icon :closable="true" @close="error = ''" />
  <main v-if="initializing || !surface" class="login" role="status"><p>{{ initializing ? '正在加载页面…' : '页面未能加载，请重试。' }}</p><el-button v-if="!initializing" @click="initialize">重新加载</el-button></main>
  <main v-else-if="!account" class="login"><h1>{{ surface === 'admin' ? (bootstrap ? '扫码绑定后台TOTP' : '管理后台登录') : '客户工作台登录' }}</h1><template v-if="surface === 'admin' && bootstrap"><p v-if="!enrollmentAllowed">首次绑定请通过SSH隧道访问127.0.0.1或localhost后台地址。</p><template v-else><p>正在准备绑定二维码，无需管理员账号、密码或初始化令牌。</p><el-button @click="beginTotp">显示绑定二维码</el-button></template></template><el-form v-else @submit.prevent="login"><template v-if="surface === 'client'"><el-form-item label="账号"><el-input v-model="username" autocomplete="username" /></el-form-item><el-form-item label="密码"><el-input v-model="password" type="password" show-password autocomplete="current-password" /></el-form-item></template><el-form-item v-else label="TOTP动态码"><el-input v-model="totp" maxlength="6" inputmode="numeric" autocomplete="one-time-code" placeholder="输入身份验证器的6位动态码" /></el-form-item><el-button native-type="submit" type="primary" :loading="busy">登录</el-button></el-form></main>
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
  <AdminConsole v-else-if="account.admin" :request="api" />
  <main v-else-if="!activeEnvironment" class="login"><h1>环境尚未绑定</h1><p>请管理员准备运行环境并绑定。</p><el-button @click="run(refreshEnvironments)">检查绑定</el-button></main>
  <KeepAlive v-else>
    <ClientWorkspace :key="account.id + ':' + activeEnvironment" :request="api" :csrf="csrf" :account-id="account.id" :environment="activeEnvironment" />
  </KeepAlive>
</template>
