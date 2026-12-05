<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import { io, type Socket } from 'socket.io-client';
import { ElMessageBox } from 'element-plus';
import { filePrompt } from './prompts';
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
const accounts = ref<any[]>([]), workers = ref<any[]>([]), newName = ref(''), newPassword = ref('');
const linuxName = ref(''), linuxPassword = ref(''), provisionFor = ref<number>();
const mobileTab = ref('files'), checked = ref<string[]>([]);
const crumbs = computed(() => directory.value.split('/').filter(Boolean).map((name, i, all) => ({ name, path: all.slice(0, i + 1).join('/') })));
let socket: Socket | undefined, timer: ReturnType<typeof setInterval> | undefined, reading = false;
const md = new MarkdownIt({ html: false, linkify: false, breaks: true });
const messages = computed(() => events.value.map(e => ({ ...e, html: DOMPurify.sanitize(md.render(e.text)) })));
async function api(url: string, method = 'GET', body?: any) {
  const response = await fetch('/api' + url, { method, credentials: 'same-origin', headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), 'x-csrf-token': csrf.value }, body: body === undefined ? undefined : JSON.stringify(body) });
  const value = await response.json(); if (!response.ok) { if (response.status === 401 && account.value && url !== '/login') { account.value = undefined; csrf.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; socket?.disconnect(); } throw Object.assign(new Error(value.error || '请求失败'), { status: response.status }); } return value;
}
async function run(action: () => Promise<any>) { error.value = ''; try { return await action(); } catch (e: any) { error.value = e.message || '操作失败'; } }
async function login() { busy.value = true; await run(async () => { const r = await api('/login', 'POST', surface.value === 'admin' ? { totp: totp.value } : { username: username.value, password: password.value }); password.value = ''; totp.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; account.value = r.account; csrf.value = r.csrf; await start(); }); busy.value = false; }
async function beginTotp() { await run(async () => { const r = await api('/admin/totp/start', 'POST'); account.value = r.account; csrf.value = r.csrf; totpSecret.value = r.secret; totpUri.value = r.uri; }); }
async function confirmTotp() { if (!totpQr.value) return; await run(async () => { const r = await api('/admin/totp/confirm', 'POST', { totp: totp.value }); account.value = r.account; csrf.value = r.csrf; bootstrap.value = false; totp.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; await start(); }); }
async function logout() { await run(async () => { await api('/logout', 'POST'); account.value = undefined; csrf.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; totp.value = ''; selected.value = ''; events.value = []; files.value = []; sessions.value = []; uploads.value = []; socket?.disconnect(); }); }
async function refreshFiles() { files.value = (await api('/files?path=' + encodeURIComponent(directory.value))).files; checked.value = []; }
async function refreshSessions() { sessions.value = (await api('/sessions')).sessions; }
async function refreshAdmin() { accounts.value = (await api('/admin/accounts')).accounts; workers.value = (await api('/admin/workers')).workers; }
async function readSession() {
  if (!selected.value || reading || !account.value || account.value.admin) return; reading = true;
  try {
    const id = selected.value, r = await api('/sessions/' + id + '/events?cursor=' + cursor.value); if (id !== selected.value) return;
    if ((generation.value && generation.value !== r.generation) || r.cursor < cursor.value) { events.value = []; cursor.value = 0; generation.value = r.generation; return; }
    generation.value = r.generation; const known = new Set(events.value.map(e => e.id)); events.value.push(...r.events.filter((e: any) => !known.has(e.id))); cursor.value = r.cursor;
  } finally { reading = false; }
}
async function choose(id: string) { selected.value = id; cursor.value = 0; generation.value = ''; events.value = []; mobileTab.value = 'conversation'; if (account.value) sessionStorage.setItem('session:' + account.value.id + ':' + account.value.workerUid, id); await run(readSession); }
async function start() {
  if (account.value?.admin) {
    if (account.value.totpSetupRequired) { if (enrollmentAllowed.value && !totpQr.value) await beginTotp(); }
    else await refreshAdmin();
    return;
  }
  socket?.disconnect(); socket = io({ transports: ['websocket', 'polling'] });
  socket.on('sessions.changed', data => { sessions.value = data.sessions; });
  if (account.value.workerUid) {
    await Promise.all([refreshFiles(), refreshSessions()]);
    const prior = sessionStorage.getItem('session:' + account.value.id + ':' + account.value.workerUid);
    if (prior && sessions.value.some(s => s.id === prior)) await choose(prior);
  }
}
async function folder() { const name = prompt('新建文件夹名称'); if (!name) return; await run(async () => { await api('/files/folder', 'POST', { path: [directory.value, name].filter(Boolean).join('/') }); await refreshFiles(); }); }
async function renameFile(file: any) { const name = prompt('新的文件名', file.name); if (!name || name === file.name) return; await run(async () => { await api('/files/rename', 'POST', { source: file.path, destination: [directory.value, name].filter(Boolean).join('/') }); await refreshFiles(); }); }
async function remove(file: any) { if (!confirm('将“' + file.name + '”移入回收站？')) return; await run(async () => { await api('/files/trash', 'POST', { path: file.path }); await refreshFiles(); }); }
async function showTrash() { await run(async () => { trash.value = (await api('/trash')).entries; showingTrash.value = true; }); }
async function restore(id: string) { await run(async () => { await api('/trash/restore', 'POST', { id }); await showTrash(); await refreshFiles(); }); }
async function copy(value: string) { await run(async () => { await navigator.clipboard.writeText(value); }); }
async function copyPrompt(items: { realPath: string; directory?: boolean }[]) { if (items.length) await copy(filePrompt(items)); }
async function sendFiles(items: FileList | File[]) {
  for (const file of Array.from(items)) {
    const row = { name: file.name, progress: 0, result: '' }; uploads.value.push(row); const state = uploads.value[uploads.value.length - 1];
    await run(() => new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest(), data = new FormData(); data.append('file', file, file.name || 'pasted.png');
      xhr.open('POST', '/api/uploads'); xhr.setRequestHeader('x-csrf-token', csrf.value);
      xhr.upload.onprogress = e => { if (e.lengthComputable) state.progress = Math.round(e.loaded / e.total * 100); };
      xhr.onerror = () => { state.result = '网络失败'; reject(new Error('上传网络失败')); };
      xhr.onload = () => { let r; try { r = JSON.parse(xhr.responseText); } catch { r = {}; } if (xhr.status >= 400) { state.result = r.error || '上传失败'; reject(new Error(state.result)); } else { state.result = r.realPath; state.progress = 100; resolve(); } };
      xhr.send(data);
    }));
  }
  await run(refreshFiles);
}
function paste(event: ClipboardEvent) { if (!account.value || account.value.admin) return; const items = event.clipboardData?.files; if (items?.length) { event.preventDefault(); void sendFiles(items); } }
async function createAccount() { await run(async () => { await api('/admin/accounts', 'POST', { username: newName.value, password: newPassword.value }); newName.value = ''; newPassword.value = ''; await refreshAdmin(); }); }
async function bind(id: number, uid: number | null) { await run(async () => { await api('/admin/accounts/' + id + '/binding', 'PUT', { uid }); await refreshAdmin(); }); }
async function toggle(a: any) { await run(async () => { await api('/admin/accounts/' + a.id, 'PATCH', { enabled: !a.enabled }); await refreshAdmin(); }); }
async function reset(a: any) { try { const p = await ElMessageBox.prompt('至少12字符', '设置新的Web密码', { inputType: 'password' }); await run(async () => { await api('/admin/accounts/' + a.id, 'PATCH', { password: p.value }); await refreshAdmin(); }); } catch { /* 用户取消 */ } }
async function provision() {
  if (!confirm('确认新建普通Linux账号并为选定Web账号准备环境？失败后请先核对结果，不要重复创建。')) return;
  busy.value = true;
  await run(async () => { const r = await api('/admin/provision', 'POST', { accountId: provisionFor.value, linuxUser: linuxName.value, password: linuxPassword.value }); linuxPassword.value = ''; if (!r.bound) error.value = r.error + '；已创建UID=' + r.uid; else linuxName.value = ''; await refreshAdmin(); });
  linuxPassword.value = ''; busy.value = false;
}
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
  timer = setInterval(() => { if (selected.value && account.value && !account.value.admin) void run(readSession); }, 2000);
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
  <main v-else-if="account.admin" class="admin">
    <div class="page-heading"><div><span class="eyebrow">管理控制台</span><h1>账号与环境<span class="heading-dot">.</span></h1><p>客户账号、独立环境，在这里统一管理。</p></div><div class="page-meta"><span><b>{{ accounts.length }}</b> 客户账号</span><span><b>{{ accounts.filter(a => a.worker_uid !== null).length }}</b> 已绑定</span></div></div>
    <section class="admin-panel">
      <div class="section-heading"><span class="section-index">01</span><div><h2>Web 账号</h2><p>创建客户的前台登录账号。</p></div></div>
      <el-form label-position="top" class="admin-form account-form" @submit.prevent="createAccount">
        <el-form-item label="Web 账号"><el-input v-model="newName" placeholder="输入客户账号" autocomplete="off" /></el-form-item>
        <el-form-item label="初始 Web 密码"><el-input v-model="newPassword" type="password" placeholder="至少 12 个字符" autocomplete="new-password" show-password /></el-form-item>
        <el-button native-type="submit" type="primary">创建 Web 账号</el-button>
      </el-form>
      <div class="table-heading"><span>客户列表 <span class="count-badge">{{ accounts.length }}</span></span><el-button text @click="run(refreshAdmin)">刷新列表</el-button></div>
      <el-table :data="accounts" class="accounts-table" empty-text="暂无客户账号，请先创建一个 Web 账号。">
        <el-table-column prop="username" label="Web 账号" min-width="180" />
        <el-table-column label="状态" width="112"><template #default="s"><el-tag size="small" :type="s.row.enabled ? 'success' : 'info'" effect="plain">{{ s.row.enabled ? '已启用' : '已停用' }}</el-tag></template></el-table-column>
        <el-table-column label="Linux 环境" min-width="220"><template #default="s"><el-select v-if="!s.row.admin" :model-value="s.row.worker_uid" clearable placeholder="选择要绑定的环境" @change="(value: number | undefined) => bind(s.row.id, value || null)"><el-option v-for="w in workers" :key="w.uid" :value="w.uid" :label="'UID ' + w.uid + (w.ready ? ' · 就绪' : ' · 不可用')" :disabled="!w.ready" /></el-select></template></el-table-column>
        <el-table-column label="操作" width="188"><template #default="s"><div class="row-actions"><el-button text size="small" @click="reset(s.row)">重置密码</el-button><el-button v-if="!s.row.admin" text size="small" :type="s.row.enabled ? 'danger' : 'primary'" @click="toggle(s.row)">{{ s.row.enabled ? '停用' : '启用' }}</el-button></div></template></el-table-column>
      </el-table>
    </section>
    <section class="admin-panel environment-panel">
      <div class="section-heading"><span class="section-index">02</span><div><h2>Linux 环境</h2><p>为未绑定的客户创建独立环境。Web 密码与 Linux 密码分别设置。</p></div></div>
      <el-form label-position="top" class="admin-form environment-form" @submit.prevent="provision">
        <el-form-item label="未绑定的 Web 账号"><el-select v-model="provisionFor" placeholder="选择客户账号"><el-option v-for="a in accounts.filter(a => !a.admin && a.worker_uid === null)" :key="a.id" :value="a.id" :label="a.username" /></el-select></el-form-item>
        <el-form-item label="Linux 用户名"><el-input v-model="linuxName" placeholder="codex-user-alice" autocomplete="off" /></el-form-item>
        <el-form-item label="初始 Linux 密码"><el-input v-model="linuxPassword" type="password" placeholder="设置独立的登录密码" autocomplete="new-password" show-password /></el-form-item>
        <el-button native-type="submit" type="primary" :loading="busy">创建并绑定</el-button>
      </el-form>
    </section>
  </main>
  <main v-else-if="!account.workerUid" class="login"><h1>环境尚未绑定</h1><p>请管理员准备环境并绑定后，重新登录。</p></main>
  <nav v-if="account && !account.admin && account.workerUid" class="mobile-tabs"><el-button v-for="(label, key) in { files: '文件', sessions: '会话列表', conversation: '会话内容' }" :key="key" :type="mobileTab === key ? 'primary' : 'default'" @click="mobileTab = key">{{ label }}</el-button></nav>
    <main v-if="account && !account.admin && account.workerUid" class="workspace" :class="'tab-' + mobileTab">
    <section class="panel files" @dragover.prevent @drop.prevent="sendFiles(Array.from($event.dataTransfer?.files || []))"><h2>我的文件</h2><div class="toolbar"><el-button @click="run(async () => { directory = directory.split('/').slice(0,-1).join('/'); await refreshFiles(); })" :disabled="!directory">上级</el-button><el-button @click="folder">新建目录</el-button><el-button @click="showTrash">回收站</el-button></div><p class="path"><el-button text @click="run(async () => { directory = ''; await refreshFiles(); })">根目录</el-button><el-button v-for="c in crumbs" :key="c.path" text @click="run(async () => { directory = c.path; await refreshFiles(); })">/ {{ c.name }}</el-button></p><el-button v-if="checked.length" @click="copyPrompt(files.filter(f => checked.includes(f.path)))">复制所选提示词（{{ checked.length }}）</el-button><label class="upload"><span class="upload-title">上传文件 <span aria-hidden="true">↥</span></span><small>拖入文件、粘贴截图或点击选择</small><input type="file" aria-label="选择要上传的文件" multiple @change="e => sendFiles((e.target as HTMLInputElement).files!)" /></label><div v-for="u in uploads" :key="u.name + u.result" class="upload-result"><span>{{ u.name }}</span><el-progress :percentage="u.progress" /><template v-if="u.result?.startsWith('/')"><el-button text @click="copy(u.result!)">复制实际路径</el-button><el-button text @click="copyPrompt([{ realPath: u.result! }])">复制提示词</el-button></template><small v-else>{{ u.result }}</small></div><small v-if="files.length >= 2000">当前只显示前2000项，请进入子目录查看。</small><div v-for="f in files" :key="f.path" class="file"><div class="file-head"><input v-if="!f.unsupported" v-model="checked" type="checkbox" :value="f.path" :aria-label="'选择' + f.name" /><button class="file-name" :disabled="f.unsupported" @click="f.directory ? run(async () => { directory = f.path; await refreshFiles(); }) : undefined"><svg viewBox="0 0 20 20" aria-hidden="true"><path v-if="f.directory" d="M2.5 5h5l2 2h8v9h-15z" /><path v-else d="M5 2.5h7l3 3v12H5z M12 2.5v4h3" /></svg><span>{{ f.name }}</span></button><small>{{ f.unsupported ? '不支持链接' : f.directory ? '目录' : Math.ceil(f.size / 1024) + ' KB' }}</small></div><div v-if="!f.unsupported" class="file-actions"><el-button text @click="copy(f.realPath)">路径</el-button><el-button text @click="copyPrompt([f])">提示词</el-button><el-button v-if="!f.directory" text @click="renameFile(f)">重命名</el-button><a v-if="!f.directory" :href="'/api/files/download?path=' + encodeURIComponent(f.path)">下载</a><el-button text type="danger" @click="remove(f)">回收</el-button></div></div></section>
    <section class="panel session-list"><div class="panel-heading"><h2>Codex 会话</h2><el-button text @click="run(refreshSessions)">刷新</el-button></div><p v-if="!sessions.length">暂无可读取的会话，请在原终端启动并操作 Codex。</p><button v-for="s in sessions" :key="s.id" class="session" :class="{ active: selected === s.id }" @click="choose(s.id)"><strong>{{ s.title }}</strong><small>{{ s.modified }}</small></button></section>
    <section class="panel conversation"><h2>会话内容</h2><p v-if="!selected">选择左侧会话，只读查看已落盘的问答。</p><article v-for="m in messages" :key="m.id" class="message" :class="m.role"><small>{{ m.role === 'user' ? '用户' : 'Codex' }} · {{ m.time }}</small><div v-html="m.html"></div></article></section>
  </main>
  <el-dialog v-model="showingTrash" title="回收站"><p>原路径存在同名文件时不会覆盖。目录恢复尚未开放，内容会保留。</p><div v-for="t in trash" :key="t.id" class="trash-row"><span>{{ t.path }}</span><el-button @click="restore(t.id)">恢复文件</el-button></div></el-dialog>
</template>
