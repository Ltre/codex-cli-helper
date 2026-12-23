<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ElMessageBox } from 'element-plus';
import { displayTime } from './display-time';
import GeneratedImageCleanup from './GeneratedImageCleanup.vue';

const props = defineProps<{ id: number; username: string; environments: { id: string; label?: string; username?: string }[];
  request: (url: string, method?: string, body?: any) => Promise<any> }>();
const emit = defineEmits<{ close: [] }>();
const environment = ref(props.environments[0]?.id ?? ''), tab = ref('overview');
const snapshot = ref<any>(), history = ref<any[]>([]), plan = ref<any>();
const error = ref(''), selected = ref<string[]>([]), pending = ref(false), executing = ref(false), reload = ref(0);
const endpoint = computed(() => '/admin/accounts/' + props.id + '/home-storage/' + environment.value);
const format = (bytes: number | null | undefined) => bytes == null ? '—' : (bytes / 1024 ** 2).toFixed(2) + ' MiB';
watch([endpoint, reload], async (_, __, cleanup) => {
  let current = true;
  cleanup(() => { current = false; });
  snapshot.value = undefined; history.value = []; plan.value = undefined; selected.value = []; error.value = '';
  if (!environment.value) return;
  pending.value = true;
  try {
    const url = endpoint.value;
    const [scan, log] = await Promise.all([props.request(url), props.request(url + '/history')]);
    if (current) { snapshot.value = scan; history.value = log; }
  } catch (reason: any) { if (current) error.value = reason.message; }
  finally { if (current) pending.value = false; }
}, { immediate: true });
async function prepare() {
  pending.value = true; error.value = '';
  try { plan.value = await props.request(endpoint.value + '/plan', 'POST', { sessions: selected.value }); }
  catch (reason: any) { error.value = reason.message; }
  finally { pending.value = false; }
}
async function refreshHistory() {
  const url = endpoint.value;
  try {
    const records = await props.request(url + '/history');
    if (endpoint.value === url) history.value = records;
  } catch (reason: any) {
    if (endpoint.value === url) error.value = reason.message;
  }
}
async function execute() {
  if (!plan.value || executing.value) return;
  const url = endpoint.value, id = plan.value.id;
  try {
    await ElMessageBox.prompt('输入「永久删除」以确认清理所列主会话及可核对的关联数据。', '确认清理计划',
      { inputPattern: /^永久删除$/, inputErrorMessage: '请输入永久删除', confirmButtonText: '执行清理', cancelButtonText: '取消', type: 'warning' });
  } catch { return; }
  if (url !== endpoint.value || id !== plan.value?.id) return;
  executing.value = true; error.value = '';
  try {
    await props.request(url + '/execute', 'POST', { id, confirmation: '永久删除' });
    tab.value = 'history'; reload.value++;
  } catch (reason: any) { error.value = reason.message; }
  finally { executing.value = false; plan.value = undefined; }
}
async function vacuum(name: string) {
  const url = endpoint.value;
  try {
    await ElMessageBox.prompt('系统将核对活动进程，并在客户 HOME 之外保存一份完整备份。维护期间该运行环境的新任务和文件写入将暂停。请输入「确认回收」。', '回收 ' + name + ' 的空间',
      { inputPattern: /^确认回收$/, inputErrorMessage: '请输入确认回收', confirmButtonText: '备份并回收', cancelButtonText: '取消', type: 'warning' });
  } catch { return; }
  if (url !== endpoint.value || executing.value) return;
  executing.value = true; error.value = '';
  try {
    await props.request(url + '/database', 'POST', { name, confirmation: '确认回收' });
    tab.value = 'history'; reload.value++;
  } catch (reason: any) { error.value = reason.message; }
  finally { executing.value = false; }
}
</script>

<template>
  <el-dialog :model-value="true" fullscreen append-to-body title="HOME 存储维护" @close="emit('close')">
    <div class="home-storage" v-loading="pending || executing">
      <div class="home-top"><strong>{{ username }}</strong>
        <el-select v-model="environment" :disabled="executing" aria-label="运行环境" style="width: 16rem">
          <el-option v-for="env in environments" :key="env.id" :value="env.id" :label="[env.label, env.username].filter(Boolean).join(' · ') || env.id" />
        </el-select>
        <code>{{ snapshot?.home }}</code>
        <el-button :disabled="executing || pending" @click="reload++">重新扫描</el-button>
      </div>
      <el-alert v-if="error" :title="error" type="error" show-icon />
      <template v-if="snapshot">
        <el-alert v-if="snapshot.limited || snapshot.skipped.inaccessible || snapshot.skipped.mounts || snapshot.skipped.changed" type="warning"
          :title="'本次统计存在未扫描项。跨挂载 ' + snapshot.skipped.mounts + ' · 无法读取 ' + snapshot.skipped.inaccessible + (snapshot.skipped.changed ? ' · 扫描期间已变化 ' + snapshot.skipped.changed : '')" />
        <el-tabs v-model="tab">
          <el-tab-pane label="存储总览" name="overview">
            <div class="home-metrics">
              <div><span>HOME 已扫描占用</span><strong>{{ format(snapshot.size.allocated) }}</strong></div>
              <div v-for="(value, name) in snapshot.groups" :key="name"><span>{{ name }}</span><strong>{{ format(value.allocated) }}</strong></div>
            </div>
            <p>扫描于 {{ displayTime(snapshot.scanned) }} · 按已分配块统计，硬链接去重，跳过符号链接目标。</p>
            <h3>占用排行</h3>
            <el-table :data="snapshot.largest" empty-text="没有可列出的文件">
              <el-table-column prop="path" label="HOME 相对路径" min-width="320" />
              <el-table-column label="实际占用"><template #default="{ row }">{{ format(row.allocated) }}</template></el-table-column>
              <el-table-column label="逻辑大小"><template #default="{ row }">{{ format(row.logical) }}</template></el-table-column>
            </el-table>
          </el-tab-pane>
          <el-tab-pane label="分类清理" name="classes">
            <el-table :data="[
              { name: '网盘和工作目录', state: '受保护' },
              { name: '回收站', state: snapshot.trash + ' 条。可从前台确认清空。' },
              { name: '原生会话及可核对的关联数据', state: '在会话管理中选择清理。' },
            ]"><el-table-column prop="name" label="资源" /><el-table-column prop="state" label="可用操作" /></el-table>
            <GeneratedImageCleanup :key="environment" :endpoint="endpoint" :request="request" @completed="refreshHistory" />
          </el-tab-pane>
          <el-tab-pane label="会话管理" name="sessions">
            <el-button type="danger" plain :disabled="!selected.length || selected.length > 20" @click="prepare">预览清理计划</el-button>
            <el-table :data="snapshot.sessions" row-key="id" @selection-change="(rows: any[]) => selected = rows.map(row => row.id)">
              <el-table-column type="selection" :selectable="(row: any) => row.eligible" />
              <el-table-column type="expand"><template #default="{ row }"><div class="home-descendants">
                <p>原生标识 {{ row.nativeId || '—' }}</p>
                <div v-for="child in row.descendants" :key="child.id">{{ child.title }} · {{ format(child.bytes) }}</div>
              </div></template></el-table-column>
              <el-table-column prop="title" label="主会话" min-width="250" />
              <el-table-column label="最近活动" sortable prop="modified"><template #default="{ row }">{{ displayTime(row.modified) }}</template></el-table-column>
              <el-table-column label="含子代理逻辑大小" sortable prop="bytes"><template #default="{ row }">{{ format(row.bytes) }}</template></el-table-column>
              <el-table-column label="清理状态"><template #default="{ row }">{{ row.eligible ? '可选择' : '当前不可选' }}</template></el-table-column>
            </el-table>
          </el-tab-pane>
          <el-tab-pane label="数据库维护" name="databases">
            <p>空闲页乘以页大小是可回收量估计。空间回收需要离线独占检查和可恢复备份。</p>
            <el-table :data="snapshot.databases" empty-text="未发现可识别的 Codex 数据库">
              <el-table-column prop="name" label="数据库" min-width="190" />
              <el-table-column label="主库"><template #default="{ row }">{{ format(row.size) }}</template></el-table-column>
              <el-table-column label="WAL"><template #default="{ row }">{{ format(row.wal) }}</template></el-table-column>
              <el-table-column label="空闲页"><template #default="{ row }">{{ row.metadata?.freelist_count ?? '—' }}</template></el-table-column>
              <el-table-column label="预计可回收"><template #default="{ row }">{{ row.metadata ? format(row.metadata.freelist_count * row.metadata.page_size) : '—' }}</template></el-table-column>
              <el-table-column label="操作"><template #default="{ row }"><el-button type="danger" text :disabled="!row.metadata?.freelist_count || executing" @click="vacuum(row.name)">备份并回收</el-button></template></el-table-column>
            </el-table>
          </el-tab-pane>
          <el-tab-pane label="维护记录" name="history">
            <el-empty v-if="!history.length" description="暂无维护记录" />
            <details v-for="record in history" :key="record.id" open>
              <summary>{{ displayTime(record.started) }} · {{ record.finished ? '执行已结束' : '仍在执行或待核查' }}</summary>
              <p v-for="item in record.result" :key="item.id">{{ item.title }} · {{ item.status }} · {{ item.message }}</p>
            </details>
          </el-tab-pane>
        </el-tabs>
      </template>
    </div>
  </el-dialog>
  <el-dialog :model-value="!!plan" append-to-body title="会话清理计划" width="min(650px, 94vw)" @close="plan = undefined">
    <template v-if="plan"><p>计划有效至 {{ displayTime(plan.expires) }}。所列占用为会话文件逻辑大小。</p>
      <ul><li v-for="entry in plan.entries" :key="entry.id">{{ entry.title }} · {{ format(entry.bytes) }}</li></ul>
      <el-button type="danger" :loading="executing" @click="execute">确认永久删除</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.home-storage { min-height: 140px; max-width: 1300px; margin: auto; }
.home-top, .home-metrics { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-block-end: 12px; }
.home-metrics>div { flex: 1 1 150px; display: grid; gap: 8px; padding: 14px; border: 1px solid var(--app-line); border-radius: 8px; }
.home-metrics strong { font-size: 20px; color: #184d79; }
.home-descendants { padding: 10px 24px; }
</style>
