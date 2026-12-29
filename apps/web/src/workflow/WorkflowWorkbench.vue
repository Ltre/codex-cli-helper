<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import WorkflowParameters from './WorkflowParameters.vue';
import type { Template } from '../../../workflow/config';
import type { Artifact, Batch, Task } from '../../../workflow/store';
import { displayTime } from '../display-time';
import { cancelled } from '../browser-state';

const props = defineProps<{
  visible: boolean; environment: string;
  request: (endpoint: string, method?: string, data?: unknown, signal?: AbortSignal) => Promise<any>;
}>();
const emit = defineEmits<{ close: []; session: [environment: string, id: string]; directory: [environment: string, path: string] }>();
const config = ref<{ enabled: boolean; defaults: Template; overrides: (keyof Template)[]; environments: { id: string; label: string }[] }>();
const batches = ref<Batch[]>([]), report = ref<{ instance: Batch; tasks: Task[]; artifacts: Artifact[] }>();
const focused = ref(''), tab = ref('all'), editor = ref(false), pending = ref(false), error = ref(''), readError = ref('');
const draft = ref<Template>(), environment = ref(''), requestId = ref('');
const quote = ref<any>(), quotedDraft = ref('');
const selectedTask = computed(() => report.value?.tasks.find(task => task.id === tab.value));
const currentPlan = computed(() => JSON.stringify([environment.value, draft.value]));
const phases: Record<string, string> = {
  running: '执行中', closing: '收尾中', suspended: '因欠费暂停', done: '已完成', partial: '待处理',
  new: '待创建会话', ready: '等候执行', starting: '启动中', slot: '等待预约槽位', approve: '待审批', failed: '需要处理', stopped: '已停止',
  stable: '等待文件稳定', converting: '正在转换', processed: '已验证', available: '等待接收', missing: '服务器文件已不存在',
};
const formatted = (value: number) => new Intl.NumberFormat('zh-CN').format(value);
const displayed = computed(() => report.value?.artifacts.filter(item => tab.value === 'all' || item.task === tab.value) ?? []);

let update: ReturnType<typeof setTimeout> | undefined, controller: AbortController | undefined;
function stop() { clearTimeout(update); controller?.abort(); controller = undefined; }
async function refresh() {
  if (!props.visible) return;
  stop();
  const read = controller = new AbortController();
  const request = (path: string) => props.request(path, 'GET', undefined, AbortSignal.any([read.signal, AbortSignal.timeout(12_000)]));
  try {
    const [listing, setup] = await Promise.all([request('/instances'), config.value ? undefined : request('/configuration')]);
    if (read.signal.aborted) return;
    if (setup) config.value = setup;
    batches.value = listing.instances;
    if (!focused.value && batches.value.length) focused.value = batches.value[0].id;
    const id = focused.value;
    if (id) {
      const data = await request('/instances/' + id);
      if (!read.signal.aborted && focused.value === id) report.value = data;
    }
    readError.value = '';
  } catch (reason: any) {
    if (!read.signal.aborted && !cancelled(reason)) readError.value = reason.message;
  } finally {
    if (controller === read) update = setTimeout(refresh, 2600);
  }
}
function select(id: string) {
  if (focused.value === id) return;
  focused.value = id; tab.value = 'all'; report.value = undefined;
  void refresh();
}
async function run(action: () => Promise<void>) {
  if (pending.value) return;
  pending.value = true; error.value = '';
  try { await action(); }
  catch (reason: any) { if (!cancelled(reason)) error.value = reason.message; }
  finally { pending.value = false; }
}
function openEditor(previous?: Batch) {
  if (!config.value?.enabled) return;
  const defaults = config.value.defaults;
  draft.value = JSON.parse(JSON.stringify(previous
    ? Object.fromEntries(Object.entries(defaults).map(([key, base]) => [key, config.value!.overrides.includes(key as keyof Template) ? previous.config[key as keyof Template] : base]))
    : defaults));
  const preferred = previous?.environment ?? props.environment;
  environment.value = config.value.environments.find(item => item.id === preferred)?.id ?? config.value.environments[0]?.id ?? '';
  quote.value = undefined; quotedDraft.value = ''; requestId.value = crypto.randomUUID(); editor.value = true; error.value = '';
}
async function preflight() {
  await run(async () => {
    const input = currentPlan.value;
    quote.value = await props.request('/quote', 'POST', { environment: environment.value, config: draft.value });
    quotedDraft.value = input;
  });
}
async function create() {
  if (quotedDraft.value !== currentPlan.value || !quote.value?.allowed) return;
  await run(async () => {
    const value = await props.request('/instances', 'POST', { id: requestId.value, environment: environment.value, config: draft.value });
    editor.value = false;
    select(value.id);
  });
}
function action(command: string, task?: Task, value?: string) {
  const id = focused.value;
  void run(async () => {
    await props.request('/instances/' + id + '/actions', 'POST', { action: command, task: task?.id, value });
    await refresh();
  });
}
function openTask(task: Task) {
  if (task.session && report.value) emit('session', report.value.instance.environment, task.session);
}
function directory(path: string) {
  if (report.value) emit('directory', report.value.instance.environment, path);
}
watch(() => props.visible, active => { if (active) { config.value = undefined; void refresh(); } else stop(); }, { immediate: true });
onBeforeUnmount(stop);
</script>

<template>
  <section v-show="visible" class="workflow-workbench" role="dialog" aria-modal="true" aria-label="工作流工作台">
    <header class="workflow-top">
      <div><h1>工作流工作台</h1><span>生图专用工作流</span></div>
      <div class="workflow-actions">
        <el-button type="primary" :disabled="!config?.enabled" @click="openEditor()">创建实例</el-button>
        <el-button @click="emit('close')">返回工作台</el-button>
      </div>
    </header>
    <el-alert v-if="readError" :title="readError" type="warning" :closable="false" />
    <el-alert v-if="config && !config.enabled" title="此账号尚未启用工作流" type="info" :closable="false" />
    <div class="workflow-grid">
      <aside class="workflow-history" aria-label="工作流实例">
        <h2>实例</h2>
        <p v-if="!batches.length">暂无实例</p>
        <button v-for="batch in batches" :key="batch.id" type="button" :aria-current="focused === batch.id ? 'true' : undefined" @click="select(batch.id)">
          <strong>{{ batch.directory }}</strong>
          <small>{{ phases[batch.phase] }} · {{ displayTime(batch.created) }}</small>
        </button>
      </aside>
      <main v-if="report" class="workflow-detail">
        <div class="workflow-section-heading">
          <div><h2>{{ report.instance.directory }}</h2><span>{{ phases[report.instance.phase] }}</span></div>
          <div class="workflow-actions">
            <el-button v-if="report.instance.phase === 'suspended'" :disabled="pending" type="primary" @click="action('resume')">恢复生产</el-button>
            <el-button :disabled="!report.instance.rootReady || report.instance.cleaned" @click="directory(report.instance.directory)">打开批次目录</el-button>
            <el-button :disabled="!config?.enabled" @click="openEditor(report.instance)">复用参数</el-button>
          </div>
        </div>
        <el-alert v-if="report.instance.error" :title="report.instance.error" type="warning" :closable="false" />
        <el-tabs v-model="tab">
          <el-tab-pane label="全部会话" name="all" />
          <el-tab-pane v-for="task in report.tasks" :key="task.id" :name="task.id">
            <template #label>会话 {{ task.number }}<span v-if="task.phase === 'approve'" class="approval-dot" aria-label="待审批"></span></template>
          </el-tab-pane>
        </el-tabs>
        <div v-if="!selectedTask" class="workflow-sessions">
          <button v-for="task in report.tasks" :key="task.id" type="button" @click="tab = task.id">
            <strong>会话 {{ task.number }}</strong>
            <span>{{ phases[task.phase] }} · {{ task.message }}/{{ report.instance.config.messages.length }} 条消息</span>
            <small>{{ report.artifacts.filter(item => item.task === task.id && item.state === 'available').length }} 项已加入交付</small>
          </button>
        </div>
        <section v-else class="workflow-task">
          <h3>{{ selectedTask.title }}</h3>
          <p>{{ phases[selectedTask.phase] }} · {{ selectedTask.message }}/{{ report.instance.config.messages.length }} 条消息</p>
          <p v-if="selectedTask.phase === 'running' && selectedTask.nativeStatus">{{ selectedTask.nativeStatus }}</p>
          <p v-if="selectedTask.workspace" class="workflow-path">工作区 {{ selectedTask.workspace }}</p>
          <p v-if="selectedTask.error" role="status">{{ selectedTask.error }}</p>
          <p v-for="record in selectedTask.approvals" :key="record.message">消息 {{ record.message }} · {{ ({auto:'自动通过',approve:'已批准',reject:'已拒绝',expired:'审批超时'} as Record<string,string>)[record.result] }} · {{ displayTime(record.at) }}</p>
          <div class="workflow-actions">
            <el-button :disabled="!selectedTask.session" @click="openTask(selectedTask)">查看 Codex 会话</el-button>
            <el-button :disabled="!selectedTask.session || report.instance.cleaned" @click="directory(selectedTask.directory)">打开会话目录</el-button>
            <template v-if="selectedTask.phase === 'approve'">
              <el-button type="primary" :disabled="pending" @click="action('approve', selectedTask)">批准</el-button>
              <el-button type="danger" plain :disabled="pending" @click="action('reject', selectedTask)">拒绝</el-button>
            </template>
            <el-button v-if="selectedTask.phase === 'failed' && report.instance.phase !== 'suspended'" :disabled="pending" @click="action('retry', selectedTask)">重试会话任务</el-button>
            <el-select v-if="['ready', 'slot'].includes(selectedTask.phase)" :model-value="selectedTask.nextSlot ?? selectedTask.paid ?? selectedTask.route" :disabled="pending || report.instance.phase !== 'running'"
              aria-label="更改此会话的槽位策略" class="workflow-slot" @update:model-value="(mode: string) => action('slot', selectedTask, mode)">
              <el-option value="own" label="等待基础或租赁槽位" />
              <el-option value="reserve" label="预约公共备用槽位" />
              <el-option value="immediate" label="购买一次性任务槽位" />
              <el-option v-if="selectedTask.route === 'automatic'" value="automatic" label="自有槽位不足时自动购买" disabled />
            </el-select>
          </div>
        </section>
        <section v-if="displayed.length" class="workflow-artifacts">
          <h3>产物及交付</h3>
          <ul>
            <li v-for="item in displayed" :key="item.id">
              <code>{{ item.output || item.source }}</code><span>{{ item.stepError ? '复验暂未完成' : phases[item.state] }}</span>
              <el-button v-if="item.state === 'failed'" text :disabled="pending" @click="action('reprocess', report.tasks.find(task => task.id === item.task), item.id)">重新处理</el-button>
            </li>
          </ul>
        </section>
      </main>
      <main v-else class="workflow-empty"><p>选择实例查看会话、审批和交付进度。</p></main>
    </div>
    <el-alert v-if="error && !editor" :title="error" type="error" :closable="false" />
    <el-dialog v-model="editor" title="创建生图工作流" append-to-body width="min(820px, 96vw)" :close-on-click-modal="false">
      <div v-if="draft && config" class="workflow-editor">
        <label>运行环境
          <el-select v-model="environment" :disabled="pending">
            <el-option v-for="item in config.environments" :key="item.id" :label="item.label" :value="item.id" />
          </el-select>
        </label>
        <WorkflowParameters v-model="draft" :editable="config.overrides" />
        <el-alert v-if="error" :title="error" type="error" :closable="false" />
        <dl v-if="quote && quotedDraft === currentPlan" class="workflow-quote">
          <div><dt>本次预计奶粉</dt><dd>{{ formatted(quote.cost) }} g</dd></div>
          <div><dt>运行中实例预留</dt><dd>{{ formatted(quote.remaining) }} g</dd></div>
          <div><dt>账号当前余额</dt><dd>{{ formatted(quote.wallet.balance) }} g</dd></div>
          <div><dt>消息 / 槽位预计</dt><dd>{{ quote.billing.messages }} / {{ quote.billing.slots }} g</dd></div>
          <div><dt>ZIP / 传输预计</dt><dd>{{ quote.billing.zip }} / {{ quote.billing.transfer }} g</dd></div>
          <div><dt>预计占用 / 网盘剩余</dt><dd>{{ formatted(quote.bytes / 1e6) }} / {{ formatted(Math.floor(quote.storage.remaining / 1e6)) }} MB</dd></div>
          <div><dt>基础 / 有效租赁槽位</dt><dd>{{ quote.slots.base }} / {{ quote.slots.rentals.filter((slot: any) => slot.expires > quote.slots.now).length }}</dd></div>
          <div><dt>公共备用槽位 / 排队</dt><dd>{{ Math.max(0, quote.publicSlots.capacity - quote.publicSlots.occupied) }} / {{ quote.publicSlots.waiting }}</dd></div>
          <div><dt>一次性槽位价格</dt><dd>{{ quote.slotPrices.immediate }} g</dd></div>
        </dl>
        <el-alert v-if="quote && quotedDraft === currentPlan && !quote.allowed"
          :title="quote.reserveOk ? '奶粉余额、预留资源或网盘空间不足' : '后台收尾安全余量未设置或不足'" type="warning" :closable="false" />
      </div>
      <template #footer>
        <el-button :disabled="pending" @click="editor = false">取消</el-button>
        <el-button :loading="pending" :disabled="!environment" @click="preflight">资源预检</el-button>
        <el-button type="primary" :loading="pending" :disabled="!quote?.allowed || quotedDraft !== currentPlan" @click="create">确认启动</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.workflow-workbench {
  position: fixed; inset: 0; z-index: 1500; display: flex; flex-direction: column; overflow: auto;
  background: var(--app-bg, #f1f5fa); color: var(--app-text, #20334c);
}
.workflow-top { position:sticky; top:0; z-index:1; display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center;
  gap:12px; padding:18px clamp(14px,3vw,38px); background:var(--app-surface, #fff); border-bottom:1px solid var(--app-border, #dbe4ef); }
h1, h2, h3 { margin:0 0 5px; }
h1 { font-size:clamp(1.3rem,2.5vw,1.75rem); }
.workflow-actions { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
.workflow-actions .el-button + .el-button { margin-left:0; }
.workflow-grid { display:grid; grid-template-columns:minmax(190px, 270px) minmax(0,1fr); gap:16px; padding:18px clamp(14px,3vw,38px); }
.workflow-history, .workflow-detail, .workflow-empty { min-width:0; border-radius:12px; padding:16px;
  background:var(--app-surface, #fff); border:1px solid var(--app-border, #dbe4ef); }
.workflow-history { align-self:start; display:grid; gap:8px; max-height:calc(100dvh - 125px); overflow:auto; }
.workflow-history button, .workflow-sessions button { display:grid; gap:6px; text-align:left; background:transparent; color:inherit;
  border:1px solid var(--app-border, #dbe4ef); border-radius:8px; padding:10px; cursor:pointer; overflow-wrap:anywhere; }
.workflow-history button[aria-current=true] { border-color:var(--el-color-primary); }
.workflow-history small, .workflow-sessions small { color:var(--app-muted); }
.workflow-section-heading { display:flex; align-items:flex-start; flex-wrap:wrap; justify-content:space-between; gap:8px; }
.workflow-sessions { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(100%, 200px),1fr)); gap:10px; }
.approval-dot { display:inline-block; width:7px; height:7px; border-radius:50%; background:#e04a57; margin-left:7px; }
.workflow-slot { width:min(250px,100%); }
.workflow-path, code { overflow-wrap:anywhere; }
.workflow-artifacts { margin-top:18px; }
.workflow-artifacts ul { list-style:none; padding:0; }
.workflow-artifacts li { display:flex; gap:10px; justify-content:space-between; flex-wrap:wrap; padding-block:8px; border-top:1px solid var(--app-border, #dbe4ef); }
.workflow-editor { display:grid; gap:12px; }
.workflow-editor > label { display:grid; gap:6px; }
.workflow-quote { display:grid; grid-template-columns:repeat(auto-fit,minmax(155px,1fr)); margin:0; gap:10px; }
.workflow-quote div { padding:8px; border:1px solid var(--el-border-color); border-radius:6px; }
.workflow-quote dd { margin:4px 0 0; font-weight:600; }
@media (max-width:660px) {
  .workflow-grid { grid-template-columns:minmax(0,1fr); }
  .workflow-history { max-height:190px; }
}
</style>
