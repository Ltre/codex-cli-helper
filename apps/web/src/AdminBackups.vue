<script setup lang="ts">
import { onMounted, onUnmounted, reactive, ref } from 'vue';
import { ElMessageBox } from 'element-plus';
import BackupDestinationForm from './BackupDestinationForm.vue';

const props = defineProps<{ request: (url: string, method?: string, body?: unknown) => Promise<any> }>();
const kinds = ['core', 'user'] as const;
type Kind = typeof kinds[number];
type Destination = { kind: Kind; endpoint?: string; bucket?: string; accessKey?: string; region?: string; configured?: boolean };
type Job = { id: string; sequence: number; kind: Kind; status: 'running' | 'completed' | 'failed'; created: number;
  finished?: number; detail: string; files: number; total_files: number; bytes: number; total_bytes: number; residue: number };
type View = { destinations: Destination[]; active?: Job; history: Job[]; total: number; page: number; size: number };
const label = { core: '系统核心数据', user: '用户数据' };
const status = { running: '备份中', completed: '备份完成', failed: '备份失败' };
const jobKind = (row: Job) => label[row.kind];
const jobStatus = (row: Job) => status[row.status];
const destination = () => ({ endpoint: '', bucket: '', accessKey: '', secretKey: '', region: 'us-east-1', configured: false, edited: false });
const forms = reactive({ core: destination(), user: destination() });
const view = ref<View>();
const running = ref(''), message = ref(''), error = ref(''), key = ref('');
let disposed = false, version = 0, inFlight = 0, timer: ReturnType<typeof setInterval>;

const timestamp = (time?: number) => time ? new Date(time).toLocaleString('zh-CN', { hour12: false }) : '—';
const bytes = (value: number) => value.toLocaleString('zh-CN') + ' B';
const percentage = (row: Job) => row.status === 'completed' ? 100 : row.total_bytes
  ? Math.min(99, Math.floor(row.bytes * 100 / row.total_bytes)) : 0;
function apply(result: View) {
  view.value = result;
  for (const { kind, configured = false, endpoint = '', bucket = '', accessKey = '', region = 'us-east-1' } of result.destinations) {
    if (!forms[kind].edited) Object.assign(forms[kind], { configured, endpoint, bucket, accessKey, region });
  }
}
async function refresh(page = view.value?.page ?? 1) {
  const current = ++version;
  inFlight++;
  try {
    const result = await props.request('/admin/backups?page=' + page);
    if (!disposed && current === version) apply(result);
  } catch (cause: any) {
    if (!disposed && current === version) error.value = cause.message;
  } finally { inFlight--; }
}
async function perform(action: string, fn: () => Promise<void>) {
  if (running.value) return;
  running.value = action;
  message.value = error.value = '';
  try { await fn(); }
  catch (cause: any) { if (!disposed) error.value = cause.message; }
  finally { running.value = ''; }
}
async function save(kind: Kind) {
  const { endpoint, accessKey, secretKey, bucket, region } = forms[kind];
  await perform('save-' + kind, async () => {
    await props.request('/admin/backups/' + kind + '/destination', 'PUT', { endpoint, accessKey, secretKey, bucket, region });
    Object.assign(forms[kind], { secretKey: '', edited: false });
    await refresh();
    message.value = 'S3 连接已验证，配置已保存。';
  });
}
async function start(kind: Kind) {
  await perform('start-' + kind, async () => {
    await props.request('/admin/backups/' + kind + '/start', 'POST', {});
    await refresh(1);
  });
}
async function clean(row: Job) {
  try {
    await ElMessageBox.confirm('将删除这次失败任务已写入对象存储的分段和清单。', `清理备份 #${row.sequence}`,
      { type: 'warning', confirmButtonText: '清理残留垃圾', cancelButtonText: '取消' });
  } catch { return; }
  await perform('clean-' + row.id, async () => {
    await props.request('/admin/backups/' + row.id + '/cleanup', 'POST', {});
    await refresh();
    message.value = '该次备份的残留已清理。';
  });
}
async function showKey() {
  if (key.value) { key.value = ''; return; }
  await perform('key', async () => { key.value = (await props.request('/admin/backups/recovery-key', 'POST', {})).key; });
}
onMounted(() => {
  void refresh();
  timer = setInterval(() => { if (!inFlight && !document.hidden && (view.value?.active || !view.value) && !running.value) void refresh(); }, 2000);
});
onUnmounted(() => { disposed = true; clearInterval(timer); });
</script>

<template>
  <section class="admin-panel backup-panel">
    <div class="backup-destinations">
      <BackupDestinationForm v-for="kind in kinds" :key="kind" :title="label[kind]" :form="forms[kind]" :active="!!view?.active"
        :busy="!!running" :saving="running === 'save-' + kind" :starting="running === 'start-' + kind" @save="save(kind)" @start="start(kind)" />
    </div>
    <el-alert v-if="error || message" :type="error ? 'error' : 'success'" :title="error || message" :closable="false" show-icon class="backup-alert" />
    <div class="backup-progress">
      <div class="backup-title"><h2>当前备份</h2><el-button text @click="refresh()">刷新</el-button></div>
      <template v-if="view?.active">
        <p><el-tag>备份中</el-tag> {{ jobKind(view.active) }} · #{{ view.active.sequence }}</p>
        <p class="backup-detail">{{ view.active.detail }}</p>
        <el-progress :indeterminate="!view.active.total_files" :percentage="percentage(view.active)" />
        <p>{{ view.active.files }} / {{ view.active.total_files }} 个文件 · {{ bytes(view.active.bytes) }} / {{ bytes(view.active.total_bytes) }}</p>
      </template>
      <p v-else class="backup-detail">{{ view ? '暂无进行中的备份。' : '正在读取备份状态…' }}</p>
    </div>
    <div class="backup-title"><h2>备份历史</h2><el-button text :disabled="!!running" @click="showKey">{{ key ? '隐藏恢复密钥' : '查看恢复密钥' }}</el-button></div>
    <div v-if="key" class="backup-key">
      <p>请将恢复密钥另存至受保护的位置。恢复文件需要此密钥。</p>
      <el-input :model-value="key" aria-label="备份恢复密钥" readonly />
    </div>
    <el-table :data="view?.history ?? []" empty-text="暂无备份记录">
      <el-table-column label="序号 / 类型" min-width="150"><template #default="{ row }">#{{ row.sequence }} · {{ jobKind(row) }}</template></el-table-column>
      <el-table-column label="开始时间" min-width="170"><template #default="{ row }">{{ timestamp(row.created) }}</template></el-table-column>
      <el-table-column label="状态与明细" min-width="250"><template #default="{ row }">
        <el-tag :type="row.status === 'completed' ? 'success' : 'danger'">{{ jobStatus(row) }}</el-tag>
        <p class="backup-detail">{{ row.detail }}</p><p>{{ row.files }} / {{ row.total_files }} 个文件 · {{ bytes(row.bytes) }} / {{ bytes(row.total_bytes) }}</p>
      </template></el-table-column>
      <el-table-column label="操作" min-width="140"><template #default="{ row }">
        <el-button v-if="row.status === 'failed' && row.residue" text type="danger" :loading="running === 'clean-' + row.id" :disabled="!!running" @click="clean(row)">清理残留垃圾</el-button>
      </template></el-table-column>
    </el-table>
    <el-pagination v-if="view && view.total > view.size" class="backup-pages" small background layout="prev, pager, next"
      :page-size="view.size" :current-page="view.page" :total="view.total" @current-change="refresh" />
  </section>
</template>

<style scoped>
.backup-destinations { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:16px; }
.backup-panel h2 { margin:0; font-size:17px; }
.backup-title { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.backup-progress { margin:20px 0; padding:12px 16px; border-radius:12px; background:var(--el-fill-color-light); }
.backup-detail { overflow-wrap:anywhere; color:var(--el-text-color-secondary); }
.backup-key,.backup-alert,.backup-pages { margin-top:12px; }
.backup-key { margin-bottom:12px; }
@media (max-width:720px) { .backup-destinations { grid-template-columns:minmax(0,1fr); } }
</style>
