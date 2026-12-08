<script setup lang="ts">
import { defineAsyncComponent, onMounted, reactive, ref } from 'vue';
import { ElMessageBox, ElNotification } from 'element-plus';
const props = defineProps<{ request: (url: string, method?: string, body?: any) => Promise<any> }>();
const accounts = ref<any[]>([]), workers = ref<any[]>([]), users = ref<any[]>([]), audit = ref<any[]>([]), tab = ref('accounts');
const name = ref(''), password = ref(''), linuxName = ref(''), linuxPassword = ref(''), forAccount = ref<number>();
const pending = reactive<Record<string, boolean>>({}), notices = reactive<Record<string, { text: string; type: 'success' | 'error' }>>({});
const AdminTerminal = defineAsyncComponent(() => import('./AdminTerminal.vue'));
const terminalUser = ref<{uid: number; username: string}>(), terminalOpen = ref(false);
const terminalMinimized = ref(false), terminalFullscreen = ref(false);
const codexStates = reactive<Record<number, string>>({});
const activityOpen = ref(false), activityUser = ref<{id: number; username: string}>(), activityRecords = ref<any[]>([]);
const activityBefore = ref<{ occurred: number; id: string } | null>(null), activityLast = ref<number | null>(null), activityPartial = ref(false);
const activityKinds: Record<string, string> = { question: '提问', upload: '上传文件', download: '下载文件', codex_login: '登录 OpenAI 账号', web_login: '登录 Web 账号', create_session: '创建会话', create_folder: '新建目录', rename_file: '移动或重命名', trash_file: '移入回收站', restore_file: '从回收站恢复', rename_session: '修改会话标题', delete_session: '删除会话' };
const formatTime = (value: number | null) => value ? new Date(value).toLocaleString('zh-CN') : '暂无记录';
const accountSelections = reactive<Record<number, number | undefined>>({});
const auditCursor = ref<number | null>(null);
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
function notice(key: string, text: string, type: 'success' | 'error') {
  notices[key] = { text, type };
  ElNotification({ title: type === 'success' ? '操作成功' : '操作未完成', message: text, type, position: 'bottom-right', duration: type === 'success' ? 7000 : 10000 });
}
async function action(key: string, work: () => Promise<void>) {
  if (pending[key]) return; pending[key] = true; delete notices[key];
  try { await work(); } catch (e: any) { notice(key, e.message || '请求未完成，请重试', 'error'); } finally { pending[key] = false; }
}
async function refresh() {
  const [a, w, u] = await Promise.all([props.request('/admin/accounts'), props.request('/admin/workers'), props.request('/admin/linux-users')]);
  accounts.value = a.accounts; workers.value = w.workers; users.value = u.users;
  if (tab.value === 'users') void refreshCodexStates();
}
async function refreshCodexStates() {
  await action('codex-states', async () => {
    const targets = users.value.slice();
    for (let offset = 0; offset < targets.length; offset += 4) {
      await Promise.all(targets.slice(offset, offset + 4).map(async ({ uid }) => {
        try {
          const result = await props.request('/admin/linux-users/' + uid + '/codex-status');
          codexStates[uid] = ({ stopped: '未运行', signed_in: '运行中，已登录', signed_out: '运行中，未登录' } as Record<string, string>)[result.status] || '查询失败';
        } catch { codexStates[uid] = '查询失败'; }
      }));
    }
  });
}
async function openActivity(account: any) {
  activityUser.value = account;
  activityOpen.value = true;
  activityBefore.value = null;
  activityRecords.value = [];
  activityLast.value = account.lastAccess;
  activityPartial.value = false;
  await loadActivity();
}
async function loadActivity(older = false) {
  const account = activityUser.value, cursor = older ? activityBefore.value : null;
  if (!account || (older && !cursor)) return;
  await action('activity-' + account.id, async () => {
    const suffix = cursor ? '?' + new URLSearchParams({ occurred: String(cursor.occurred), id: cursor.id }) : '';
    const result = await props.request('/admin/accounts/' + account.id + '/activity' + suffix);
    if (activityUser.value?.id !== account.id) return;
    activityRecords.value = older ? [...activityRecords.value, ...result.records] : result.records;
    activityLast.value = result.lastAccess; activityBefore.value = result.next; activityPartial.value = result.loginHistoryPartial;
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
async function readAudit(older = false) {
  if (older && auditCursor.value === null) return;
  await action('audit', async () => {
    const query = older ? '?before=' + auditCursor.value : '';
    const result = await props.request('/admin/audit' + query);
    audit.value = older ? [...audit.value, ...result.records] : result.records;
    auditCursor.value = result.nextBefore;
  });
}
async function inspect(u: any) {
  await action('user-' + u.uid, async () => { scan.value = await props.request('/admin/linux-users/' + u.uid + '/scan', 'POST', {}); confirmation.value = ''; scanOpen.value = true; });
}
async function deleteLinux() {
  if (!scan.value || confirmation.value !== scan.value.username) return;
  await action('delete-linux', async () => { await props.request('/admin/linux-users/' + scan.value.uid + '/delete', 'POST', { confirmation: scan.value.confirmation }); scanOpen.value = false; await refresh(); notice('users', '受管 Linux 用户及扫描确认的残留已删除。', 'success'); });
}
onMounted(() => action('accounts', refresh));
</script>

<template>
  <main class="admin">
    <div class="page-heading"><div><span class="eyebrow">管理控制台</span><h1>账号与环境<span class="heading-dot">.</span></h1><p>客户、独立环境与操作轨迹。</p></div><div class="page-meta"><span><b>{{ accounts.length }}</b> 客户账号</span><span><b>{{ accounts.filter(hasBinding).length }}</b> 已绑定</span></div></div>
    <el-tabs v-model="tab" @tab-change="(value: string | number) => value === 'audit' ? readAudit() : value === 'users' ? refreshCodexStates() : undefined">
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
          <el-table :data="accounts" class="accounts-table" empty-text="暂无客户账号，请先创建一个 Web 账号。">
            <el-table-column prop="username" label="Web 账号" min-width="150" />
            <el-table-column label="最后访问" min-width="160"><template #default="s">{{ formatTime(s.row.lastAccess) }}</template></el-table-column>
            <el-table-column label="状态" width="90"><template #default="s"><el-tag size="small" :type="s.row.enabled ? 'success' : 'info'" effect="plain">{{ s.row.enabled ? '已启用' : '已停用' }}</el-tag></template></el-table-column>
            <el-table-column label="Linux 环境" min-width="300">
              <template #default="s">
                <div v-for="env in s.row.environments || []" :key="env.id" class="binding-row">
                  <span>{{ env.uid === null ? '历史绑定' : [env.label, linuxLabel(env.uid, env.username)].filter(Boolean).join(' · ') }}</span>
                  <el-button text :disabled="pending['row-' + s.row.id]" @click="unbind(s.row, env)">解绑</el-button>
                </div>
                <div class="binding-row">
                  <el-select v-model="accountSelections[s.row.id]" clearable placeholder="选择待绑定环境" aria-label="选择待绑定环境">
                    <el-option v-for="w in workers.filter(w => !w.bound && w.uid !== s.row.worker_uid)" :key="w.uid" :value="w.uid"
                      :label="w.label ? w.label + ' · ' + linuxLabel(w.uid, w.username) : linuxLabel(w.uid, w.username)" :disabled="!w.ready" />
                  </el-select>
                  <el-button text type="primary" :disabled="!accountSelections[s.row.id] || pending['row-' + s.row.id]" @click="bind(s.row)">绑定</el-button>
                </div>
                <p v-if="notices['row-' + s.row.id]" class="row-result" :class="notices['row-' + s.row.id].type" role="status">{{ notices['row-' + s.row.id].text }}</p>
              </template>
            </el-table-column>
            <el-table-column label="操作" min-width="250"><template #default="s"><el-button text @click="openActivity(s.row)">访问记录</el-button><el-button text @click="reset(s.row)">改密</el-button><el-button text @click="update(s.row, { enabled: !s.row.enabled }, s.row.username + (s.row.enabled ? ' 已停用。' : ' 已启用。'))">{{ s.row.enabled ? '停用' : '启用' }}</el-button><el-tooltip :content="hasBinding(s.row) ? '先在 Linux 环境中清除绑定，再删除' : '删除 Web 账号'"><span><el-button text type="danger" :disabled="hasBinding(s.row) || pending.accounts" @click="remove(s.row)">删除</el-button></span></el-tooltip></template></el-table-column>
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
          <div class="table-heading"><el-button text :loading="pending['codex-states']" @click="refreshCodexStates">刷新 Codex 状态</el-button></div>
          <el-table :data="users" empty-text="暂无本系统创建的普通 Linux 客户。">
            <el-table-column prop="username" label="Linux 用户名" min-width="190" />
            <el-table-column prop="uid" label="UID" width="90" />
            <el-table-column prop="home" label="HOME" min-width="200" />
            <el-table-column label="运行环境备注名" min-width="160">
              <template #default="s"><span class="environment-label"><span :title="s.row.label">{{ s.row.label || '<空>' }}</span><button class="environment-edit" type="button" title="编辑备注名" aria-label="编辑备注名" @click="renameEnvironment(s.row)">🖉</button></span></template>
            </el-table-column>
            <el-table-column label="Codex 状态" min-width="130"><template #default="s">{{ codexStates[s.row.uid] || '待查询' }}</template></el-table-column>
            <el-table-column label="管理" min-width="220">
              <template #default="s">
                <el-button text title="打开客户终端" aria-label="打开客户终端" @click="openTerminal(s.row)">&gt;_</el-button>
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
          <el-table :data="audit" row-key="id" empty-text="暂无业务操作记录。">
            <el-table-column label="时间" min-width="165"><template #default="s">{{ new Date(s.row.started).toLocaleString('zh-CN') }}</template></el-table-column>
            <el-table-column label="身份" width="105"><template #default="s">管理员 #{{ s.row.actorId }}</template></el-table-column>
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
          <el-button v-if="auditCursor !== null" class="load-audit" :loading="pending.audit" @click="readAudit(true)">加载更早记录</el-button>
        </section>
      </el-tab-pane>
    </el-tabs>
    <button v-if="terminalOpen && terminalMinimized" class="terminal-restore" type="button" @click="terminalMinimized = false">{{ terminalUser?.username }} · 恢复终端</button>
    <el-dialog v-model="terminalOpen" :title="terminalUser ? terminalUser.username + ' · Linux 终端' : 'Linux 终端'" width="min(960px, 96vw)" :fullscreen="terminalFullscreen" :modal-class="terminalMinimized ? 'terminal-minimized' : ''" destroy-on-close :close-on-click-modal="false" :close-on-press-escape="!terminalMinimized" @closed="terminalFullscreen = terminalMinimized = false">
      <template #header="{ titleId }"><div class="terminal-header"><strong :id="titleId" class="el-dialog__title">{{ terminalUser?.username }} · Linux 终端</strong><div><el-button text @click="terminalMinimized = true">最小化</el-button><el-button text @click="terminalFullscreen = !terminalFullscreen">{{ terminalFullscreen ? '退出全屏' : '全屏' }}</el-button></div></div></template>
      <AdminTerminal v-if="terminalOpen && terminalUser" :key="terminalUser.uid" :uid="terminalUser.uid" :request="request" />
    </el-dialog>
    <el-dialog v-model="activityOpen" :title="(activityUser?.username || '') + ' · Web 客户审计'" width="min(660px, 94vw)">
      <div class="table-heading"><strong>最后访问 {{ formatTime(activityLast) }}</strong><el-button text @click="loadActivity()">刷新</el-button></div>
      <el-alert v-if="activityPartial" title="部分运行环境的 OpenAI 登录记录暂不可查询" type="warning" show-icon :closable="false" />
      <el-alert v-if="activityUser && notices['activity-' + activityUser.id]" :title="notices['activity-' + activityUser.id].text" type="error" show-icon />
      <el-table :data="activityRecords" row-key="id" empty-text="暂无客户活动记录">
        <el-table-column label="时间" min-width="170"><template #default="s">{{ formatTime(s.row.occurred) }}</template></el-table-column>
        <el-table-column label="活动" min-width="140"><template #default="s">{{ activityKinds[s.row.kind] }}</template></el-table-column>
        <el-table-column label="运行环境" min-width="120"><template #default="s">{{ s.row.label || '—' }}</template></el-table-column>
      </el-table>
      <el-button v-if="activityBefore" text @click="loadActivity(true)">加载更早记录</el-button>
    </el-dialog>
    <el-dialog v-model="scanOpen" title="核对 Linux 用户与残留" width="min(820px, 94vw)" :close-on-click-modal="false">
      <template v-if="scan"><p><strong>{{ scan.username }} · UID {{ scan.uid }}</strong>。扫描完成后请逐项核对；删除不可恢复。</p><el-alert v-for="reason in scan.blockers" :key="reason" :title="reason" type="error" :closable="false" show-icon /><pre class="residual-preview">{{ JSON.stringify(scan.residuals, null, 2) }}</pre><el-input v-model="confirmation" :placeholder="'输入 ' + scan.username + ' 确认删除'" /><el-alert v-if="notices['delete-linux']" :title="notices['delete-linux'].text" type="error" :closable="false" show-icon /></template>
      <template #footer><el-button @click="scanOpen = false">取消</el-button><el-button type="danger" :disabled="!scan?.confirmation || scan.blockers?.length || confirmation !== scan.username" :loading="pending['delete-linux']" @click="deleteLinux">删除账号及确认的残留</el-button></template>
    </el-dialog>
  </main>
</template>

<style scoped>
.environment-label { display: inline-flex; align-items: center; gap: 5px; max-width: 100%; }
.environment-label > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.environment-edit { flex: none; border: 0; border-radius: 4px; padding: 2px 5px; color: inherit; background: transparent; cursor: pointer; }
.environment-edit:hover, .environment-edit:focus-visible { background: var(--el-fill-color); }
.binding-warning { display: block; white-space: nowrap; color: var(--el-text-color-secondary); }
.terminal-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; padding-right: 28px; }
.terminal-restore { position: fixed; bottom: 18px; right: 20px; z-index: 4000; border: 1px solid var(--el-border-color); border-radius: 6px; padding: 8px 14px; background: var(--el-bg-color); color: var(--el-text-color-primary); cursor: pointer; }
:global(.terminal-minimized) { display: none; }
</style>
