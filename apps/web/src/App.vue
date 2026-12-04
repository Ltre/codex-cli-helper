<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import { io, type Socket } from 'socket.io-client';
import { ElMessageBox } from 'element-plus';
import { filePrompt } from './prompts';
import QRCode from 'qrcode';
const account = ref<any>(), csrf = ref(''), error = ref(''), busy = ref(false), bootstrap = ref(false);
const username = ref(''), password = ref(''), token = ref('');
const surface = ref('client'), enrollmentAllowed = ref(false), totp = ref(''), totpSecret = ref(''), totpUri = ref('');
const totpQr = ref('');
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
  const value = await response.json(); if (!response.ok) { if (response.status === 401 && account.value && url !== '/login') { account.value = undefined; csrf.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; socket?.disconnect(); } throw new Error(value.error || '请求失败'); } return value;
}
async function run(action: () => Promise<any>) { error.value = ''; try { return await action(); } catch (e: any) { error.value = e.message || '操作失败'; } }
async function login() { busy.value = true; await run(async () => { const r = await api('/login', 'POST', { username: username.value, password: password.value, totp: totp.value }); password.value = ''; totp.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; account.value = r.account; csrf.value = r.csrf; await start(); }); busy.value = false; }
async function beginTotp() { await run(async () => { const r = await api('/admin/totp/start', 'POST'); const image = await QRCode.toDataURL(r.uri, { width: 280, margin: 4, errorCorrectionLevel: 'M' }); totpSecret.value = r.secret; totpUri.value = r.uri; totpQr.value = image; }); }
async function confirmTotp() { await run(async () => { const r = await api('/admin/totp/confirm', 'POST', { totp: totp.value }); account.value = r.account; csrf.value = r.csrf; totp.value = ''; totpSecret.value = ''; totpUri.value = ''; totpQr.value = ''; await start(); }); }
async function initialize() { await run(async () => { await api('/bootstrap', 'POST', { username: username.value, password: password.value, token: token.value }); token.value = ''; bootstrap.value = false; await login(); }); }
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
onMounted(async () => {
  document.addEventListener('paste', paste);
  const state = await api('/bootstrap'); surface.value = state.surface; enrollmentAllowed.value = state.enrollmentAllowed; bootstrap.value = state.required;
  try { const r = await api('/me'); account.value = r.account; csrf.value = r.csrf; await start(); } catch { bootstrap.value = (await api('/bootstrap')).required; }
  timer = setInterval(() => { if (selected.value && account.value && !account.value.admin) void run(readSession); }, 2000);
});
onUnmounted(() => { socket?.disconnect(); if (timer) clearInterval(timer); document.removeEventListener('paste', paste); });
</script>

<template>
  <header><div><strong>Codex 辅助工作台</strong><small>文件与会话 · 原终端操作 Codex</small></div><div v-if="account">{{ account.username }} <el-button @click="logout">退出</el-button></div></header>
  <el-alert v-if="error" class="notice" :title="error" type="error" show-icon :closable="true" @close="error = ''" />
  <main v-if="!account" class="login"><h1>{{ bootstrap ? '第1步：初始化管理员' : surface === 'admin' ? '管理后台登录' : '客户工作台登录' }}</h1><p v-if="surface === 'admin'">首次使用：创建管理员 → 扫码绑定TOTP → 管理后台。请使用SSH隧道的127.0.0.1后台地址。</p><p v-if="bootstrap">先用初始化令牌创建管理员，成功后自动进入二维码绑定；此步骤尚不显示二维码。</p><el-form @submit.prevent="bootstrap ? initialize() : login()"><el-form-item label="账号"><el-input v-model="username" autocomplete="username" /></el-form-item><el-form-item label="密码"><el-input v-model="password" type="password" show-password autocomplete="current-password" /></el-form-item><el-form-item v-if="bootstrap" label="初始化令牌"><el-input v-model="token" type="password" autocomplete="off" /></el-form-item><el-form-item v-if="surface === 'admin' && !bootstrap" label="TOTP动态码"><el-input v-model="totp" maxlength="6" inputmode="numeric" autocomplete="one-time-code" placeholder="首次绑定前可留空" /></el-form-item><el-button native-type="submit" type="primary" :loading="busy" :disabled="bootstrap && !enrollmentAllowed">{{ bootstrap ? '创建管理员' : '登录' }}</el-button></el-form></main>
  <main v-else-if="account.totpSetupRequired" class="login"><h1>第2步：扫码绑定管理员TOTP</h1><p>使用手机身份验证器扫描下方二维码，再输入生成的6位动态码完成绑定。二维码仅在浏览器本地生成。</p><el-button v-if="!totpSecret" @click="beginTotp">显示绑定二维码</el-button><template v-else><img :src="totpQr" alt="TOTP绑定二维码" width="280" height="280" style="max-width:100%;height:auto" /><el-button @click="beginTotp">重新生成二维码</el-button><details><summary>无法扫码？手工添加密钥</summary><p class="path"><code>{{ totpSecret }}</code></p><el-button @click="copy(totpSecret)">复制备用密钥</el-button></details><el-form @submit.prevent="confirmTotp"><el-form-item label="身份验证器动态码"><el-input v-model="totp" inputmode="numeric" maxlength="6" autocomplete="one-time-code" /></el-form-item><el-button native-type="submit" type="primary">验证并完成绑定</el-button></el-form></template></main>
  <main v-else-if="account.admin" class="admin"><h1>账号与环境</h1><p>Web密码与Linux密码独立。管理员通过这里管理账号，客户数据由各自环境处理。</p><el-form inline @submit.prevent="createAccount"><el-form-item label="Web账号"><el-input v-model="newName" /></el-form-item><el-form-item label="初始Web密码"><el-input v-model="newPassword" type="password" autocomplete="new-password" /></el-form-item><el-button native-type="submit" type="primary">创建Web账号</el-button></el-form><el-button @click="run(refreshAdmin)">刷新环境</el-button>
    <el-table :data="accounts"><el-table-column prop="username" label="账号" /><el-table-column label="状态"><template #default="s">{{ s.row.admin ? '管理员' : s.row.enabled ? '启用' : '停用' }}</template></el-table-column><el-table-column label="Linux环境"><template #default="s"><el-select v-if="!s.row.admin" :model-value="s.row.worker_uid" clearable placeholder="待绑定" @change="(value: number | undefined) => bind(s.row.id, value || null)"><el-option v-for="w in workers" :key="w.uid" :value="w.uid" :label="'UID ' + w.uid + (w.ready ? ' · 就绪' : ' · 不可用')" :disabled="!w.ready" /></el-select></template></el-table-column><el-table-column label="操作"><template #default="s"><el-button @click="reset(s.row)">改Web密码</el-button><el-button v-if="!s.row.admin" @click="toggle(s.row)">{{ s.row.enabled ? '停用' : '启用' }}</el-button></template></el-table-column></el-table>
    <h2>创建客户Linux环境</h2><el-form inline @submit.prevent="provision"><el-form-item label="未绑定Web账号"><el-select v-model="provisionFor" style="width:180px"><el-option v-for="a in accounts.filter(a => !a.admin && a.worker_uid === null)" :key="a.id" :value="a.id" :label="a.username" /></el-select></el-form-item><el-form-item label="Linux用户名"><el-input v-model="linuxName" placeholder="codex-user-alice" /></el-form-item><el-form-item label="初始Linux密码"><el-input v-model="linuxPassword" type="password" autocomplete="new-password" /></el-form-item><el-button native-type="submit" :loading="busy">创建并绑定</el-button></el-form>
  </main>
  <main v-else-if="!account.workerUid" class="login"><h1>环境尚未绑定</h1><p>请管理员准备环境并绑定后，重新登录。</p></main>
  <nav v-if="account && !account.admin && account.workerUid" class="mobile-tabs"><el-button v-for="(label, key) in { files: '文件', sessions: '会话列表', conversation: '会话内容' }" :key="key" :type="mobileTab === key ? 'primary' : 'default'" @click="mobileTab = key">{{ label }}</el-button></nav>
    <main v-if="account && !account.admin && account.workerUid" class="workspace" :class="'tab-' + mobileTab">
    <section class="panel files" @dragover.prevent @drop.prevent="sendFiles(Array.from($event.dataTransfer?.files || []))"><h2>我的文件</h2><div class="toolbar"><el-button @click="run(async () => { directory = directory.split('/').slice(0,-1).join('/'); await refreshFiles(); })" :disabled="!directory">上级</el-button><el-button @click="folder">新建目录</el-button><el-button @click="showTrash">回收站</el-button></div><p class="path"><el-button text @click="run(async () => { directory = ''; await refreshFiles(); })">根目录</el-button><el-button v-for="c in crumbs" :key="c.path" text @click="run(async () => { directory = c.path; await refreshFiles(); })">/ {{ c.name }}</el-button></p><el-button v-if="checked.length" @click="copyPrompt(files.filter(f => checked.includes(f.path)))">复制所选提示词（{{ checked.length }}）</el-button><label class="upload">选择文件 / 拖到这里 / 粘贴截图<input type="file" multiple @change="e => sendFiles((e.target as HTMLInputElement).files!)" /></label><div v-for="u in uploads" :key="u.name + u.result" class="upload-result"><span>{{ u.name }}</span><el-progress :percentage="u.progress" /><template v-if="u.result?.startsWith('/')"><el-button text @click="copy(u.result!)">复制实际路径</el-button><el-button text @click="copyPrompt([{ realPath: u.result! }])">复制提示词</el-button></template><small v-else>{{ u.result }}</small></div><small v-if="files.length >= 2000">当前只显示前2000项，请进入子目录查看。</small><div v-for="f in files" :key="f.path" class="file"><input v-if="!f.unsupported" v-model="checked" type="checkbox" :value="f.path" :aria-label="'选择' + f.name" /><button class="file-name" :disabled="f.unsupported" @click="f.directory ? run(async () => { directory = f.path; await refreshFiles(); }) : undefined">{{ f.directory ? '▣' : '▤' }} {{ f.name }}</button><small>{{ f.unsupported ? '不支持链接' : f.directory ? '目录' : Math.ceil(f.size / 1024) + ' KB' }}</small><div v-if="!f.unsupported"><el-button text @click="copy(f.realPath)">路径</el-button><el-button text @click="copyPrompt([f])">提示词</el-button><el-button v-if="!f.directory" text @click="renameFile(f)">重命名</el-button><a v-if="!f.directory" :href="'/api/files/download?path=' + encodeURIComponent(f.path)">下载</a><el-button text type="danger" @click="remove(f)">回收</el-button></div></div></section>
    <section class="panel session-list"><h2>Codex 会话</h2><el-button @click="run(refreshSessions)">刷新</el-button><p v-if="!sessions.length">暂无可读取的会话，请在原终端启动并操作 Codex。</p><button v-for="s in sessions" :key="s.id" class="session" :class="{ active: selected === s.id }" @click="choose(s.id)"><strong>{{ s.title }}</strong><small>{{ s.modified }}</small></button></section>
    <section class="panel conversation"><h2>会话内容</h2><p v-if="!selected">选择左侧会话，只读查看已落盘的问答。</p><article v-for="m in messages" :key="m.id" class="message" :class="m.role"><small>{{ m.role === 'user' ? '用户' : 'Codex' }} · {{ m.time }}</small><div v-html="m.html"></div></article></section>
  </main>
  <el-dialog v-model="showingTrash" title="回收站"><p>原路径存在同名文件时不会覆盖。目录恢复尚未开放，内容会保留。</p><div v-for="t in trash" :key="t.id" class="trash-row"><span>{{ t.path }}</span><el-button @click="restore(t.id)">恢复文件</el-button></div></el-dialog>
</template>

<style>
.mobile-tabs{display:none}@media(max-width:900px){.mobile-tabs{display:flex;justify-content:center;padding:10px;background:white;position:sticky;top:0;z-index:5}.workspace>.panel{display:none;max-height:none;min-height:calc(100vh - 140px)}.workspace.tab-files>.files,.workspace.tab-sessions>.session-list,.workspace.tab-conversation>.conversation{display:block}}

*{box-sizing:border-box}body{margin:0;background:#f4f6f9;color:#213047;font-family:system-ui,"Microsoft YaHei",sans-serif}header{height:76px;background:#152b42;color:white;display:flex;align-items:center;justify-content:space-between;padding:0 28px}header strong{font-size:20px}header small{display:block;margin-top:5px;color:#afc4d9}h1{font-size:26px}h2{font-size:18px;margin:0 0 20px}.notice{margin:10px;width:calc(100% - 20px)}.login{max-width:460px;margin:8vh auto;background:white;padding:36px;border-radius:16px}.admin{padding:28px}.admin h2{margin-top:35px}.workspace{display:grid;grid-template-columns:minmax(290px,28%) minmax(220px,24%) minmax(350px,1fr);height:calc(100vh - 76px);gap:1px;background:#dbe3eb}.panel{background:white;padding:22px;overflow:auto}.toolbar{display:flex;gap:4px;flex-wrap:wrap}.toolbar .el-button+.el-button{margin:0}.path{overflow-wrap:anywhere;color:#60758b}.upload{display:block;border:1px dashed #8ba8c0;border-radius:9px;padding:18px 8px;text-align:center;font-size:13px;color:#4a6c89;cursor:pointer}.upload input{max-width:100%;margin-top:10px}.upload-result{margin:12px 0;font-size:12px}.file{padding:12px 0;border-bottom:1px solid #edf1f5}.file-name{border:0;background:none;text-align:left;cursor:pointer;font-size:14px;color:#243c55;max-width:100%;overflow-wrap:anywhere}.file small{display:block;color:#718296;margin:4px}.file .el-button{margin:0 2px}.file a{font-size:12px;color:#3786c5;text-decoration:none}.session{display:block;width:100%;text-align:left;border:0;border-radius:8px;background:#f6f8fa;margin:10px 0;padding:14px;cursor:pointer}.session strong{display:block;font-weight:500;overflow-wrap:anywhere}.session small{display:block;color:#728397;margin-top:7px;font-size:11px}.session.active{background:#e6f1fa;box-shadow:inset 3px 0 #247ab6}.message{padding:20px;border-radius:12px;margin:15px 0;background:#f6f8fa;overflow-wrap:anywhere}.message.user{background:#eaf3fb}.message small{color:#658098}.message pre{overflow:auto;background:#172c40;color:#e3edf5;padding:14px;border-radius:8px}.message img{max-width:100%}.message a{color:#286eaa}.trash-row{display:flex;justify-content:space-between;gap:10px;margin:12px 0}@media(max-width:900px){.workspace{display:flex;flex-direction:column;height:auto}.panel{max-height:55vh;min-height:220px}.conversation{max-height:80vh}.login{margin:30px 12px}header{padding:14px;height:auto;gap:8px}header strong{font-size:17px}}
</style>
