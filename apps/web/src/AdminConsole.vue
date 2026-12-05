<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessageBox, ElNotification } from 'element-plus';
const props = defineProps<{ request: (url: string, method?: string, body?: any) => Promise<any> }>();
const accounts = ref<any[]>([]), workers = ref<any[]>([]), users = ref<any[]>([]), audit = ref<any[]>([]), tab = ref('accounts');
const name = ref(''), password = ref(''), linuxName = ref(''), linuxPassword = ref(''), forAccount = ref<number>();
const pending = reactive<Record<string, boolean>>({}), notices = reactive<Record<string, { text: string; type: 'success' | 'error' }>>({});
const bindingRevision = ref(0);
const auditCursor = ref<number | null>(null);
const outcomes: Record<string, { label: string; type: 'success' | 'danger' | 'warning' | 'info' }> = {
  succeeded: { label: '成功', type: 'success' },
  failed: { label: '失败', type: 'danger' },
  running: { label: '处理中', type: 'info' },
  skipped: { label: '未执行', type: 'info' },
  unconfirmed: { label: '结果待核对', type: 'warning' },
};
const hasBinding = (a: any) => a.worker_uid !== null || a.legacyBinding === true;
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
}
async function create() {
  fieldErrors.name = /^[a-zA-Z0-9_.-]{3,48}$/.test(name.value) ? '' : '账号名须为3～48个字母、数字或 _.−';
  fieldErrors.password = password.value.length >= 12 && password.value.length <= 256 ? '' : '密码须为12～256个字符';
  if (fieldErrors.name || fieldErrors.password) { notice('create', '请修正表单中标红的项目，尚未创建账号。', 'error'); return; }
  await action('create', async () => { await props.request('/admin/accounts', 'POST', { username: name.value, password: password.value }); const created = name.value; name.value = ''; password.value = ''; await refresh(); notice('create', 'Web 账号“' + created + '”已创建。下一步可绑定或创建 Linux 环境。', 'success'); });
}
function linuxLabel(uid: number | null, username?: string) { return uid === null ? '未绑定' : (username || workers.value.find(w => w.uid === uid)?.username || '用户名不可用') + ' · UID ' + uid; }
async function bind(a: any, value?: number) {
  const uid = value || null; if (!a.legacyBinding && uid === a.worker_uid) return;
  try { await ElMessageBox.confirm('将“' + a.username + '”从 ' + (a.legacyBinding ? '历史绑定' : linuxLabel(a.worker_uid, a.linuxUser)) + ' 改为 ' + linuxLabel(uid) + '？该客户的现有登录将失效。', uid === null ? '解除 Linux 绑定' : '确认更改 Linux 环境', { confirmButtonText: '确认更改', cancelButtonText: '取消', type: 'warning' }); }
  catch { bindingRevision.value++; return; }
  await action('row-' + a.id, async () => { await props.request('/admin/accounts/' + a.id + '/binding', 'PUT', { uid }); await refresh(); notice('row-' + a.id, '“' + a.username + '”已' + (uid === null ? '解除 Linux 绑定。' : '绑定 ' + linuxLabel(uid) + '。'), 'success'); });
  bindingRevision.value++;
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
  fieldErrors.forAccount = forAccount.value ? '' : '请选择未绑定的 Web 账号';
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
    <el-tabs v-model="tab" @tab-change="(value: string | number) => value === 'audit' && readAudit()">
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
            <el-table-column label="状态" width="90"><template #default="s"><el-tag size="small" :type="s.row.enabled ? 'success' : 'info'" effect="plain">{{ s.row.enabled ? '已启用' : '已停用' }}</el-tag></template></el-table-column>
            <el-table-column label="Linux 环境" min-width="260"><template #default="s"><el-select :key="s.row.id + ':' + s.row.worker_uid + ':' + bindingRevision" :model-value="s.row.worker_uid" clearable :disabled="pending['row-' + s.row.id]" :placeholder="s.row.legacyBinding ? '历史绑定 · 选择受管环境' : s.row.worker_uid === null ? '未绑定 · 选择环境' : linuxLabel(s.row.worker_uid, s.row.linuxUser)" @change="(value: number | undefined) => bind(s.row, value)"><el-option v-for="w in workers" :key="w.uid" :value="w.uid" :label="linuxLabel(w.uid, w.username) + (w.ready ? ' · 就绪' : ' · 未就绪')" :disabled="!w.ready" /></el-select><el-button v-if="s.row.legacyBinding" text :disabled="pending['row-' + s.row.id]" @click="bind(s.row)">解除旧绑定</el-button><p v-if="notices['row-' + s.row.id]" class="row-result" :class="notices['row-' + s.row.id].type" role="status">{{ notices['row-' + s.row.id].text }}</p></template></el-table-column>
            <el-table-column label="操作" min-width="210"><template #default="s"><el-button text @click="reset(s.row)">改密</el-button><el-button text @click="update(s.row, { enabled: !s.row.enabled }, s.row.username + (s.row.enabled ? ' 已停用。' : ' 已启用。'))">{{ s.row.enabled ? '停用' : '启用' }}</el-button><el-tooltip :content="hasBinding(s.row) ? '先在 Linux 环境中清除绑定，再删除' : '删除 Web 账号'"><span><el-button text type="danger" :disabled="hasBinding(s.row) || pending.accounts" @click="remove(s.row)">删除</el-button></span></el-tooltip></template></el-table-column>
          </el-table>
        </section>
        <section class="admin-panel">
          <div class="section-heading"><span class="section-index">02</span><div><h2>创建客户 Linux 环境</h2><p>Linux 密码与 Web 密码独立；新建账号自动标记为本系统受管客户。</p></div></div>
          <el-form label-position="top" class="admin-form provision-form" @submit.prevent="provision">
            <el-form-item label="未绑定 Web 账号" :error="fieldErrors.forAccount"><el-select v-model="forAccount" placeholder="选择客户账号"><el-option v-for="a in accounts.filter(a => !hasBinding(a))" :key="a.id" :value="a.id" :label="a.username" /></el-select></el-form-item>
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
          <el-table :data="users" empty-text="暂无本系统创建的普通 Linux 客户。"><el-table-column prop="username" label="Linux 用户名" min-width="200" /><el-table-column prop="uid" label="UID" width="90" /><el-table-column prop="home" label="HOME" min-width="240" /><el-table-column label="管理" min-width="250"><template #default="s"><el-tag effect="plain">本系统创建</el-tag><el-button text :loading="pending['user-' + s.row.uid]" @click="inspect(s.row)">扫描残留 / 删除</el-button><small v-if="s.row.bound">删除前须解除 Web 绑定</small><p v-if="notices['user-' + s.row.uid]" class="row-result error" role="alert">{{ notices['user-' + s.row.uid].text }}</p></template></el-table-column></el-table>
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
    <el-dialog v-model="scanOpen" title="核对 Linux 用户与残留" width="min(820px, 94vw)" :close-on-click-modal="false">
      <template v-if="scan"><p><strong>{{ scan.username }} · UID {{ scan.uid }}</strong>。扫描完成后请逐项核对；删除不可恢复。</p><el-alert v-for="reason in scan.blockers" :key="reason" :title="reason" type="error" :closable="false" show-icon /><pre class="residual-preview">{{ JSON.stringify(scan.residuals, null, 2) }}</pre><el-input v-model="confirmation" :placeholder="'输入 ' + scan.username + ' 确认删除'" /><el-alert v-if="notices['delete-linux']" :title="notices['delete-linux'].text" type="error" :closable="false" show-icon /></template>
      <template #footer><el-button @click="scanOpen = false">取消</el-button><el-button type="danger" :disabled="!scan?.confirmation || scan.blockers?.length || confirmation !== scan.username" :loading="pending['delete-linux']" @click="deleteLinux">删除账号及确认的残留</el-button></template>
    </el-dialog>
  </main>
</template>
