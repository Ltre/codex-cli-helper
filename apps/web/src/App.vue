<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import { io, type Socket } from 'socket.io-client';
import { ElMessageBox, ElNotification } from 'element-plus';
import AdminConsole from './AdminConsole.vue';
import QuotaBadge from './QuotaBadge.vue';
import { filePrompt, filePromptOptions, type PromptItem } from './prompts';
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
const files = ref<any[]>([]), directory = ref(''), sessions = ref<any[]>([]), selected = ref(''), events = ref<any[]>([]), cursor = ref(0), generation = ref('');
const uploads = ref<{ name: string; progress: number; result?: string }[]>([]), trash = ref<any[]>([]), showingTrash = ref(false);


const draft = ref(''), sending = ref(false), composerError = ref(''), sessionNotice = ref(''), modelList = ref<any[]>([]), model = ref(''), effort = ref(''), modelError = ref('');
const quota = ref<any>(), quotaError = ref(''), live = ref<any>(), attachments = ref<{ path: string; name: string }[]>([]);
const selectedModel = computed(() => modelList.value.find(m => m.model === model.value));
watch(model, () => { effort.value = selectedModel.value?.defaultEffort || ''; });
async function loadModels() { try { modelList.value = (await api('/models')).models; if (!model.value) model.value = modelList.value[0]?.model || ''; modelError.value = ''; } catch (e: any) { modelError.value = e.message; } }
async function loadQuota() { try { quota.value = await api('/quota'); quotaError.value = ''; } catch (e: any) { quotaError.value = e.message; } }
async function newSession() { await run(async () => { const r = await api('/sessions', 'POST', {}); await refreshSessions(); await choose(r.id); sessionNotice.value = '新会话已创建。'; }); }
async function pinSession(s: any) { await run(async () => { await api('/sessions/' + s.id + '/pin', 'PUT', { pinned: !s.pinned }); await refreshSessions(); sessionNotice.value = s.pinned ? '已取消置顶。' : '会话已置顶。'; }); }
async function deleteSession(s: any) {
  try { await ElMessageBox.confirm('永久删除“' + s.title + '”及其派生子会话？Codex原始会话记录也会删除，无法恢复。', '删除Codex会话', { type: 'warning', confirmButtonText: '永久删除', cancelButtonText: '取消' }); } catch { return; }
  await run(async () => { await api('/sessions/' + s.id, 'DELETE'); if (selected.value === s.id) { selected.value = ''; events.value = []; live.value = undefined; } await refreshSessions(); sessionNotice.value = '会话已删除。'; });
}
async function sendMessage() {
  if (sending.value || live.value?.busy || (!draft.value.trim() && !attachments.value.length)) return;
  sending.value = true; composerError.value = '';
  try {
    if (!selected.value) { const r = await api('/sessions', 'POST', {}); await refreshSessions(); await choose(r.id); }
    await api('/sessions/' + selected.value + '/messages', 'POST', { text: draft.value, images: attachments.value.map(i => i.path), ...(model.value ? { model: model.value } : {}), ...(effort.value ? { effort: effort.value } : {}) });
    draft.value = ''; attachments.value = []; live.value = await api('/sessions/' + selected.value + '/live');
  } catch (e: any) { composerError.value = e.message; ElNotification({ title: '消息未发送', message: e.message, type: 'error', position: 'bottom-right', duration: 10000 }); }
  finally { sending.value = false; }
}
async function stopReply() { await run(async () => { await api('/sessions/' + selected.value + '/stop', 'POST', {}); }); }

const mobileTab = ref('sessions'), checked = ref<string[]>([]);
const crumbs = computed(() => directory.value.split('/').filter(Boolean).map((name, i, all) => ({ name, path: all.slice(0, i + 1).join('/') })));
let socket: Socket | undefined, timer: ReturnType<typeof setInterval> | undefined, reading = false, lastHistoryRead = 0, lastPoll = 0;
const md = new MarkdownIt({ html: false, linkify: false, breaks: true });
const messages = computed(() => events.value.map(e => ({ ...e, html: DOMPurify.sanitize(md.render(e.text)) })));
const clientKey = () => account.value ? account.value.id + ':' + account.value.workerUid : '';
function clearClientState() { showingPrompts.value = false; promptItem.value = undefined; draft.value = ''; attachments.value = []; live.value = undefined; modelList.value = []; model.value = ''; effort.value = ''; quota.value = undefined; quotaError.value = ''; composerError.value = ''; modelError.value = ''; fileNotice.value = ''; sessionNotice.value = ''; }
async function api(url: string, method = 'GET', body?: any) {
  const requestingIdentity = clientKey();
  const response = await fetch('/api' + url, { method, credentials: 'same-origin', headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), 'x-csrf-token': csrf.value }, body: body === undefined ? undefined : JSON.stringify(body) });
  const value = await response.json();
  if (requestingIdentity && requestingIdentity !== clientKey()) throw new Error('登录状态已改变，请重新操作');
  if (!response.ok) { if (response.status === 401 && account.value && url !== '/login') { clearClientState(); account.value = undefined; csrf.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; socket?.disconnect(); } throw Object.assign(new Error(value.error || '请求失败'), { status: response.status }); } return value;
}
const fileNotice = ref('');
async function run(action: () => Promise<any>) { error.value = ''; try { return await action(); } catch (e: any) { error.value = e.message || '操作失败'; ElNotification({ title: '操作未完成', message: error.value, type: 'error', position: 'bottom-right', duration: 10000 }); } }
async function login() { busy.value = true; await run(async () => { const r = await api('/login', 'POST', surface.value === 'admin' ? { totp: totp.value } : { username: username.value, password: password.value }); password.value = ''; totp.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; account.value = r.account; csrf.value = r.csrf; await start(); }); busy.value = false; }
async function beginTotp() { await run(async () => { const r = await api('/admin/totp/start', 'POST'); account.value = r.account; csrf.value = r.csrf; totpSecret.value = r.secret; totpUri.value = r.uri; }); }
async function confirmTotp() { if (!totpQr.value) return; await run(async () => { const r = await api('/admin/totp/confirm', 'POST', { totp: totp.value }); account.value = r.account; csrf.value = r.csrf; bootstrap.value = false; totp.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; await start(); }); }
async function logout() { await run(async () => { await api('/logout', 'POST'); clearClientState(); account.value = undefined; csrf.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; totp.value = ''; selected.value = ''; events.value = []; files.value = []; sessions.value = []; uploads.value = []; socket?.disconnect(); }); }
async function refreshFiles() { files.value = (await api('/files?path=' + encodeURIComponent(directory.value))).files; checked.value = []; }
async function refreshSessions() { sessions.value = (await api('/sessions')).sessions; }
async function readSession() {
  if (!selected.value || reading || !account.value || account.value.admin) return; reading = true;
  try {
    const id = selected.value;
    const current = await api('/sessions/' + id + '/live'); if (id !== selected.value) return; live.value = current;
    if (Date.now() - lastHistoryRead < 1800) return; lastHistoryRead = Date.now();
    const r = await api('/sessions/' + id + '/events?cursor=' + cursor.value); if (id !== selected.value) return;
    if ((generation.value && generation.value !== r.generation) || r.cursor < cursor.value) { events.value = []; cursor.value = 0; generation.value = r.generation; return; }
    generation.value = r.generation; const known = new Set(events.value.map(e => e.id)); events.value.push(...r.events.filter((e: any) => !known.has(e.id))); cursor.value = r.cursor;

  } finally { reading = false; }
}
async function choose(id: string) { lastHistoryRead = 0; selected.value = id; cursor.value = 0; generation.value = ''; events.value = []; live.value = undefined; mobileTab.value = 'conversation'; if (account.value) sessionStorage.setItem('session:' + account.value.id + ':' + account.value.workerUid, id); await run(readSession); }
async function start() {
  if (account.value?.admin) {
    if (account.value.totpSetupRequired) { if (enrollmentAllowed.value && !totpQr.value) await beginTotp(); }
    // AdminConsole负责刷新及就地显示失败。
    return;
  }
  socket?.disconnect(); socket = io({ transports: ['websocket', 'polling'] });
  const identity = clientKey(); socket.on('sessions.changed', data => { if (identity === clientKey()) sessions.value = data.sessions; });
  if (account.value.workerUid) {
    await Promise.all([refreshFiles(), refreshSessions()]); void loadModels(); void loadQuota();
    const prior = sessionStorage.getItem('session:' + account.value.id + ':' + account.value.workerUid);
    if (prior && sessions.value.some(s => s.id === prior)) await choose(prior);
  }
}
async function folder() { const name = prompt('新建文件夹名称'); if (!name) return; await run(async () => { await api('/files/folder', 'POST', { path: [directory.value, name].filter(Boolean).join('/') }); await refreshFiles(); }); }
async function renameFile(file: any) { const name = prompt('新的文件名', file.name); if (!name || name === file.name) return; await run(async () => { await api('/files/rename', 'POST', { source: file.path, destination: [directory.value, name].filter(Boolean).join('/') }); await refreshFiles(); }); }
async function remove(file: any) { if (!confirm('将“' + file.name + '”移入回收站？')) return; await run(async () => { try { await api('/files/trash', 'POST', { path: file.path }); await refreshFiles(); fileNotice.value = '“' + file.name + '”已移入回收站。'; } catch (e: any) { fileNotice.value = '“' + file.name + '”回收失败：' + e.message; throw e; } }); }
async function showTrash() { await run(async () => { trash.value = (await api('/trash')).entries; showingTrash.value = true; }); }
async function restore(id: string) { await run(async () => { await api('/trash/restore', 'POST', { id }); await showTrash(); await refreshFiles(); }); }
async function copy(value: string) { await run(async () => { await navigator.clipboard.writeText(value); }); }
const promptItem = ref<PromptItem>();
const showingPrompts = ref(false);
const copiedPrompt = ref<number>();
const promptCopyError = ref('');
const promptOptions = computed(() => promptItem.value ? filePromptOptions(promptItem.value) : []);
function showPrompts(item: PromptItem) {
  promptItem.value = item;
  copiedPrompt.value = undefined;
  promptCopyError.value = '';
  showingPrompts.value = true;
}
async function copyPromptOption(text: string, index: number) {
  promptCopyError.value = '';
  try {
    await navigator.clipboard.writeText(text);
    copiedPrompt.value = index;
  } catch {
    promptCopyError.value = '写入剪贴板失败，可选中提示词手动复制。';
  }
}
async function copyPrompt(items: { realPath: string; directory?: boolean }[]) { if (items.length) await copy(filePrompt(items)); }
async function sendFiles(items: FileList | File[]) {
  const identity = clientKey();
  for (const file of Array.from(items)) {
    if (!identity || identity !== clientKey()) return;
    const row = { name: file.name, progress: 0, result: '' }; uploads.value.push(row); const state = uploads.value[uploads.value.length - 1];
    await run(() => new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest(), data = new FormData(); data.append('file', file, file.name || 'pasted.png');
      xhr.open('POST', '/api/uploads'); xhr.setRequestHeader('x-csrf-token', csrf.value);
      xhr.upload.onprogress = e => { if (e.lengthComputable) state.progress = Math.round(e.loaded / e.total * 100); };
      xhr.onerror = () => { state.result = '网络失败'; reject(new Error('上传网络失败')); };
      xhr.onload = () => { if (identity !== clientKey()) { reject(new Error('登录状态已改变，未附加原账号文件')); return; } let r; try { r = JSON.parse(xhr.responseText); } catch { r = {}; } if (xhr.status >= 400) { state.result = r.error || '上传失败'; reject(new Error(state.result)); } else { state.result = r.realPath; state.progress = 100; if (r.image) attachments.value.push({ path: r.path, name: file.name || 'pasted.png' }); resolve(); } };
      xhr.send(data);
    }));
  }
  await run(refreshFiles);
}
function paste(event: ClipboardEvent) { if (!account.value || account.value.admin) return; const items = event.clipboardData?.files; if (items?.length) { event.preventDefault(); void sendFiles(items); } }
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
onMounted(async () => {
  document.addEventListener('paste', paste);
  await initialize();
  timer = setInterval(() => { if (selected.value && account.value && !account.value.admin && Date.now() - lastPoll >= (live.value?.busy ? 350 : 1800)) { lastPoll = Date.now(); void readSession().catch(e => { composerError.value = e.message; }); } }, 400);
});
onUnmounted(() => { socket?.disconnect(); if (timer) clearInterval(timer); document.removeEventListener('paste', paste); });
</script>

<template>
  <header class="app-header"><div class="brand"><span class="brand-mark" aria-hidden="true">&gt;_</span><div><strong>Codex 辅助工作台</strong><small>{{ surface === 'admin' ? '管理后台' : '文件与会话' }}</small></div></div><div v-if="account" class="header-user"><span class="session-dot" aria-hidden="true"></span><span>{{ account.username }}</span><el-button text @click="logout">退出</el-button></div></header>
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
  <main v-else-if="!account.workerUid" class="login"><h1>环境尚未绑定</h1><p>请管理员准备环境并绑定后，重新登录。</p></main>
  <nav v-if="account && !account.admin && account.workerUid" class="mobile-tabs"><el-button v-for="(label, key) in { files: '文件', sessions: '会话列表', conversation: '会话内容' }" :key="key" :type="mobileTab === key ? 'primary' : 'default'" @click="mobileTab = key">{{ label }}</el-button></nav>
    <main v-if="account && !account.admin && account.workerUid" class="workspace" :class="'tab-' + mobileTab">
    <section class="panel session-list"><div class="panel-heading"><h2>Codex 会话</h2><el-button text @click="run(refreshSessions)">刷新</el-button></div><el-button class="new-session" type="primary" plain @click="newSession">＋ 新建会话</el-button><p v-if="sessionNotice" class="row-result success" role="status">{{ sessionNotice }}</p><p v-if="!sessions.length" class="empty-sessions">还没有会话。新建后即可开始，也可在原终端运行 Codex。</p><div v-for="s in sessions" :key="s.id" class="session-wrap"><button class="session" :class="{ active: selected === s.id }" @click="choose(s.id)"><strong>{{ s.pinned ? '⌃ ' : '' }}{{ s.title }}</strong><small>{{ s.modified }}</small></button><div class="session-actions"><el-button text @click="pinSession(s)">{{ s.pinned ? '取消置顶' : '置顶' }}</el-button><el-button text type="danger" @click="deleteSession(s)">删除</el-button></div></div><QuotaBadge :value="quota" :error="quotaError" @refresh="loadQuota" /></section>
    <section class="panel conversation"><div class="panel-heading"><h2>会话内容</h2><small v-if="live?.busy" role="status">{{ live.status }}</small></div><div class="conversation-history"><p v-if="!selected" class="conversation-empty">选择左侧会话，或直接输入消息开始新会话。</p><article v-for="m in messages" :key="m.id" class="message" :class="m.role"><small>{{ m.role === 'user' ? '你' : 'Codex' }} · {{ m.time }}</small><div v-html="m.html"></div></article><article v-if="live?.userText && !events.some(e => e.role === 'user' && e.text === live.userText)" class="message user"><small>你</small><p>{{ live.userText }}</p></article><article v-if="live?.text && (live.busy || !events.some(e => e.role === 'assistant' && e.text === live.text))" class="message assistant"><small>Codex · {{ live.status }}</small><div v-html="DOMPurify.sanitize(md.render(live.text))"></div></article><el-alert v-if="live?.error" :title="live.error" type="error" :closable="false" show-icon /></div>
      <form class="composer" @submit.prevent="sendMessage"><el-alert v-if="composerError" :title="composerError" type="error" show-icon @close="composerError = ''" /><div v-if="attachments.length" class="composer-attachments"><el-tag v-for="(image, i) in attachments" :key="image.path" closable @close="attachments.splice(i, 1)">{{ image.name }}</el-tag></div><el-input v-model="draft" type="textarea" :autosize="{ minRows: 3, maxRows: 8 }" placeholder="向 Codex 发送消息，可粘贴图片；Enter 换行，Ctrl+Enter 发送" aria-label="发送给Codex的消息" @keydown.ctrl.enter.prevent="sendMessage" /><div class="composer-tools"><div class="model-controls"><el-select v-model="model" placeholder="默认模型" aria-label="Codex模型" :disabled="!modelList.length"><el-option v-for="m in modelList" :key="m.model" :label="m.label" :value="m.model" /></el-select><el-select v-model="effort" placeholder="默认强度" aria-label="推理强度" :disabled="!selectedModel?.efforts?.length"><el-option v-for="e in selectedModel?.efforts || []" :key="e" :value="e" :label="e" /></el-select></div><el-button v-if="live?.busy" @click="stopReply">停止</el-button><el-button v-else native-type="submit" type="primary" :loading="sending" :disabled="!draft.trim() && !attachments.length">发送 ↗</el-button></div><p v-if="modelError" class="model-error">{{ modelError }} <el-button text @click="loadModels">重试</el-button></p></form>
    </section>
    <section class="panel files" @dragover.prevent @drop.prevent="sendFiles(Array.from($event.dataTransfer?.files || []))"><h2>我的文件</h2><el-alert v-if="fileNotice" :title="fileNotice" :type="fileNotice.includes('失败') ? 'error' : 'success'" show-icon @close="fileNotice = ''" /><div class="toolbar"><el-button @click="run(async () => { directory = directory.split('/').slice(0,-1).join('/'); await refreshFiles(); })" :disabled="!directory">上级</el-button><el-button @click="folder">新建目录</el-button><el-button @click="showTrash">回收站</el-button></div><p class="path"><el-button text @click="run(async () => { directory = ''; await refreshFiles(); })">根目录</el-button><el-button v-for="c in crumbs" :key="c.path" text @click="run(async () => { directory = c.path; await refreshFiles(); })">/ {{ c.name }}</el-button></p><el-button v-if="checked.length" @click="copyPrompt(files.filter(f => checked.includes(f.path)))">复制所选提示词（{{ checked.length }}）</el-button><label class="upload"><span class="upload-title">上传文件 <span aria-hidden="true">↥</span></span><small>拖入文件、粘贴截图或点击选择</small><input type="file" aria-label="选择要上传的文件" multiple @change="e => sendFiles((e.target as HTMLInputElement).files!)" /></label><div v-for="u in uploads" :key="u.name + u.result" class="upload-result"><span>{{ u.name }}</span><el-progress :percentage="u.progress" /><template v-if="u.result?.startsWith('/')"><el-button text @click="copy(u.result!)">复制实际路径</el-button><el-button text @click="copyPrompt([{ realPath: u.result! }])">复制提示词</el-button></template><small v-else>{{ u.result }}</small></div><small v-if="files.length >= 2000">当前只显示前2000项，请进入子目录查看。</small><div v-for="f in files" :key="f.path" class="file"><div class="file-head"><input v-if="!f.unsupported" v-model="checked" type="checkbox" :value="f.path" :aria-label="'选择' + f.name" /><button class="file-name" :disabled="f.unsupported" @click="f.directory ? run(async () => { directory = f.path; await refreshFiles(); }) : undefined"><svg viewBox="0 0 20 20" aria-hidden="true"><path v-if="f.directory" d="M2.5 5h5l2 2h8v9h-15z" /><path v-else d="M5 2.5h7l3 3v12H5z M12 2.5v4h3" /></svg><span>{{ f.name }}</span></button><small>{{ f.unsupported ? '不支持链接' : f.directory ? '目录' : Math.ceil(f.size / 1024) + ' KB' }}</small></div><div v-if="!f.unsupported" class="file-actions"><el-button text @click="copy(f.realPath)">路径</el-button><el-button text @click="showPrompts(f)">提示词</el-button><el-button v-if="!f.directory" text @click="renameFile(f)">重命名</el-button><a v-if="!f.directory" :href="'/api/files/download?path=' + encodeURIComponent(f.path)">下载</a><el-button text type="danger" @click="remove(f)">回收</el-button></div></div></section>
  </main>
  <el-dialog v-model="showingPrompts" :title="promptItem?.directory ? '目录提示词' : '文件提示词'" width="min(680px, 94vw)">
    <p class="path">{{ promptItem?.realPath }}</p>
    <el-alert v-if="promptCopyError" :title="promptCopyError" type="error" show-icon :closable="false" />
    <div class="file-prompt-options">
      <div v-for="(option, index) in promptOptions" :key="option.label" class="file-prompt-option">
        <div><strong>{{ option.label }}</strong><p>{{ option.text }}</p></div>
        <el-button :aria-label="'复制' + option.label" @click="copyPromptOption(option.text, index)">{{ copiedPrompt === index ? '已复制' : '复制' }}</el-button>
      </div>
    </div>
  </el-dialog>
  <el-dialog v-model="showingTrash" title="回收站"><p>原路径存在同名文件时不会覆盖。目录恢复尚未开放，内容会保留。</p><div v-for="t in trash" :key="t.id" class="trash-row"><span>{{ t.path }}</span><el-button @click="restore(t.id)">恢复文件</el-button></div></el-dialog>
</template>
