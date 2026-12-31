<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import WorkflowParameters from './WorkflowParameters.vue';
import { overrideKeys, type ModelOption, type Override, type Template } from '../../../workflow/config';
import type { Artifact, ArtifactReport, Batch, Task } from '../../../workflow/store';
import { displayTime } from '../display-time';
import { cancelled } from '../browser-state';

const props = defineProps<{
  visible: boolean; environment: string;
  request: (endpoint: string, method?: string, data?: unknown, signal?: AbortSignal) => Promise<any>;
}>();
const emit = defineEmits<{ close: []; session: [environment: string, id: string]; directory: [environment: string, path: string] }>();
const config = ref<{ enabled: boolean; defaults: Template; overrides: Override[]; environments: { id: string; label: string }[] }>();
const batches = ref<Batch[]>([]), report = ref<{ instance: Batch; tasks: Task[]; artifacts: ArtifactReport[] }>();
const focused = ref(''), tab = ref('all'), editor = ref(false), pending = ref(false), error = ref(''), readError = ref('');
const draft = ref<Template>(), environment = ref(''), requestId = ref('');
const editorMode = ref<'create' | 'view' | 'template'>('create'), templateList = ref(false);
const editedTemplate = ref(''), editedName = ref(''), unknownGeneration = ref(false), viewedEnvironment = ref('');
const models = ref<ModelOption[]>(), loadingModels = ref(false), modelError = ref('');
const templates = ref<string[]>([]), selectedTemplate = ref(''), templateName = ref(''), naming = ref(false), saved = ref('');
const quote = ref<any>(), quotedDraft = ref('');
const approvals = ref<{ batch: string; directory: string; task: string; number: number; message: number; expiresAt?: number }[]>([]);
const questions = ref<{ task: string; directory: string; number: number; session: string; environment: string }[]>([]);
const taskPanel = ref<HTMLElement>();
let approvalTarget = '';
const selectedTask = computed(() => report.value?.tasks.find(task => task.id === tab.value));
const currentPlan = computed(() => JSON.stringify([environment.value, draft.value]));
const phases: Record<string, string> = {
  running: '执行中', closing: '收尾中', suspended: '因欠费暂停', done: '已完成', partial: '待处理',
  new: '待创建会话', ready: '等候执行', starting: '启动中', slot: '等待预约槽位', approve: '待审批', failed: '需要处理', stopped: '已停止',
  stable: '等待文件稳定', queued: '等待重新处理', converting: '正在处理', processed: '图片处理完成', available: '等待接收', missing: '服务器文件已不存在',
};
const formatted = (value: number) => new Intl.NumberFormat('zh-CN').format(value);
const displayed = computed(() => report.value?.artifacts.filter(item => tab.value === 'all' || item.task === tab.value) ?? []);
const artifactPending = (item: Artifact) => ['stable', 'queued', 'converting'].includes(item.state) || !!item.checkPending;
const canReprocess = (item: Artifact) => item.state !== 'missing' && !artifactPending(item) && (item.state === 'failed' || !!item.original || !!item.stepError);
const retryable = computed(() => report.value?.artifacts.filter(canReprocess).length ?? 0);
const retryProgress = computed(() => {
  const current = report.value;
  if (!current?.instance.retry) return;
  const ids = new Set(current.instance.retry.artifacts);
  const items = current.artifacts.filter(item => ids.has(item.id)), done = items.filter(item => !artifactPending(item));
  return { total: ids.size, done: done.length, originals: done.filter(item => item.original).length,
    failed: done.filter(item => item.state === 'failed' || item.stepError || item.state === 'missing').length };
});
function artifactLabel(item: ArtifactReport) {
  if (item.checkPending) return '等待成品检查';
  if (item.stepError) return '成品检查未通过';
  if (item.state === 'available' && item.received) return item.original ? '原图已接收' : '本地已接收';
  if (item.original && item.state === 'available') return '原图已加入交付队列';
  if (item.original && item.state === 'processed') return '原图待检查和交付';
  if (item.state === 'failed') return '需要重新处理';
  return phases[item.state];
}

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
    approvals.value = listing.approvals ?? [];
    questions.value = listing.questions ?? [];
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
function select(id: string, nextTab = 'all') {
  tab.value = nextTab;
  if (focused.value === id) return;
  focused.value = id; report.value = undefined;
  void refresh();
}
function openApproval(batch: string, task: string) {
  editor.value = false; templateList.value = false;
  approvalTarget = task;
  select(batch, task);
  if (selectedTask.value?.id === task) void showApproval(task);
}
async function showApproval(task: string) {
  if (approvalTarget !== task) return;
  approvalTarget = '';
  await nextTick();
  taskPanel.value?.scrollIntoView({ block: 'nearest' });
  taskPanel.value?.focus({ preventScroll: true });
}
watch(() => selectedTask.value?.id, task => { if (task) void showApproval(task); });
async function run(action: () => Promise<void>) {
  if (pending.value) return;
  pending.value = true; error.value = '';
  try { await action(); }
  catch (reason: any) { if (!cancelled(reason)) error.value = reason.message; }
  finally { pending.value = false; }
}
function openEditor(previous?: Batch) {
  void run(async () => {
    const setup = await props.request('/configuration') as NonNullable<typeof config.value>;
    config.value = setup;
    if (!setup.enabled) return;
    const { defaults, overrides, environments } = setup;
    const plan = { ...defaults };
    if (previous) {
      for (const key of overrideKeys) if (overrides.includes(key)) Object.assign(plan, { [key]: previous.config[key] });
      plan.generation = previous.config.generation ?? defaults.generation;
    }
    const response = await props.request('/templates');
    templates.value = response.templates;
    selectedTemplate.value = ''; templateName.value = ''; naming.value = false; saved.value = '';
    draft.value = JSON.parse(JSON.stringify(plan));
    const preferred = previous?.environment ?? props.environment;
    environment.value = environments.find(item => item.id === preferred)?.id ?? environments[0]?.id ?? '';
    quote.value = undefined; quotedDraft.value = ''; requestId.value = crypto.randomUUID(); editorMode.value = 'create'; editor.value = true;
  });
}
function viewParameters(batch: Batch) {
  error.value = '';
  unknownGeneration.value = !batch.config.generation;
  draft.value = JSON.parse(JSON.stringify({ ...batch.config, generation: batch.config.generation ?? { model: '', effort: '', fast: false } }));
  viewedEnvironment.value = config.value?.environments.find(item => item.id === batch.environment)?.label ?? batch.environment;
  editorMode.value = 'view'; editor.value = true;
}
function openTemplates() {
  void run(async () => {
    const { templates: names } = await props.request('/templates');
    templates.value = names; templateList.value = true;
  });
}
function editTemplate(name: string) {
  void run(async () => {
    const [setup, item] = await Promise.all([props.request('/configuration'), props.request('/templates/item?' + new URLSearchParams({ name }))]);
    config.value = setup;
    draft.value = item.config;
    editedTemplate.value = editedName.value = name;
    environment.value = setup.environments.find((item: { id: string }) => item.id === props.environment)?.id ?? setup.environments[0]?.id ?? '';
    editorMode.value = 'template'; editor.value = true; templateList.value = false;
  });
}
function updateTemplate() {
  void run(async () => {
    const { name } = await props.request('/templates/item', 'PUT', { previous: editedTemplate.value, name: editedName.value, config: draft.value });
    templates.value = templates.value.map(item => item === editedTemplate.value ? name : item);
    editor.value = false; templateList.value = true;
  });
}
function saveTemplate() {
  void run(async () => {
    if (!templateName.value.trim()) return;
    const { name } = await props.request('/templates', 'POST', { name: templateName.value, config: draft.value });
    templates.value = [...templates.value, name].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    selectedTemplate.value = name; templateName.value = ''; naming.value = false;
    saved.value = `已保存模板「${name}」`;
  });
}
function useTemplate() {
  void run(async () => {
    if (!selectedTemplate.value) return;
    const { config: plan } = await props.request('/templates/item?' + new URLSearchParams({ name: selectedTemplate.value }));
    draft.value = plan; quote.value = undefined; quotedDraft.value = '';
    saved.value = `已套用模板「${selectedTemplate.value}」`;
  });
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
function retryAll() { action('reprocess-all', undefined, crypto.randomUUID()); }
function openTask(task: Task) {
  if (task.session && report.value) emit('session', report.value.instance.environment, task.session);
}
function directory(path: string) {
  if (report.value) emit('directory', report.value.instance.environment, path);
}
watch(() => props.visible, active => { if (active) { config.value = undefined; void refresh(); } else stop(); }, { immediate: true });
watch([editor, environment, editorMode], async ([open, target, mode], _, onCleanup) => {
  models.value = undefined; modelError.value = ''; loadingModels.value = false;
  if (!open || !target || mode === 'view') return;
  const read = new AbortController();
  onCleanup(() => read.abort());
  loadingModels.value = true;
  try {
    const { models: list } = await props.request('/models?' + new URLSearchParams({ environment: target }), 'GET', undefined,
      AbortSignal.any([read.signal, AbortSignal.timeout(30_000)]));
    if (!read.signal.aborted) models.value = list;
  } catch (reason: any) {
    if (!read.signal.aborted) modelError.value = reason.message || '暂时无法读取此运行环境的模型，请重新选择运行环境。';
  } finally {
    if (!read.signal.aborted) loadingModels.value = false;
  }
});
onBeforeUnmount(stop);
</script>

<template>
  <section v-show="visible" class="workflow-workbench" role="dialog" aria-modal="true" aria-label="流式工作台">
    <header class="workflow-top">
      <div><h1>流式工作台</h1><span>生图专用工作流</span></div>
      <div class="workflow-actions">
        <el-button :disabled="!config?.enabled || pending" @click="openTemplates">模板列表</el-button>
        <el-button type="primary" :disabled="!config?.enabled || pending" @click="openEditor()">创建实例</el-button>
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
            <el-button @click="viewParameters(report.instance)">查看参数</el-button>
            <el-button :disabled="!config?.enabled" @click="openEditor(report.instance)">复用参数</el-button>
          </div>
        </div>
        <el-alert v-if="report.instance.error" :title="report.instance.error" type="warning" :closable="false" />
        <p v-if="report.instance.config.generation" class="workflow-generation">
          {{ report.instance.config.generation.model }} · {{ report.instance.config.generation.effort }} · 闪电加速{{ report.instance.config.generation.fast ? '开' : '关' }}
        </p>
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
        <section v-else ref="taskPanel" tabindex="-1" class="workflow-task">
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
            <template v-if="config?.enabled && report.instance.phase === 'running' && ['ready', 'slot'].includes(selectedTask.phase)">
              <el-button v-if="selectedTask.paid || selectedTask.nextSlot !== 'own'" :disabled="pending"
                @click="action('slot', selectedTask, 'own')">仅等待基础/租赁任务槽位</el-button>
              <el-button v-if="selectedTask.paid !== 'reserve' && selectedTask.nextSlot !== 'reserve'" :disabled="pending"
                @click="action('slot', selectedTask, 'reserve')">预约公共备用任务槽位</el-button>
              <el-popconfirm v-if="selectedTask.paid !== 'immediate' && selectedTask.nextSlot !== 'immediate'" title="确认购买一次性任务槽位？"
                confirm-button-text="购买" cancel-button-text="取消" @confirm="action('slot', selectedTask, 'immediate')">
                <template #reference><el-button :disabled="pending">购买一次性任务槽位</el-button></template>
              </el-popconfirm>
            </template>
          </div>
        </section>
        <section v-if="report.artifacts.length" class="workflow-artifacts">
          <div class="workflow-section-heading">
            <h3>产物及交付</h3>
            <el-button v-if="retryable || retryProgress" :disabled="pending || !retryable || report.instance.cleaned || !!retryProgress && retryProgress.done < retryProgress.total"
              @click="retryAll">一键处理全部</el-button>
          </div>
          <div v-if="retryProgress" class="workflow-image-progress" role="status">
            <progress :value="retryProgress.done" :max="retryProgress.total" aria-label="批量处理进度" />
            <span>处理 {{ retryProgress.done }} / {{ retryProgress.total }} · 原图 {{ retryProgress.originals }} · 待核对 {{ retryProgress.failed }}</span>
          </div>
          <ul>
            <li v-for="item in displayed" :key="item.id">
              <div class="workflow-artifact-file"><code>{{ item.output || item.source }}</code>
                <small v-if="item.error || item.stepError">{{ item.error || '无法核对服务器文件版本或内容。' }}</small>
              </div>
              <span>{{ artifactLabel(item) }}</span>
              <el-button v-if="canReprocess(item)" text :disabled="pending || report.instance.cleaned"
                @click="action('reprocess', report.tasks.find(task => task.id === item.task), item.id)">重新处理</el-button>
            </li>
          </ul>
        </section>
      </main>
      <main v-else class="workflow-empty"><p>选择实例查看会话、审批和交付进度。</p></main>
    </div>
    <Teleport to="body">
      <TransitionGroup v-if="visible" name="workflow-approval" tag="aside" class="workflow-approval-tray" aria-label="工作流通知" aria-live="polite">
        <article v-for="notice in questions" :key="'question:' + notice.task" class="workflow-approval">
          <div><strong>Codex 等待回答 · 会话 {{ notice.number }}</strong><p>{{ notice.directory }}</p></div>
          <el-button type="primary" plain @click="emit('session', notice.environment, notice.session)">打开会话</el-button>
        </article>
        <article v-for="notice in approvals" :key="notice.task + ':' + notice.message" class="workflow-approval">
          <div><strong>需要审批 · 会话 {{ notice.number }}</strong><p>{{ notice.directory }} · 第 {{ notice.message }} 条消息</p>
            <small v-if="notice.expiresAt">审批截止 {{ displayTime(notice.expiresAt) }}</small>
          </div>
          <el-button type="primary" plain @click="openApproval(notice.batch, notice.task)">查看审批</el-button>
        </article>
      </TransitionGroup>
    </Teleport>
    <el-alert v-if="error && !editor && !templateList" :title="error" type="error" :closable="false" />
    <el-dialog v-model="templateList" title="工作流模板" append-to-body width="min(520px, 96vw)">
      <el-alert v-if="error" :title="error" type="error" :closable="false" />
      <p v-if="!templates.length">还没有保存工作流模板。</p>
      <ul v-else class="workflow-template-list">
        <li v-for="name in templates" :key="name"><span>{{ name }}</span>
          <el-button :disabled="pending" @click="editTemplate(name)">编辑或重命名</el-button>
        </li>
      </ul>
    </el-dialog>
    <el-dialog v-model="editor" :title="editorMode === 'view' ? '实例参数' : editorMode === 'template' ? '编辑工作流模板' : '创建生图工作流'"
      append-to-body width="min(820px, 96vw)" :close-on-click-modal="false">
      <div v-if="draft && config" class="workflow-editor">
        <fieldset v-if="editorMode === 'create'" class="workflow-templates">
          <legend>工作流模板</legend>
          <div class="workflow-template-row">
            <el-select v-model="selectedTemplate" aria-label="选择工作流模板" placeholder="选择工作流模板" :disabled="pending || !templates.length">
              <el-option v-for="name in templates" :key="name" :label="name" :value="name" />
            </el-select>
            <el-button :disabled="pending || !selectedTemplate" @click="useTemplate">套用模板</el-button>
            <el-button :disabled="pending" @click="naming = !naming; saved = ''">另存为工作流模板</el-button>
          </div>
          <form v-if="naming" class="workflow-template-row" @submit.prevent="saveTemplate">
            <el-input v-model="templateName" aria-label="模板名称" placeholder="填写模板名称" maxlength="80" :disabled="pending" />
            <el-button type="primary" native-type="submit" :disabled="pending || !templateName.trim()">保存模板</el-button>
            <el-button :disabled="pending" @click="naming = false">取消</el-button>
          </form>
          <p v-if="saved" class="workflow-template-status" role="status">{{ saved }}</p>
        </fieldset>
        <label v-if="editorMode === 'template'">模板名称 <el-input v-model="editedName" aria-label="模板名称" maxlength="80" /></label>
        <label v-if="editorMode === 'view'">运行环境 <el-input :model-value="viewedEnvironment" disabled /></label>
        <label v-else>{{ editorMode === 'template' ? '加载模型列表的运行环境' : '运行环境' }}
          <el-select v-model="environment" :disabled="pending">
            <el-option v-for="item in config.environments" :key="item.id" :label="item.label" :value="item.id" />
          </el-select>
        </label>
        <el-alert v-if="modelError" :title="modelError" type="warning" :closable="false" />
        <WorkflowParameters v-model="draft" :editable="config.overrides" :models="models" :loading-models="loadingModels"
          :read-only="editorMode === 'view'" :generation-unknown="editorMode === 'view' && unknownGeneration" />
        <el-alert v-if="error" :title="error" type="error" :closable="false" />
        <dl v-if="editorMode === 'create' && quote && quotedDraft === currentPlan" class="workflow-quote">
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
        <el-alert v-if="editorMode === 'create' && quote && quotedDraft === currentPlan && !quote.allowed"
          :title="quote.reserveOk ? '奶粉余额、预留资源或网盘空间不足' : '后台收尾安全余量未设置或不足'" type="warning" :closable="false" />
      </div>
      <template #footer>
        <el-button v-if="editorMode === 'view'" @click="editor = false">关闭</el-button>
        <template v-else-if="editorMode === 'template'">
          <el-button :disabled="pending" @click="editor = false; templateList = true">返回模板列表</el-button>
          <el-button type="primary" :loading="pending" :disabled="!editedName.trim()" @click="updateTemplate">保存修改</el-button>
        </template>
        <template v-else>
          <el-button :disabled="pending" @click="editor = false">取消</el-button>
          <el-button :loading="pending" :disabled="!environment" @click="preflight">资源预检</el-button>
          <el-button type="primary" :loading="pending" :disabled="!quote?.allowed || quotedDraft !== currentPlan" @click="create">确认启动</el-button>
        </template>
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
.workflow-generation { color:var(--app-muted); margin:8px 0; overflow-wrap:anywhere; }
.workflow-path, code { overflow-wrap:anywhere; }
.workflow-artifacts { margin-top:18px; }
.workflow-artifacts ul { list-style:none; padding:0; }
.workflow-artifacts li { display:flex; gap:10px; justify-content:space-between; flex-wrap:wrap; padding-block:8px; border-top:1px solid var(--app-border, #dbe4ef); }
.workflow-artifact-file { display:grid; flex:1 1 220px; min-width:0; gap:5px; }
.workflow-artifact-file small { color:var(--app-muted); overflow-wrap:anywhere; }
.workflow-image-progress { display:flex; flex-wrap:wrap; align-items:center; gap:10px; margin-block:8px; color:var(--app-muted); }
.workflow-image-progress progress { width:min(100%, 200px); accent-color:var(--el-color-primary); }
.workflow-approval-tray { position:fixed; inset-block-start:clamp(56px,8vh,100px); inset-inline-end:clamp(10px,2vw,28px); z-index:3100;
  display:grid; gap:8px; width:min(420px, calc(100vw - 20px)); max-height:46dvh; overflow:auto; overscroll-behavior:contain; }
.workflow-approval { display:flex; gap:10px; align-items:center; justify-content:space-between; padding:12px;
  color:var(--app-text, #20334c); background:var(--app-surface, #fff); border:1px solid var(--el-color-warning); border-inline-start-width:4px;
  border-radius:8px; box-shadow:0 6px 20px #15243823; }
.workflow-approval p { margin:4px 0; overflow-wrap:anywhere; }
.workflow-approval small { color:var(--app-muted); }
.workflow-approval-enter-active, .workflow-approval-leave-active { transition:transform .25s ease, opacity .25s ease; }
.workflow-approval-enter-from, .workflow-approval-leave-to { transform:translateX(100%); opacity:0; }
@media (prefers-reduced-motion:reduce) { .workflow-approval-enter-active, .workflow-approval-leave-active { transition:none; } }
.workflow-template-list { display:grid; gap:8px; margin:0; padding:0; list-style:none; }
.workflow-template-list li { display:flex; align-items:center; justify-content:space-between; gap:10px;
  padding:8px; border-bottom:1px solid var(--el-border-color); overflow-wrap:anywhere; }
.workflow-editor { display:grid; gap:12px; }
.workflow-editor > label { display:grid; gap:6px; }
.workflow-templates { min-width:0; margin:0; padding:10px 12px 12px; border:1px solid var(--el-border-color); border-radius:8px; }
.workflow-templates legend { padding-inline:4px; font-weight:600; }
.workflow-template-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; }
.workflow-template-row .el-select, .workflow-template-row .el-input { flex:1 0 min(100%, 180px); width:auto; min-width:0; }
.workflow-template-row .el-button + .el-button { margin-left:0; }
.workflow-template-row + .workflow-template-row { margin-top:8px; }
.workflow-template-status { margin:8px 0 0; overflow-wrap:anywhere; }
.workflow-quote { display:grid; grid-template-columns:repeat(auto-fit,minmax(155px,1fr)); margin:0; gap:10px; }
.workflow-quote div { padding:8px; border:1px solid var(--el-border-color); border-radius:6px; }
.workflow-quote dd { margin:4px 0 0; font-weight:600; }
@media (max-width:660px) {
  .workflow-grid { grid-template-columns:minmax(0,1fr); }
  .workflow-history { max-height:190px; }
}
</style>
