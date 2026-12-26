<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { ElMessageBox } from 'element-plus';
import { displayTime } from './display-time';
import { cancelled } from './browser-state';

interface Environment {
  id: string; uid: number; username: string; customer: string; label: string; offline: boolean; current?: boolean;
}
interface Account {
  id: string; email?: string; name?: string; plan?: string; status: string; checked: number;
  bindings: Environment[]; current?: boolean;
}
const props = defineProps<{ request: (url: string, method?: string, body?: unknown) => Promise<any>; uid?: number }>();
const accounts = ref<Account[]>([]), environments = ref<Environment[]>([]);
const selected = ref<string[]>([]), target = ref(''), focus = ref('');
const busy = ref(false), loading = ref(false), error = ref(''), result = ref('');
const status: Record<string, string> = { valid: '有效', pending: '待核验', expired: '需重新登录', unverified: '暂无法核验' };
const accountName = (row: Account) => row.email || row.name || '账号 ' + row.id.slice(0, 12);
const envName = (env: Environment) => [env.customer, env.label, env.username].filter(Boolean).join(' · ');
const customerEnvironment = ref<Environment>();
function toggle(row: Account) {
  if (props.uid !== undefined || busy.value) return;
  selected.value = selected.value.includes(row.id) ? selected.value.filter(id => id !== row.id) : [...selected.value, row.id];
}
const selectedRows = computed(() => accounts.value.filter(row => selected.value.includes(row.id)));
const focused = computed(() => accounts.value.find(row => row.id === focus.value));
const destination = computed(() => environments.value.find(item => item.id === target.value));
const available = computed(() => selectedRows.value.filter(row => !row.bindings.some(env => env.id === target.value)));
let timer: ReturnType<typeof setInterval> | undefined;
async function load() {
  if (loading.value) return;
  loading.value = true;
  try {
    const data = await props.request(props.uid === undefined ? '/admin/codex-pool' : '/admin/linux-users/' + props.uid + '/codex-accounts');
    accounts.value = data.accounts;
    environments.value = data.environments ?? [];
    selected.value = selected.value.filter(id => accounts.value.some(row => row.id === id));
    customerEnvironment.value = data.environment ?? undefined;
    if (!focused.value) focus.value = '';
    if (!destination.value) target.value = '';
    error.value = '';
  } catch (reason: any) { if (!cancelled(reason)) error.value = reason.message; }
  finally { loading.value = false; }
}
async function change(action: 'bind' | 'unbind', env: Environment, rows: Account[]) {
  if (busy.value || loading.value || !rows.length) return;
  busy.value = true;
  const binding = action === 'bind';
  try {
    await ElMessageBox.confirm(
      (binding ? '绑定到 ' : '从该环境解绑 ') + envName(env) + '？\n' + rows.map(accountName).join('\n') +
      (!binding && env.current ? '\n这是当前使用的账号，解绑后需另选账号登录。' : ''),
      binding ? '确认绑定' : '确认解绑', { confirmButtonText: binding ? '绑定' : '解绑', cancelButtonText: '取消', type: 'warning' });
    const response = await props.request('/admin/codex-pool/' + action, 'POST', { environment: env.id, ids: rows.map(row => row.id) });
    result.value = response.results.map((row: any) => {
      const label = accountName(rows.find(item => item.id === row.id)!);
      return label + ' · ' + (row.error || ({ existing: '已绑定，跳过', bound: '绑定成功', unbound: '解绑成功' } as Record<string, string>)[row.status]);
    }).join('\n');
    await load();
  } catch (reason: any) {
    if (reason !== 'cancel' && reason !== 'close' && !cancelled(reason)) error.value = reason.message;
  } finally { busy.value = false; }
}
onMounted(() => {
  void load();
  if (props.uid === undefined) timer = setInterval(() => { if (!busy.value && !document.hidden) void load(); }, 30_000);
});
onUnmounted(() => clearInterval(timer));
</script>

<template>
  <section :class="{ 'admin-panel': uid === undefined }" class="pool">
    <div class="table-heading">
      <strong v-if="uid === undefined">Codex 账号池</strong>
      <span v-else>已绑定 {{ accounts.length }} 个账号</span>
      <el-button text :loading="loading" :disabled="busy" @click="load">刷新</el-button>
    </div>
    <el-alert v-if="error" :title="error" type="error" show-icon :closable="false" />
    <p v-if="result" class="pool-result" role="status">{{ result }}</p>
    <el-table :data="accounts" row-key="id" :empty-text="loading ? '正在读取…' : '暂无账号'" :class="{ 'selectable-pool': uid === undefined }" @row-click="toggle">
      <el-table-column v-if="uid === undefined" width="54">
        <template #default="{ row }">
          <el-checkbox v-model="selected" :value="row.id" :aria-label="accountName(row)" :disabled="busy" @click.stop />
        </template>
      </el-table-column>
      <el-table-column label="邮箱 / 账号名" min-width="190">
        <template #default="{ row }">
          <span>{{ accountName(row) }}</span>
          <small v-if="row.plan || row.current">{{ [row.plan, row.current ? '当前使用' : ''].filter(Boolean).join(' · ') }}</small>
        </template>
      </el-table-column>
      <el-table-column label="核验状态" min-width="145">
        <template #default="{ row }">
          <span :class="{ expired: row.status === 'expired' }">{{ status[row.status] }}</span>
          <small v-if="row.checked">{{ displayTime(row.checked) }}</small>
        </template>
      </el-table-column>
      <el-table-column v-if="uid === undefined" label="绑定环境" width="116">
        <template #default="{ row }"><el-button text @click.stop="focus = row.id; result = ''">{{ row.bindings.length }} 个 · 查看</el-button></template>
      </el-table-column>
      <el-table-column v-else label="操作" width="90">
        <template #default="{ row }">
          <el-button text type="danger" :disabled="busy || loading || !customerEnvironment"
            @click="customerEnvironment && change('unbind', { ...customerEnvironment, current: row.current }, [row])">解绑</el-button>
        </template>
      </el-table-column>
    </el-table>
    <div v-if="uid === undefined" class="pool-actions">
      <small v-if="target && selectedRows.length > available.length">已绑定 {{ selectedRows.length - available.length }} 个，自动跳过</small>
      <el-select v-model="target" filterable placeholder="选择运行环境" aria-label="选择运行环境" :disabled="busy">
        <el-option v-for="env in environments" :key="env.id" :value="env.id" :label="envName(env)" :disabled="env.offline" />
      </el-select>
      <el-button type="primary" :loading="busy" :disabled="loading || !destination || !available.length || destination.offline"
        @click="destination && change('bind', destination, available)">绑定所选账号（{{ available.length }}）</el-button>
    </div>
    <el-dialog v-if="focused" :model-value="true" append-to-body width="min(520px, 92vw)" class="pool-bindings"
      :title="accountName(focused) + ' · 已绑定的运行环境'" @close="focus = ''">
      <el-alert v-if="error" :title="error" type="error" :closable="false" />
      <p v-if="result" class="pool-result" role="status">{{ result }}</p>
      <p v-if="!focused.bindings.length">暂无绑定</p>
      <div v-for="env in focused.bindings" :key="env.id" class="pool-row">
        <span>{{ envName(env) }}<small>{{ env.offline ? '暂时离线' : env.current ? '当前使用' : '已绑定' }}</small></span>
        <el-button text type="danger" :disabled="busy || loading || env.offline" @click="change('unbind', env, [focused])">解绑</el-button>
      </div>
    </el-dialog>
  </section>
</template>

<style scoped>
.pool { min-width: 0; overflow-wrap: anywhere; }
.pool-actions, .pool-row { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin: 12px 0; }
.pool-actions .el-select { width: min(100%, 360px); }
.pool-actions { justify-content: flex-end; }
.selectable-pool :deep(tbody tr) { cursor: pointer; }
.pool small { display: block; font-size: 12px; color: var(--el-text-color-secondary); }
.pool-result { white-space: pre-line; }
.pool-bindings { overflow-wrap: anywhere; }
.pool-row { border-top: 1px solid var(--el-border-color-lighter); padding-top: 10px; justify-content: space-between; }
.expired { color: var(--el-color-danger); }
</style>
