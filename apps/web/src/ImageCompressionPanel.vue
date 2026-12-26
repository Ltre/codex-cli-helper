<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';

type Entry = { path: string; name: string; version: string };
type Job = { id: string; source: string; destination: string | null; state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  total: number; done: number; skipped: number; fee: number; cancelling: boolean; error: string | null; directory: boolean };
const props = defineProps<{ request: (url: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<any>;
  visible: boolean; active: boolean }>();
const emit = defineEmits<{ navigate: [path: string]; showJobs: []; problem: [error: any] }>();
const jobs = ref<Job[]>([]), rate = ref<number>(), problem = ref('');
const dialog = ref<{ entry: Entry; id: string; selection?: Entry[] }>(), focusedJob = ref<string>();
const scale = ref(100), quality = ref(90), saving = ref(false);
const clearing = ref<string>();
const current = computed(() => jobs.value.find(job => job.id === focusedJob.value));
const states = { queued: '排队中', running: '正在压缩', done: '已完成', failed: '压缩失败', cancelled: '已取消' };
const activeJob = (job: Job) => job.state === 'queued' || job.state === 'running';
const directoryOf = (job: Job, path: string) => job.directory ? path : path.split('/').slice(0, -1).join('/');
let request: AbortController | undefined, timer: ReturnType<typeof setTimeout> | undefined;
const progress = (job: Job) => job.state === 'done' ? 100 : Math.min(100, Math.round(100 * (job.done + job.skipped) / Math.max(1, job.total)));
function stopPolling() { clearTimeout(timer); request?.abort(); request = undefined; }
async function readJobs() {
  if (request || !props.active) return;
  const attempt = new AbortController();
  request = attempt;
  try {
    const result = await props.request('/files/compression', 'GET', undefined, attempt.signal);
    if (attempt.signal.aborted) return;
    jobs.value = result.jobs;
    rate.value = result.rate;
    problem.value = '';
  } catch (error: any) { if (!attempt.signal.aborted) problem.value = error.message; }
  finally { if (request === attempt) request = undefined; }
}
async function refresh() {
  await readJobs();
  clearTimeout(timer);
  if (props.active && (props.visible || dialog.value || focusedJob.value)) timer = setTimeout(refresh, 2200);
}
watch([() => props.visible, () => props.active, dialog, focusedJob], () => {
  if (!props.active || !props.visible && !dialog.value && !focusedJob.value) stopPolling();
  else void refresh();
});
onUnmounted(stopPolling);
function open(entry: Entry) {
  scale.value = 100;
  quality.value = 90;
  problem.value = '';
  focusedJob.value = undefined;
  dialog.value = { entry, id: crypto.randomUUID() };
}
function openSelection(path: string, selection: Entry[]) {
  if (!props.active || !selection.length) return;
  open({ path, name: '已选 ' + selection.length + ' 项', version: '' });
  dialog.value!.selection = selection.map(({ path, name, version }) => ({ path, name, version }));
}
async function start() {
  if (!dialog.value || saving.value) return;
  const { entry, id, selection } = dialog.value;
  saving.value = true;
  problem.value = '';
  try {
    const job = await props.request('/files/compression', 'POST', { id, path: entry.path, version: entry.version,
      scale: scale.value, quality: quality.value, expectedRate: rate.value, ...(selection && { selection }) });
    jobs.value = [job, ...jobs.value.filter(row => row.id !== job.id)];
    focusedJob.value = job.id;
    dialog.value = undefined;
  } catch (error: any) { problem.value = error.message; emit('problem', error); }
  finally { saving.value = false; }
}
async function cancel(job: Job) {
  try {
    const updated = await props.request('/files/compression/' + job.id, 'DELETE');
    jobs.value = jobs.value.map(row => row.id === job.id ? updated : row);
  } catch (error: any) { problem.value = error.message; }
}
async function clearRecord(job: Job) {
  if (activeJob(job) || clearing.value) return;
  clearing.value = job.id;
  try {
    await props.request('/files/compression/' + job.id + '/record', 'DELETE');
    stopPolling();
    jobs.value = jobs.value.filter(row => row.id !== job.id);
    if (focusedJob.value === job.id) focusedJob.value = undefined;
    void refresh();
  } catch (error: any) { problem.value = error.message; }
  finally { clearing.value = undefined; }
}
function minimize() { focusedJob.value = undefined; emit('showJobs'); }
function closeDialog() { if (!saving.value) dialog.value = undefined; }
watch(() => props.active, active => { if (!active) { dialog.value = undefined; focusedJob.value = undefined; } });
defineExpose({ open, openSelection });
</script>

<template>
  <div v-if="visible" class="side-scroll compression-jobs">
    <el-alert v-if="problem && !dialog && !current" :title="problem" type="error" :closable="false" />
    <p v-else-if="!jobs.length">暂无压图任务。</p>
    <article v-for="job in jobs" :key="job.id" class="upload-result">
      <strong>{{ job.source.split('/').at(-1) }}</strong>
      <el-progress :percentage="progress(job)" :status="job.state === 'failed' ? 'exception' : undefined" />
      <small>{{ job.cancelling ? '正在取消' : states[job.state] }} · {{ job.done }} / {{ job.total }} 张<span v-if="job.skipped"> · 跳过 {{ job.skipped }} 张</span><span v-if="!activeJob(job)"> · {{ job.fee }}g</span></small>
      <p v-if="job.error">{{ job.error }}</p>
      <div>
        <el-button text @click="emit('navigate', directoryOf(job, job.source))">原目录</el-button>
        <el-button v-if="job.destination" text @click="emit('navigate', directoryOf(job, job.destination))">新目录</el-button>
        <el-button v-if="activeJob(job)" text type="danger" :disabled="job.cancelling" @click="cancel(job)">取消</el-button>
        <el-popconfirm title="清除此条压图记录？" placement="top" :width="190" confirm-button-text="确认"
          cancel-button-text="取消" :persistent="false" @confirm="clearRecord(job)">
          <template #reference>
            <el-button text :disabled="activeJob(job) || !!clearing" :loading="clearing === job.id">清除</el-button>
          </template>
        </el-popconfirm>
      </div>
    </article>
  </div>
  <el-dialog :model-value="!!dialog || !!current" append-to-body width="min(480px, 94vw)"
    title="批量压缩到JPG" :close-on-click-modal="!saving"
    :close-on-press-escape="!saving" :show-close="!saving" @close="closeDialog(); focusedJob = undefined">
    <template v-if="dialog">
      <p>{{ dialog.entry.name }}</p>
      <el-form label-position="top" @submit.prevent="start">
        <el-form-item :label="'缩小比例 ' + scale + '%'"><el-slider v-model="scale" :min="1" :max="100" aria-label="缩小比例" /></el-form-item>
        <el-form-item :label="'压缩质量 ' + quality + '%'"><el-slider v-model="quality" :min="1" :max="100" aria-label="压缩质量" /></el-form-item>
        <p v-if="rate !== undefined">每 5 张处理成功的图片消耗 {{ rate }}g，不足 5 张按一组计。</p>
        <el-alert v-if="problem" :title="problem" type="error" :closable="false" />
        <el-button type="primary" native-type="submit" :loading="saving">开始压缩</el-button>
        <el-button :disabled="saving" @click="closeDialog">取消</el-button>
      </el-form>
    </template>
    <template v-else-if="current">
      <p role="status">{{ current.cancelling ? '正在取消' : states[current.state] }} · {{ current.done }} / {{ current.total }} 张</p>
      <el-progress :percentage="progress(current)" :status="current.state === 'failed' ? 'exception' : undefined" />
      <p v-if="current.error">{{ current.error }}</p>
      <div class="compression-controls">
        <el-button @click="minimize">{{ activeJob(current) ? '最小化' : '查看压图任务' }}</el-button>
        <el-button v-if="activeJob(current)" type="danger" plain :disabled="current.cancelling" @click="cancel(current)">取消</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.compression-jobs { min-height: 0; overflow-y: auto; }
.compression-jobs article { margin-bottom: .45rem; }
.compression-jobs strong { overflow-wrap: anywhere; }
.compression-controls { margin-top: 1rem; }
</style>
