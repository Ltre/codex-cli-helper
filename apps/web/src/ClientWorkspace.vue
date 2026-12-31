<script setup lang="ts">
import { computed, defineAsyncComponent, h, nextTick, onActivated, onDeactivated, onMounted, onUnmounted, reactive, ref, shallowRef, useId, watch } from 'vue';
import { isApprovalPolicy, type ApprovalPolicy } from '../../../packages/approval-policy';
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import { io, type Socket } from 'socket.io-client';
import { ElMessageBox, ElNotification } from 'element-plus';
import QuotaBadge from './QuotaBadge.vue';
import CodexSignIn from './CodexSignIn.vue';
import PromptLibrary from './PromptLibrary.vue';
import ComposerGlow from './ComposerGlow.vue';
import RuleLibrary from './RuleLibrary.vue';
import BatchFileDialog from './BatchFileDialog.vue';
import SessionWorkspaceFiles from './SessionWorkspaceFiles.vue';
import MessageGallery from './MessageGallery.vue';
import ImageCompressionPanel from './ImageCompressionPanel.vue';
import ComposerOutputDirectory from './ComposerOutputDirectory.vue';
import ConversationQuestion from './ConversationQuestion.vue';
import CachedImage from './CachedImage.vue';
import { clearMediaCache } from './media-cache';
const UploadFilePreview = defineAsyncComponent(() => import('./UploadFilePreview.vue'));
import { filePrompt, filePromptOptions, type PromptItem } from './prompts';
import { displayTime } from './display-time';
import { cancelled, remember, remembered, sessionAborted } from './browser-state';
import { endUploadBatch, uploadChunks, type UploadedFile } from './chunk-transfer';
import { useMobileTabSwipe } from './mobile-tab-swipe';
import { imagePreviewLink, localReferenceLink, mergeTranscript, replyImages, sessionTitlePreview, uploadDownloadLink, type ConversationMessage, type ConversationStep, type InputPrompt, type LiveTurn, type PreviewAttempt, type RuleMessage } from './conversation-content';
const emit = defineEmits<{ wallet: [value: { balance: number; available: number }]; storageLimit: []; rechargeNeeded: [] }>();
const props = defineProps<{
  request: (url: string, method?: string, body?: any, signal?: AbortSignal) => Promise<any>;
  csrf: string;
  accountId: number;
  environment: string;
  environmentLabel?: string;
  authRevision?: number;
  covered?: boolean;
  compactComposer?: boolean;
}>();
const error = ref('');
const isActive = ref(false);
let activation = 0;
let confirmations = 0;
async function whileActive<T>(prompt: Promise<T>) {
  const current = activation;
  confirmations++;
  try {
    const result = await prompt;
    if (current !== activation || !isActive.value) throw sessionAborted();
    return result;
  } finally { confirmations--; }
}
function notifyMilkShortage(title: string, message: string, duration = 10000) {
  if (!isActive.value) return;
  emit('rechargeNeeded');
  void nextTick(() => {
    if (isActive.value) ElNotification({ title, message, type: 'error', position: 'bottom-right', duration, customClass: 'milk-shortage-notification' });
  });
}
let alive = true;
let opened = false;
function scoped(url: string) {
  return url + (url.includes('?') ? '&' : '?') + 'environment=' + encodeURIComponent(props.environment);
}
const api = (url: string, method?: string, body?: any, signal?: AbortSignal) => {
  if (!alive) return Promise.reject(sessionAborted());
  return props.request(scoped(url), method, body, signal);
};
const available = ref(false);
const fileInput = ref<HTMLInputElement>();
const promptLibrary = ref<InstanceType<typeof PromptLibrary>>();
const ruleLibrary = ref<InstanceType<typeof RuleLibrary>>();
function openComposerMenu(command: 'prompts' | 'rules' | 'file') {
  if (command === 'prompts') void promptLibrary.value?.show();
  else if (command === 'rules') ruleLibrary.value?.show();
  else fileInput.value?.click();
}
const files = ref<any[]>([]), directory = ref(''), sessions = ref<any[]>([]), selected = ref('');
const previewFile = ref<{ path: string; name: string; version?: string }>();
const batchFile = ref<{ items: any[]; operation: 'copy' | 'move' | 'trash' }>();
function beginBatch(operation: 'copy' | 'move' | 'trash') {
  const items = files.value.filter(file => checked.value.includes(file.path) && !file.unsupported);
  if (items.length) batchFile.value = { items, operation };
}
function batchFinished(paths: string[]) {
  if (!paths.length) return;
  ElNotification({ title: '文件操作完成', message: `已处理 ${paths.length} 项`, type: 'success', position: 'bottom-right' });
  void run(refreshFiles);
}
function openFile(file: any) {
  if (file.directory) void run(() => navigateDirectory(file.path));
  else if (file.size < 10_000_000) previewFile.value = file;
}
function openWebview(path: string) {
  void run(async () => {
    if (matchMedia('(display-mode: standalone)').matches ||
        (navigator as Navigator & { standalone?: boolean }).standalone === true) {
      // Installed mobile apps can hand a new window to a browser with a separate cookie store.
      const { url } = await api('/files/webview', 'POST', { path });
      if (alive && isActive.value) window.location.assign(url);
      return;
    }
    const tab = window.open('about:blank', '_blank');
    if (!tab) throw new Error('浏览器阻止了新标签页，请允许弹出后重试');
    tab.opener = null;
    try {
      const { url } = await api('/files/webview', 'POST', { path });
      tab.location.replace(url);
    } catch (error) { tab.close(); throw error; }
  });
}
const events = ref<ConversationMessage[]>([]), cursor = ref(0), generation = ref(''), uploadRoot = ref('');
type UploadRow = { id: string; file?: File; name: string; progress: number; state: 'waiting' | 'sending' | 'done' | 'failed'; result?: UploadedFile; error?: string; draft?: string; order: number; directory?: string; batch?: { id: string; expected: number; started: boolean } };
type Attachment = { path: string; name: string; image: boolean; order: number };
type Draft = { text: string; attachments: Attachment[]; baseOutputDir?: string; withdrawnBaseOutputDir?: string | null };
const uploads = ref<UploadRow[]>([]), trash = ref<any[]>([]), showingUploads = ref(false);
const fileBreadcrumb = ref<HTMLElement>();
watch([fileBreadcrumb, directory], ([bar], _, cleanup) => {
  if (!bar) return;
  const reveal = () => { bar.scrollLeft = bar.scrollWidth; };
  reveal();
  const resize = new ResizeObserver(reveal);
  resize.observe(bar);
  cleanup(() => resize.disconnect());
}, { flush: 'post' });
const storageKey = 'session:' + props.accountId + ':' + props.environment;
const drafts = reactive(new Map<string,Draft>());
const draftKey = (session: string) => 'codex-draft:' + storageKey + ':' + session;
function draftFor(session: string) {
  if (!drafts.has(session)) {
    let draft = remembered<Draft>(storageKey + ':draft:' + session, { text: '', attachments: [] });
    try { draft = JSON.parse(sessionStorage.getItem(draftKey(session)) ?? 'null') ?? draft; } catch { /* A draft is available in memory. */ }
    const saved = sessions.value.find(row => row.id === session)?.baseOutputDir;
    if (saved !== undefined) draft.baseOutputDir = saved ?? undefined;
    drafts.set(session, draft);
  }
  return drafts.get(session)!;
}
function saveDraft(session: string) {
  const value = draftFor(session);
  try { sessionStorage.setItem(draftKey(session), JSON.stringify(value)); } catch { /* A draft is available in memory. */ }
}
function draftOutputDirectory(value: Draft) {
  // A withdrawn message can have explicitly had no directory, even if one is now selected.
  return value.withdrawnBaseOutputDir === undefined ? value.baseOutputDir : value.withdrawnBaseOutputDir ?? undefined;
}
const baseOutputDir = computed(() => draftFor(selected.value).baseOutputDir);
const baseDirectoryPicker = ref<string>();
watch(selected, () => { baseDirectoryPicker.value = undefined; });
function applyBaseOutputDir(session: string, directory: string | null) {
  const source = draftFor(session);
  source.baseOutputDir = directory ?? undefined;
  const row = sessions.value.find(item => item.id === session);
  if (row) row.baseOutputDir = directory;
  saveDraft(session);
}
async function setBaseOutputDir(value?: string, session = selected.value) {
  if (session !== selected.value || contextLocked.value) return;
  const source = draftFor(session);
  const prior = source.baseOutputDir;
  if (prior !== undefined) {
    const effect = value === undefined
      ? '清除后，该会话停止自动下载。桌面端已下载的产物会保留。'
      : prior === value ? '仍使用当前目录继续同步。'
        : '旧基准目录将停止同步。桌面端会将旧产物移动到该运行环境的旧版目录，再接收新产物。';
    try {
      await whileActive(ElMessageBox.confirm(effect, value === undefined ? '清除产物保存基准目录' : '重新指定产物保存基准目录',
        { type: 'warning', confirmButtonText: '确认', cancelButtonText: '取消' }));
    } catch { return; }
  }
  if (session !== selected.value || contextLocked.value || source.baseOutputDir !== prior) return;
  await run(async () => {
    const known = sessions.value.find(item => item.id === session)?.baseOutputDir;
    const directory = session ? (await api('/sessions/' + session + '/output-directory', 'PUT', { path: value ?? null, expected: known })).baseOutputDir : value ?? null;
    applyBaseOutputDir(session, directory);
    source.withdrawnBaseOutputDir = undefined;
    saveDraft(session);
    if (selected.value === session) baseDirectoryPicker.value = undefined;
  });
}
const draft = computed({ get: () => draftFor(selected.value).text, set: text => { draftFor(selected.value).text = text; saveDraft(selected.value); } });
const attachments = computed(() => draftFor(selected.value).attachments);
const initialPreference = remembered<{ model: string; effort: string; fast: boolean; policy?: ApprovalPolicy }>(storageKey + ':new-preferences', { model: '', effort: '', fast: false });
const sending = ref(false), composerError = ref(''), sessionNotice = ref(''), modelList = ref<any[]>([]), model = ref(initialPreference.model), effort = ref(initialPreference.effort), modelError = ref('');
const fastTurn = ref(initialPreference.fast);
const defaultPolicy = remembered<Exclude<ApprovalPolicy, 'full'>>(storageKey + ':policy', 'request');
const policy = ref<ApprovalPolicy>(isApprovalPolicy(initialPreference.policy) ? initialPreference.policy : defaultPolicy);
const quota = ref<any>(), quotaError = ref(''), live = ref<LiveTurn>();
const activeProgressLabel = computed(() => live.value?.progress.reduce((label, step) =>
  !step.done && step.label !== '正在处理' ? step.label : label, '') || '等待 Codex 提供处理摘要');
const pendingSubmission = shallowRef<{ session: string; rows: ConversationMessage[]; live?: LiveTurn }>();
const submissionHere = computed(() => pendingSubmission.value?.session === selected.value ? pendingSubmission.value : undefined);
const queuedLive = computed(() => submissionHere.value ? submissionHere.value.live : live.value);
const finishedTurns = ref<LiveTurn[]>([]);
const rulePreview = ref<{ mode: 'rules' | 'prompt'; message: RuleMessage }>();
const defaultModel = ref('');
const selectedModel = computed(() => modelList.value.find(m => m.model === model.value));
const deletingSessions = reactive(new Set<string>());
const removedSessions = new Set<string>();
let accountDataRevision = 0;
async function loadModels() {
  const revision = accountDataRevision;
  try {
    const result = await api('/models');
    if (revision !== accountDataRevision) return;
    modelList.value = result.models;
    defaultModel.value = result.defaultModel ?? '';
    if (!model.value || !selectedModel.value) {
      model.value = defaultModel.value;
      effort.value = selectedModel.value?.defaultEffort || '';
    }
    modelError.value = '';
  } catch (error: any) { if (revision === accountDataRevision) modelError.value = error.message; }
}
let quotaRevision = 0;
async function loadQuota() {
  const revision = accountDataRevision;
  const request = ++quotaRevision;
  try {
    const result = await api('/quota');
    if (revision !== accountDataRevision || request !== quotaRevision) return;
    if (credentialGeneration && result.credentialGeneration && result.credentialGeneration !== credentialGeneration) {
      quota.value = undefined;
      void readBinding();
      return;
    }
    quota.value = result; quotaError.value = '';
  } catch (error: any) { if (revision === accountDataRevision && request === quotaRevision) quotaError.value = error.message; }
}
const creatingSession = ref(false);
const draftSessionId = ':creating:';
let createdSession: { id: string; title: string; modified: string } | undefined;
async function newSession() {
  if (creatingSession.value || sending.value) return;
  const previous = selected.value;
  const body = previous ? {} : { preferences: preferenceBody(), baseOutputDir: draftFor('').baseOutputDir };
  creatingSession.value = true;
  sessionNotice.value = '';
  const placeholder = { id: draftSessionId, title: '新会话', modified: new Date().toISOString() };
  const index = sessions.value.findIndex(row => !row.pinned);
  sessions.value.splice(index === -1 ? sessions.value.length : index, 0, placeholder);
  void choose(draftSessionId);
  try {
    const result = await api('/sessions', 'POST', body);
    createdSession = { ...placeholder, id: result.id };
    sessions.value = sessions.value.filter(row => row.id !== draftSessionId);
    applySessions(sessions.value);
    if (selected.value === draftSessionId) await choose(result.id);
    sessionNotice.value = '新会话已创建。';
    void refreshSessions().catch(() => {});
  } catch (cause: any) {
    if (selected.value === draftSessionId) void choose(previous);
    if (!cancelled(cause)) error.value = cause.message || '新建会话失败，请重试';
  } finally {
    creatingSession.value = false;
    sessions.value = sessions.value.filter(row => row.id !== draftSessionId);
    drafts.delete(draftSessionId);
  }
}
async function pinSession(s: any) { await run(async () => { await api('/sessions/' + s.id + '/pin', 'PUT', { pinned: !s.pinned }); await refreshSessions(); sessionNotice.value = s.pinned ? '已取消置顶。' : '会话已置顶。'; }); }
const workspacePicker = ref<{ id: string; path: string }>();
let workspacePickerVersion = 0;
function openSessionWorkspace(id: string) {
  const version = ++workspacePickerVersion;
  void run(async () => {
    const response = await api('/sessions/' + id + '/workspace');
    if (version === workspacePickerVersion && isActive.value) workspacePicker.value = { id, path: response.path ?? '' };
  });
}
function workspaceTree(url: string, method?: string, body?: unknown) {
  return api('/sessions/workspace-tree' + (url.startsWith('/files?') ? url.slice('/files'.length) : ''), method, body);
}
async function chooseWorkspace(path: string) {
  const picker = workspacePicker.value;
  if (!picker || !isActive.value) return;
  const endpoint = '/sessions/' + picker.id + '/workspace';
  let result = await api(endpoint, 'PUT', { path });
  if (result.migration && workspacePicker.value === picker && isActive.value) {
    const { from, to, entries, token } = result.migration;
    const message = h('div', { style: { minWidth: '0', overflowWrap: 'anywhere' } }, [
      h('p', ['将 ', h('code', from), ' 中的以下项目迁移到 ', h('code', to), '。']),
      h('ul', { style: { maxHeight: 'min(240px, 35vh)', overflowY: 'auto', paddingInlineStart: '1.5em' } },
        entries.map((entry: { name: string; directory: boolean }) => h('li', { key: entry.name }, entry.name + (entry.directory ? '（含全部子项）' : '')))),
    ]);
    try {
      await whileActive(ElMessageBox.confirm(message, '确认迁移工作区', { type: 'warning', confirmButtonText: '确认迁移', cancelButtonText: '取消' }));
    } catch (error) {
      if (error === 'cancel' || error === 'close' || cancelled(error)) return;
      throw error;
    }
    if (workspacePicker.value !== picker || !isActive.value) return;
    result = await api(endpoint, 'PUT', { path, confirmation: token });
  }
  if (typeof result.path !== 'string' || workspacePicker.value !== picker || !isActive.value) return;
  const row = sessions.value.find(session => session.id === picker.id);
  if (row) row.workspace = result.path;
  workspacePicker.value = undefined;
  sessionNotice.value = result.migrated ? '已迁移文件并设置工作区目录。' : '已设置工作区目录。';
}
async function deleteSession(s: any) {
  if (deletingSessions.has(s.id)) return;
  const outputs = typeof s.baseOutputDir === 'string' || draftFor(s.id).baseOutputDir !== undefined;
  const text = '永久删除“' + s.title + '”及其派生子会话？Codex原始会话记录也会删除，无法恢复。' +
    (outputs ? ' 此会话的产物将停止同步，桌面端已下载的产物会保留。' : '');
  try { await whileActive(ElMessageBox.confirm(text, '删除Codex会话', { type: 'warning', confirmButtonText: '永久删除', cancelButtonText: '取消' })); } catch { return; }
  await run(async () => {
    if (deletingSessions.has(s.id) || removedSessions.has(s.id)) return;
    deletingSessions.add(s.id);
    let removed = '会话已删除。';
    try {
      try {
        const result = await api('/sessions/' + s.id, 'DELETE');
        if (result.warning) removed = result.warning;
        void clearMediaCache(props.accountId);
      } catch (error: any) {
        if (!error.message?.includes('从 Web 列表移除') || !isActive.value) throw error;
        deletingSessions.delete(s.id);
        try { await whileActive(ElMessageBox.confirm(error.message, '移除 Web 列表条目', { confirmButtonText: '仅从列表移除', cancelButtonText: '取消' })); }
        catch { return; }
        deletingSessions.add(s.id);
        await api('/sessions/' + s.id + '/hide', 'POST');
        removed = '已从 Web 列表移除。原始记录保留。';
      }
      removedSessions.add(s.id);
      sessions.value = sessions.value.filter(session => session.id !== s.id);
      drafts.delete(s.id); remember(storageKey + ':draft:' + s.id, undefined);
      try { sessionStorage.removeItem(draftKey(s.id)); } catch { /* In-memory draft was removed. */ }
      sessionNotice.value = removed;
      if (selected.value === s.id) await choose('');
      void refreshSessions().catch(() => {});
    } finally { deletingSessions.delete(s.id); }
  });
}
const closedQuestions = reactive(new Set<string>());
const questionKey = (session: string, turn: string | undefined, prompt: InputPrompt) => JSON.stringify([session, turn ?? '', prompt.id]);
async function answerPrompt(prompt: InputPrompt, values: Record<string, string>, questionTurn?: string) {
  const id = selected.value, expectedTurnId = live.value?.turnId;
  if (!id || (live.value?.busy && (!expectedTurnId || questionTurn && expectedTurnId !== questionTurn)))
    throw new Error('当前回合已变化，请重新核对问题');
  const path = '/sessions/' + id;
  const localKey = questionKey(id, questionTurn ?? expectedTurnId, prompt);
  try {
    if (questionTurn && !prompt.native) {
      const text = prompt.questions.map(q => q.question + '\n' + values[q.id]).join('\n\n');
      const result = await api(path + '/messages', 'POST', { mode: live.value?.busy ? 'steer' : 'queue',
        expectedTurnId: questionTurn, questionId: prompt.id, text, operationId: crypto.randomUUID(),
        ...(credentialGeneration && { authGeneration: credentialGeneration }) });
      if (!result.accepted) throw new Error('未收到回答确认，请核对会话');
      if (id === selected.value && result.state) setLive(result.state);
    } else {
      const result = await api(path + '/questions', 'POST', { id: prompt.id, expectedTurnId, values });
      if (id === selected.value && result.state) setLive(result.state);
    }
  } catch (error: any) {
    if (error?.code !== 'QUESTION_RESOLVED') throw error;
  }
  closedQuestions.add(localKey);
  if (id === selected.value) void readHistory(true);
}
async function sendMessage(steer = false) {
  if (!steer && ['waiting', 'starting'].includes(paidSlot.value?.state || '')) return;
  if (!available.value || selected.value === draftSessionId || loadingPreferences.value || savingPreferences.value || sending.value || pendingAttachments.value || (!draft.value.trim() && !attachments.value.length)) return;
  const expectedTurnId = live.value?.turnId;
  if (steer && (!live.value?.busy || !expectedTurnId)) return;
  resetRecall();
  slotOffer.value = undefined;
  const useFast = fastTurn.value;
  sending.value = true; composerError.value = '';
  let id = selected.value;
  pendingSubmission.value = { session: id, rows: transcript.value, live: live.value };
  let source = draftFor(id);
  const text = source.text, currentAttachments = source.attachments.slice(), modelId = model.value, intensity = effort.value;
  const baseDirectory = draftOutputDirectory(source), withdrawnBaseDirectory = source.withdrawnBaseOutputDir;
  const strategy = policy.value;
  const message = { text, images: currentAttachments.filter(i => i.image).map(i => i.path), files: currentAttachments.filter(i => !i.image).map(i => i.path), policy: strategy, fast: useFast,
    operationId: crypto.randomUUID(), baseOutputDir: withdrawnBaseDirectory === null ? null : baseDirectory,
    ...(credentialGeneration && { authGeneration: credentialGeneration }),
    mode: steer ? 'steer' : 'queue', ...(steer ? { expectedTurnId } : {}),
    ...(modelId ? { model: modelId } : {}), ...(intensity ? { effort: intensity } : {}) };
  try {
    if (!id) {
      const r = await api('/sessions', 'POST', { preferences: preferenceBody(), baseOutputDir: source.baseOutputDir });
      id = r.id;
      if (!selected.value && source.text === text && source.attachments.length === currentAttachments.length &&
          source.attachments.every((item, index) => item.path === currentAttachments[index].path) &&
          source.withdrawnBaseOutputDir === withdrawnBaseDirectory && draftOutputDirectory(source) === baseDirectory) {
        drafts.set(id, { ...source, text, attachments: currentAttachments.slice() });
        drafts.delete(''); remember(storageKey + ':draft:', undefined);
        try { sessionStorage.removeItem(draftKey('')); } catch { /* In-memory draft was removed. */ }
        source = draftFor(id); saveDraft(id);
        pendingSubmission.value = { session: id, rows: [] };
        void choose(id);
      }
      void run(refreshSessions);
    }
    const result: { accepted?: boolean; state?: LiveTurn } = await api('/sessions/' + id + '/messages', 'POST', message);
    if (!result.accepted) throw new Error('未收到发送确认，请核对会话后重试');
    if (source.text === text) source.text = '';
    if (source.withdrawnBaseOutputDir === withdrawnBaseDirectory) source.withdrawnBaseOutputDir = undefined;
    source.attachments = source.attachments.filter(item => !currentAttachments.some(sent => sent.path === item.path));
    saveDraft(source === draftFor(id) ? id : '');
    if (id === selected.value) {
      following.value = true;
      if (result.state) setLive(result.state);
      watchLive();
    }
  } catch (e: any) {
    if (cancelled(e)) return;
    if (e.code === 'TASK_SLOTS_FULL' && id === selected.value) {
      slotOffer.value = { session: id, id: crypto.randomUUID(), message, withdrawnBaseDirectory };
    }
    if (e.status === 409 && /Codex 登录状态/.test(e.message)) { available.value = false; void signIn.value?.retry(); }
    if (id === selected.value || !selected.value) composerError.value = e.message;
    if (e.code === 'MILK_INSUFFICIENT') notifyMilkShortage('消息未发送', e.message);
    else if (isActive.value && e.code !== 'TASK_SLOTS_FULL') ElNotification({ title: '消息未发送', message: e.message, type: 'error', position: 'bottom-right', duration: 10000 });
  }
  finally { pendingSubmission.value = undefined; sending.value = false; }
}
const slotOffer = ref<{ session: string; id: string; message: { text: string; files: string[]; images: string[]; baseOutputDir?: string | null }; withdrawnBaseDirectory?: string | null }>();
const paidSlot = ref<{ id: string; kind: string; state: string; failure?: string }>();
const applyingSlot = ref(false);
const paidSlotPrices = ref({ reserve: 2, immediate: 80 });
const applyingSlotKind = ref<'reserve' | 'immediate'>();
const submittedSlots = new Map<string, NonNullable<typeof slotOffer.value>>();
let slotReadAt = 0;
watch(selected, () => { slotOffer.value = undefined; paidSlot.value = undefined; slotReadAt = 0; });
async function readPaidSlot() {
  const session = selected.value, now = Date.now();
  if (!session || now - slotReadAt < 2000) return;
  slotReadAt = now;
  try {
    const result = await api('/sessions/' + session + '/paid-slot');
    if (session === selected.value) {
      paidSlot.value = result.slot;
      if (result.prices) paidSlotPrices.value = result.prices;
      const submitted = submittedSlots.get(session);
      if (submitted && result.slot?.id === submitted.id && ['active', 'done', 'failed', 'cancelled'].includes(result.slot.state)) {
        submittedSlots.delete(session);
        if (['active', 'done'].includes(result.slot.state)) {
          const source = draftFor(session);
          if (source.text === submitted.message.text) source.text = '';
          if (source.withdrawnBaseOutputDir === submitted.withdrawnBaseDirectory) source.withdrawnBaseOutputDir = undefined;
          source.attachments = source.attachments.filter(item => ![...submitted.message.files, ...submitted.message.images].includes(item.path));
          saveDraft(session);
          following.value = true;
        }
      }
    }
  } catch { /* A transient read error does not change the last confirmed status. */ }
}
async function requestPaidSlot(kind: 'reserve' | 'immediate') {
  const offer = slotOffer.value;
  if (!offer || applyingSlot.value) return;
  applyingSlot.value = true;
  try {
    const expectedPrice = paidSlotPrices.value[kind];
    if (kind === 'immediate') await whileActive(ElMessageBox.confirm('花费 ' + expectedPrice + 'g 奶粉，立即为本次任务创建临时槽位？', '立即执行确认',
      { confirmButtonText: '确认执行', cancelButtonText: '取消' }));
    if (offer.session !== selected.value || offer !== slotOffer.value) return;
    const source = draftFor(offer.session);
    if (source.text !== offer.message.text || draftOutputDirectory(source) !== (offer.message.baseOutputDir ?? undefined) ||
        source.withdrawnBaseOutputDir !== offer.withdrawnBaseDirectory || source.attachments.length !== offer.message.files.length + offer.message.images.length ||
        source.attachments.some(file => ![...offer.message.files, ...offer.message.images].includes(file.path))) {
      composerError.value = '输入内容已修改，请重新发送后再预约。'; slotOffer.value = undefined; return;
    }
    applyingSlotKind.value = kind;
    const result = await api('/sessions/' + offer.session + '/paid-slot', 'POST', { id: offer.id, kind, message: offer.message, expectedPrice });
    submittedSlots.set(offer.session, offer);
    if (offer.session === selected.value) { paidSlot.value = result.slot; slotOffer.value = undefined; composerError.value = ''; }
  } catch (error: any) {
    if (error !== 'cancel' && error !== 'close' && !cancelled(error)) composerError.value = error.message;
    if (error?.code === 'MILK_INSUFFICIENT') notifyMilkShortage('消息未发送', error.message);
  } finally { applyingSlot.value = false; applyingSlotKind.value = undefined; }
}
async function cancelPaidSlot() {
  if (!paidSlot.value || !selected.value) return;
  await run(async () => {
    await api('/sessions/' + selected.value + '/paid-slot', 'DELETE', { id: paidSlot.value!.id });
    slotReadAt = 0; await readPaidSlot();
  });
}
async function stopReply() { await run(async () => { await api('/sessions/' + selected.value + '/stop', 'POST', {}); }); }
const queueChanging = ref(false);
const withdrawWarning = ref(false), withdrawing = ref(false);
async function controlQueue(operation: 'retry' | 'clear' | 'steer' | 'withdraw', entryId?: string) {
  if (queueChanging.value) return;
  const id = selected.value;
  const source = draftFor(id);
  withdrawWarning.value = false;
  if (operation === 'withdraw' && (source.text || source.attachments.length || pendingAttachments.value)) {
    withdrawWarning.value = true;
    return;
  }
  withdrawing.value = operation === 'withdraw';
  queueChanging.value = true;
  try {
    await run(async () => {
      const result = await api('/sessions/' + id + '/queue', 'POST', { operation, entryId, expectedTurnId: live.value?.turnId });
      if (operation === 'withdraw') {
        source.text = [result.text, source.text].filter(Boolean).join('\n\n');
        source.withdrawnBaseOutputDir = result.baseOutputDir ?? null;
        for (const item of result.attachments ?? []) referenceFile({ ...item, name: item.path.split('/').at(-1) }, id);
        saveDraft(id);
      }
      const state = await api('/sessions/' + id + '/live');
      if (id === selected.value) setLive(state);
    });
  } finally { queueChanging.value = false; withdrawing.value = false; }
}

const mobileTabs = [
  { id: 'sessions', label: '列表', icon: 'M9 6h11M9 12h11M9 18h11M4 6h1M4 12h1M4 18h1' },
  { id: 'conversation', label: '会话', icon: 'M20 11.5a7.5 7.5 0 0 1-7.5 7.5H5l1.3-3.2A7.5 7.5 0 1 1 20 11.5ZM9 11h7' },
  { id: 'files', label: '文件', icon: 'M3.5 7h6l2 2h9v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7Z' },
] as const;
const mobileTab = ref<(typeof mobileTabs)[number]['id']>('sessions'), checked = ref<string[]>([]);
const currentTitle = computed(() => sessions.value.find(s => s.id === selected.value)?.title || '选择会话');
const titleBox = ref<HTMLElement>(), titleText = ref<HTMLElement>(), titleOverflow = ref(false);
watch([titleBox, titleText, currentTitle], ([box, text], _, cleanup) => {
  if (!box || !text) return;
  const measure = () => { titleOverflow.value = text.offsetWidth > box.clientWidth; };
  const observer = new ResizeObserver(measure);
  observer.observe(box); observer.observe(text); measure();
  cleanup(() => observer.disconnect());
}, { flush: 'post' });
const scrolling = ref({ sessions: false, files: false });
const scrollTimers: Partial<Record<'sessions' | 'files', ReturnType<typeof setTimeout>>> = {};
function showScrollThumb(panel: 'sessions' | 'files') {
  if (!narrow.value || mobileTab.value !== panel) return;
  scrolling.value[panel] = true;
  clearTimeout(scrollTimers[panel]);
  scrollTimers[panel] = setTimeout(() => { scrolling.value[panel] = false; }, 1000);
}
const { viewport, track, narrow, pageOffset, showTab, startSwipe, moveSwipe, endSwipe, suppressSwipeClick } =
  useMobileTabSwipe(mobileTabs.map(tab => tab.id), mobileTab);
const crumbs = computed(() => directory.value.split('/').filter(Boolean).map((name, i, all) => ({ name, path: all.slice(0, i + 1).join('/') })));
const sortProfile = remembered(storageKey + ':file-sort', { order: 'time', ascending: false, priority: 0 });
const fileOrder = ref<'time' | 'name'>(sortProfile?.order === 'name' ? 'name' : 'time'), fileAscending = ref(sortProfile?.ascending === true);
const filePriority = ref([1, 2].includes(sortProfile?.priority) ? sortProfile.priority : 0);
watch([fileOrder, fileAscending, filePriority], ([order, ascending, priority]) =>
  remember(storageKey + ':file-sort', { order, ascending, priority }));
const priorityLabels = ['取消优先排列', '目录优先', '文件优先'];
const fileCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const sortedFiles = computed(() => files.value.slice().sort((a, b) => {
  const group = Number(!!b.directory) - Number(!!a.directory);
  if (filePriority.value && group) return filePriority.value === 1 ? group : -group;
  const byName = fileCollator.compare(a.name, b.name);
  const order = fileOrder.value === 'name' ? byName : (Date.parse(a.uploadedAt || a.modified) - Date.parse(b.uploadedAt || b.modified)) || byName;
  return fileAscending.value ? order : -order;
}));
const previewableFiles = computed(() => sortedFiles.value.filter(file => !file.directory && !file.unsupported && file.size < 10_000_000 &&
  !/\.(zip|7z|tar|gz|exe|dll|bin|pdf|docx|xlsx|pptx)$/i.test(file.name)));
const previewPosition = computed(() => previewableFiles.value.findIndex(file => file.path === previewFile.value?.path));
function switchPreview(direction: number) {
  if (previewPosition.value < 0) return;
  const file = previewableFiles.value[previewPosition.value + direction];
  if (file) previewFile.value = file;
}
let socket: Socket | undefined, timer: ReturnType<typeof setInterval> | undefined, lastHistoryRead = 0;
const availableMilk = ref<number>();
let lastPresence = 0;
function activity() {
  if (!isActive.value || !socket?.connected || Date.now() - lastPresence < 1600) return;
  lastPresence = Date.now();
  socket.emit('workspace.active');
}
onMounted(() => window.addEventListener('codex-workspace-active', activity));
onUnmounted(() => window.removeEventListener('codex-workspace-active', activity));
let historyController: AbortController | undefined, logController: AbortController | undefined;
let liveController: AbortController | undefined, liveTimer: ReturnType<typeof setTimeout> | undefined;
let liveSession = '';
const historyWarning = ref('');
const historyLoaded = ref(false);
let transientHistoryFailures = 0;
function transientHistory(error: any) {
  return error instanceof TypeError || error?.name === 'TimeoutError' || [502, 503, 504].includes(error?.status);
}
const panelMode = ref<'files' | 'trash' | 'compression' | 'subagents' | 'workspace'>('files');
const sessionWorkspace = computed(() => sessions.value.find(session => session.id === selected.value)?.workspace);
watch(sessionWorkspace, path => {
  if (!path && panelMode.value === 'workspace') panelMode.value = 'files';
});
const compression = ref<InstanceType<typeof ImageCompressionPanel>>();
type MenuFile = { path: string; name: string; version: string; directory: boolean; unsupported?: boolean; realPath: string };
const fileMenu = ref<{ file: MenuFile; x: number; y: number }>();
function beginFileMenuBatch(operation: 'copy' | 'move') {
  const file = fileMenu.value?.file;
  fileMenu.value = undefined;
  if (file && !file.unsupported) batchFile.value = { items: [file], operation };
}
let holdFileTimer: ReturnType<typeof setTimeout> | undefined, fileOrigin: { x: number; y: number } | undefined, fileLongPress = 0;
const fileHolding = ref(false);
function openFileMenu(event: MouseEvent, file: MenuFile) {
  if (file.unsupported) return;
  event.preventDefault();
  const origin = (event.currentTarget as HTMLElement | null)?.getBoundingClientRect();
  fileMenu.value = { file, x: Math.max(6, Math.min(event.clientX || origin?.left || 0, innerWidth - 185)),
    y: Math.max(6, Math.min(event.clientY || origin?.top || 0, innerHeight - 265)) };
}
function clearFileHold() { clearTimeout(holdFileTimer); fileOrigin = undefined; fileHolding.value = false; }
function holdFile(event: PointerEvent, file: MenuFile) {
  clearFileHold();
  if (event.pointerType !== 'touch' || file.unsupported) return;
  fileHolding.value = true;
  fileOrigin = { x: event.clientX, y: event.clientY };
  holdFileTimer = setTimeout(() => { fileLongPress = Date.now(); openFileMenu(event, file); }, 550);
}
function moveFileHold(event: PointerEvent) {
  if (fileOrigin && Math.hypot(event.clientX - fileOrigin.x, event.clientY - fileOrigin.y) > 8) clearFileHold();
}
const imageCandidates = (file: MenuFile) => file.directory || /\.(?:png|jpe?g|webp|gif|avif|tiff?|bmp)$/i.test(file.name);
function compressionDirectory(target: string) {
  void run(async () => {
    await navigateDirectory(target);
    showingUploads.value = false;
    panelMode.value = 'files';
    if (narrow.value) showTab('files');
  });
}
defineExpose({ openSession: choose, openUploadDirectory: compressionDirectory });
watch(panelMode, () => { fileMenu.value = undefined; clearFileHold(); });
onUnmounted(clearFileHold);
const subagents = ref<{ id: string; nativeId?: string; title: string; marker: string; revision?: string; state?: string }[]>([]);
const hasSubagents = computed(() => subagents.value.length > 0 || sessions.value.some(session => session.id === selected.value && session.hasSubagents) ||
  live.value?.progress.some(step => step.agent || step.label.startsWith('协作操作')) === true);
const subagentMessages = ref<ConversationMessage[]>([]);
const currentAgent = ref('');
const agentBefore = ref<number | null>(null), agentGeneration = ref('');
const agentError = ref(''), agentPending = ref(false);
let agentRevision = 0;
const agentView = ref<HTMLElement>();
const agentFollowing = ref(true);
const agentsRead = ref<Record<string, string>>({});
const pendingAgentReads = new Map<string, string>();
let agentReadRevision = 0;
const agentTabNotice = computed(() => panelMode.value !== 'subagents' && subagents.value.some(agent =>
  agent.marker && agent.marker !== agentsRead.value[agent.id]));
let agentsPollRunning = false, agentPollAt = 0;
let agentLoaded = '', agentContentRevision = '';
function saveAgentRead(session: string, child: string, marker: string) {
  const key = session + ':' + child;
  if (!marker.startsWith('answer:') || pendingAgentReads.get(key) === marker) return;
  pendingAgentReads.set(key, marker);
  ++agentReadRevision;
  void api('/sessions/' + session + '/subagent-read', 'PUT', { child, marker }).then(() => {
    if (session === selected.value && pendingAgentReads.get(key) === marker) agentsRead.value[child] = marker;
    ++agentReadRevision;
  }).catch(() => {}).finally(() => {
    if (pendingAgentReads.get(key) === marker) pendingAgentReads.delete(key);
  });
}
async function refreshAgentList(id: string, revision: number, children: any[]) {
  const readVersion = agentReadRevision;
  const saved = await api('/sessions/' + id + '/subagent-read');
  if (revision !== agentRevision) return;
  if (readVersion === agentReadRevision) agentsRead.value = saved.read;
  const legacy = remembered<Record<string, string>>(storageKey + ':agents-read:' + id, {});
  for (const agent of children) {
    if (!agentsRead.value[agent.id] && legacy[agent.id] === agent.marker && agent.marker) saveAgentRead(id, agent.id, agent.marker);
  }
  subagents.value = children;
}
function markAgentSeen() {
  if (!currentAgent.value || !agentLoaded || panelMode.value !== 'subagents' || props.covered ||
      document.hidden || narrow.value && mobileTab.value !== 'files') return;
  if (agentsRead.value[currentAgent.value] !== agentLoaded) saveAgentRead(selected.value, currentAgent.value, agentLoaded);
}
function agentScroll() {
  if (!agentView.value) return;
  agentFollowing.value = agentView.value.scrollHeight - agentView.value.scrollTop - agentView.value.clientHeight < 32;
  if (agentFollowing.value) markAgentSeen();
}
watch([() => props.covered, mobileTab], () => {
  if (agentFollowing.value) markAgentSeen();
});
function avatar(id: string) {
  let hash = 0;
  for (const character of id) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return { glyph: ['✦', '◈', '⬢', '◆', '✹', '⟡'][hash % 6], hue: hash % 360 };
}
function agentName(agent: { id: string; name: string }) {
  return subagents.value.find(item => item.nativeId === agent.id)?.title || agent.name.split('/').filter(Boolean).at(-1) || agent.id.slice(0, 8);
}
watch(selected, () => {
  ++agentRevision;
  if (panelMode.value === 'subagents') panelMode.value = 'files';
  subagents.value = []; subagentMessages.value = []; currentAgent.value = ''; agentError.value = ''; agentPending.value = false;
  agentsRead.value = {}; agentPollAt = 0; agentLoaded = agentContentRevision = '';
});
async function openSubagents(child?: string, older = false) {
  panelMode.value = 'subagents';
  const id = selected.value, version = ++agentRevision;
  agentPending.value = true; agentError.value = '';
  if (child && !older) { currentAgent.value = child; subagentMessages.value = []; agentBefore.value = null; agentFollowing.value = true; agentLoaded = agentContentRevision = ''; }
  try {
    const query = new URLSearchParams(child ? { child } : {});
    if (older && agentBefore.value !== null) { query.set('before', String(agentBefore.value)); query.set('generation', agentGeneration.value); }
    const result = await api('/sessions/' + id + '/subagents?' + query);
    if (version !== agentRevision) return;
    if (child) {
      subagentMessages.value = older ? [...result.messages, ...subagentMessages.value] : result.messages;
      agentBefore.value = result.before; agentGeneration.value = result.generation;
      if (!older) {
        agentLoaded = result.marker ?? '';
        agentContentRevision = subagents.value.find(agent => agent.id === child)?.revision ?? '';
      }
      if (!older && agentFollowing.value) { markAgentSeen(); void nextTick(() => { if (agentView.value) agentView.value.scrollTop = agentView.value.scrollHeight; }); }
    }
    else await refreshAgentList(id, version, result.children);
  } catch (error: any) { if (!cancelled(error) && version === agentRevision) agentError.value = error.message; }
  finally { if (version === agentRevision) agentPending.value = false; }
}
async function refreshAgentUpdates() {
  if (!selected.value || !hasSubagents.value || agentsPollRunning || agentPending.value || document.hidden) return;
  const now = Date.now();
  if (now - agentPollAt < (live.value?.busy ? 1250 : 5000)) return;
  agentPollAt = now; agentsPollRunning = true;
  const id = selected.value, revision = agentRevision;
  try {
    const response = await api('/sessions/' + id + '/subagents');
    if (revision !== agentRevision) return;
    await refreshAgentList(id, revision, response.children);
    if (revision !== agentRevision) return;
    const agent = subagents.value.find(item => item.id === currentAgent.value);
    if (!agent || panelMode.value !== 'subagents') return;
    if ((agent.revision ?? agent.marker) === agentContentRevision) {
      if (agentFollowing.value) markAgentSeen();
      return;
    }
    const page = await api('/sessions/' + id + '/subagents?' + new URLSearchParams({ child: agent.id }));
    if (revision !== agentRevision) return;
    if (!subagentMessages.value.length || page.generation !== agentGeneration.value) {
      subagentMessages.value = page.messages;
      agentBefore.value = page.before; agentGeneration.value = page.generation;
    } else {
      const known = new Set(subagentMessages.value.map(row => row.id));
      subagentMessages.value = [...subagentMessages.value, ...page.messages.filter((row: ConversationMessage) => !known.has(row.id))];
    }
    agentLoaded = page.marker ?? '';
    agentContentRevision = agent.revision ?? agent.marker;
    if (agentFollowing.value) { markAgentSeen(); await nextTick(); if (agentView.value) agentView.value.scrollTop = agentView.value.scrollHeight; }
  } catch { /* Retain the visible transcript and retry on the next interval. */ }
  finally { agentsPollRunning = false; }
}
const logOpen = ref(false), logLoading = ref(false), logText = ref(''), logError = ref(''), logTruncated = ref(false);
const dismissedHistory = new Set<string>();
function dismissHistory() {
  dismissedHistory.add(selected.value + ':' + historyWarning.value);
  historyWarning.value = '';
}
const md = new MarkdownIt({ html: false, linkify: false, breaks: true });
const fullCode = ref<{ text: string; language: string; html: string }>();
const fullCodeWrap = ref(false);
async function highlightFullCode(opened: NonNullable<typeof fullCode.value>) {
  if (!opened.language || opened.text.length > 200_000) return;
  try {
    const { codeToHtml } = await import('shiki/bundle/web');
    const html = await codeToHtml(opened.text, { lang: opened.language, theme: 'github-dark' });
    if (fullCode.value === opened) {
      const document = new DOMParser().parseFromString(html, 'text/html');
      opened.html = DOMPurify.sanitize(document.querySelector('code')?.innerHTML ?? opened.html,
        { ALLOWED_TAGS: ['span'], ALLOWED_ATTR: ['class', 'style'] });
    }
  } catch { /* Unknown languages retain the original code text. */ }
}
for (const rule of ['fence', 'code_block'] as const) {
  const render = md.renderer.rules[rule]!;
  md.renderer.rules[rule] = (...args) => '<div class="message-code"><div class="message-code-actions">' +
    '<button type="button" data-code-action="expand" title="查看代码全文" aria-label="查看代码全文">🔎</button>' +
    '<button type="button" data-code-action="wrap" title="自动换行" aria-label="自动换行" aria-pressed="false">↵</button>' +
    '<button type="button" data-code-action="copy" title="复制代码" aria-label="复制代码">⧉</button></div>' + render(...args) + '</div>';
}
const copiedButtons = new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>();
function messageAction(event: MouseEvent) {
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
  if (link && /^\/(?:file-reference\?|api\/files\/)/.test(link.getAttribute('href') ?? '')) {
    link.target = '_blank'; link.rel = 'noopener noreferrer';
  }
  const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button[data-code-action]') : null;
  const block = button?.closest('.message-code');
  if (!button || !block) return;
  if (button.dataset.codeAction === 'expand') {
    const code = block.querySelector('code');
    fullCodeWrap.value = false;
    fullCode.value = { text: code?.textContent ?? '', language: code?.className?.replace(/^language-/, '') ?? '',
      html: DOMPurify.sanitize(code?.innerHTML ?? '', { ALLOWED_TAGS: ['span'], ALLOWED_ATTR: ['class', 'style'] }) };
    void highlightFullCode(fullCode.value);
    return;
  }
  if (button.dataset.codeAction === 'wrap') button.setAttribute('aria-pressed', String(block.classList.toggle('wrap-code')));
  else void copyConfirmed(button, block.querySelector('code')?.textContent ?? '');
}
const download = (href: string) => uploadDownloadLink(href, uploadRoot.value, props.environment);
const reference = (href: string) => localReferenceLink(href, uploadRoot.value, props.environment, location.origin);
const validateLink = md.validateLink.bind(md);
md.validateLink = href => !!reference(href) || !!download(href) || validateLink(href);
md.renderer.rules.link_open = (tokens, index, options, _env, self) => {
  const href = tokens[index].attrGet('href') || '';
  const url = reference(href) || download(href);
  if (url) {
    tokens[index].attrSet('href', url.replace(/^\/api\/files\/reference(?=\?)/, '/file-reference'));
  }
  if (url || /^\/(?:file-reference\?|api\/files\/)/.test(href) || /^https?:\/\/[^\s]+\.(?:png|jpe?g|gif|webp|avif|bmp|svg|mp[34]|webm|mkv|wav|pdf|txt|md|zip)(?:[?#]|$)/i.test(href)) {
    tokens[index].attrSet('target', '_blank');
    tokens[index].attrSet('rel', 'noopener noreferrer');
  }
  return self.renderToken(tokens, index, options);
};
const image = md.renderer.rules.image!;
md.renderer.rules.image = (tokens, index, options, env, self) => {
  const href = tokens[index].attrGet('src') || '';
  const previewUrl = reference(href);
  if (previewUrl?.startsWith('/api/files/preview?')) {
    env.previews?.add(previewUrl);
    return '';
  }
  const url = download(href);
  if (url) {
    const relative = new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('path');
    if (relative && raster(relative)) {
      env.previews?.add(imagePreviewLink(relative, 'upload', props.environment));
      return '';
    }
  }
  tokens[index].attrSet('loading', 'lazy');
  return image(tokens, index, options, env, self);
};
const historyLimit = ref(10), olderCursor = ref<number | null>(null), loadingOlder = ref(false);
const transcript = computed(() => mergeTranscript(events.value, live.value?.busy ? [...finishedTurns.value, live.value] : finishedTurns.value));
// HTTP confirmation and the live/history reads can deliver the same submission in either order.
const visibleTranscript = computed(() => submissionHere.value?.rows ?? transcript.value);
const recalled = ref(-1);
let draftBeforeRecall = '';
let recallRevision = 0, recallPending = false, recallReady = false, recallOlder: number | null = null;
let recalledHistory: string[] = [];
const recallTexts = (messages: ConversationMessage[]) => messages
  .filter(row => row.role === 'user' && row.text && row.text !== '［图片］').map(row => row.text).reverse();
function resetRecall() {
  recallRevision++; recalled.value = -1; recallPending = false; recallReady = false; recalledHistory = []; recallOlder = null;
}
watch(selected, resetRecall);
async function recallMessage(event: KeyboardEvent) {
  const field = event.target;
  if (!(field instanceof HTMLTextAreaElement) || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      field.selectionStart !== field.selectionEnd) return;
  const up = event.key === 'ArrowUp', down = event.key === 'ArrowDown';
  if (!up && !down) return;
  if (up && draft.value.slice(0, field.selectionStart).includes('\n') || down && draft.value.slice(field.selectionEnd).includes('\n')) return;
  if (recalled.value < 0 && (!up || draft.value || attachments.value.length)) return;
  const starting = recalled.value < 0;
  if (starting && !recallReady) {
    draftBeforeRecall = draft.value;
    recalledHistory = recallTexts(visibleTranscript.value);
    recallOlder = olderCursor.value;
    recallReady = true;
  }
  const target = recalled.value + (up ? 1 : -1);
  event.preventDefault();
  if (recallPending) return;
  if (up && target >= recalledHistory.length && recallOlder !== null && selected.value && generation.value) {
    const id = selected.value, version = generation.value, recall = recallRevision;
    const before = recallOlder;
    recallPending = true;
    try {
      const query = new URLSearchParams({ newest: '25', before: String(before), generation: version, timeline: '1' });
      const page = await api('/sessions/' + id + '/events?' + query);
      if (recall !== recallRevision || version !== generation.value) return;
      recalledHistory.push(...recallTexts(page.events));
      recallOlder = page.older ?? null;
    } catch { return; }
    finally { if (recall === recallRevision) recallPending = false; }
  }
  if (target >= recalledHistory.length) return;
  recalled.value = target;
  draft.value = target < 0 ? draftBeforeRecall : recalledHistory[target];
  if (target < 0) resetRecall();
  void nextTick(() => { const end = up ? 0 : field.value.length; field.setSelectionRange(end, end); });
}
const renderedTranscript = computed(() => {
  const rows = visibleTranscript.value;
  let count = 0, begin = rows.length;
  while (begin > 0 && count < historyLimit.value) {
    if (rows[--begin].role !== 'operation') count++;
  }
  while (begin > 0 && rows[begin - 1]?.step && rows[begin - 1].turnId === rows[begin]?.turnId) begin--;
  return rows.slice(begin);
});
const sentOpen = ref(false), sentWidth = ref(0), sentGlow = ref('');
const sentMessages = computed(() => visibleTranscript.value.filter(item => item.role === 'user'));
const sentKey = (item: ConversationMessage) => item.ruleMessage?.messageId ??
  (item.turnId && item.itemId ? item.turnId + ':' + item.itemId : item.id);
const sentSegmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });
function sentExcerpt(item: ConversationMessage) {
  const text = item.ruleMessage?.originalPrompt ?? item.text;
  return Array.from(sentSegmenter.segment(text || '［附件］'), part => part.segment).slice(0, 15).join('') + '...';
}
let sentRevision = 0, sentTimer: ReturnType<typeof setTimeout> | undefined;
watch(selected, () => { sentOpen.value = false; sentGlow.value = ''; sentRevision++; clearTimeout(sentTimer); });
onUnmounted(() => { sentRevision++; clearTimeout(sentTimer); });
function openSent() {
  sentWidth.value = Math.round((historyBox.value?.closest('.conversation')?.clientWidth ?? innerWidth) * .65);
  sentOpen.value = true;
  const id = selected.value;
  void (async () => {
    while (sentOpen.value && selected.value === id && olderCursor.value !== null) {
      const prior = olderCursor.value;
      await loadOlder(true, true);
      if (olderCursor.value === prior) break;
    }
  })();
}
async function jumpSent(item: ConversationMessage) {
  const rows = visibleTranscript.value, index = rows.findIndex(row => sentKey(row) === sentKey(item));
  if (index < 0) return;
  const revision = ++sentRevision;
  sentOpen.value = false;
  sentGlow.value = '';
  clearTimeout(sentTimer);
  following.value = false;
  historyLimit.value = Math.max(historyLimit.value, rows.slice(index).filter(row => row.role !== 'operation').length);
  await nextTick();
  const view = historyBox.value, key = sentKey(item);
  const block = [...view?.querySelectorAll<HTMLElement>('[data-sent-key]') ?? []].find(node => node.dataset.sentKey === key);
  if (!view || !block || revision !== sentRevision) return;
  const top = Math.max(0, Math.min(view.scrollHeight - view.clientHeight, view.scrollTop + block.getBoundingClientRect().top - view.getBoundingClientRect().top - 10));
  view.scrollTo({ top, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  const deadline = performance.now() + 850;
  while (revision === sentRevision && Math.abs(view.scrollTop - top) > 2 && performance.now() < deadline)
    await new Promise(requestAnimationFrame);
  if (revision !== sentRevision) return;
  if (Math.abs(view.scrollTop - top) > 2) view.scrollTo({ top, behavior: 'instant' });
  sentGlow.value = key;
  sentTimer = setTimeout(() => { sentGlow.value = ''; }, 2000);
}
const hasOlder = computed(() => olderCursor.value !== null || renderedTranscript.value.length < visibleTranscript.value.length);
const imagesByReply = computed(() => replyImages(visibleTranscript.value, live.value?.busy ? live.value.turnId : undefined));
const attachedSteps = computed(() => new Set([...imagesByReply.value.values()].flat().map(preview)));
const openQuestions = computed(() => {
  const ids = new Set<string>();
  const pending = new Set(live.value?.questions?.map(question => question.id));
  for (const row of visibleTranscript.value) {
    if (row.prompt && row.turnId && row.prompt.native && row.turnId === live.value?.turnId && pending.has(row.prompt.id) &&
        !closedQuestions.has(questionKey(selected.value, row.turnId, row.prompt))) ids.add(row.id);
  }
  for (let i = visibleTranscript.value.length - 1; i >= 0; i--) {
    const row = visibleTranscript.value[i];
    if (row.role === 'user' || row.phase === 'final_answer' && !row.prompt) break;
    if (row.prompt && row.turnId && !row.prompt.native && !row.prompt.resolved &&
        (!live.value?.busy || row.turnId === live.value.turnId) && !closedQuestions.has(questionKey(selected.value, row.turnId, row.prompt))) ids.add(row.id);
  }
  return ids;
});
const standaloneQuestions = computed(() => (live.value?.questions ?? []).filter(prompt =>
  !closedQuestions.has(questionKey(selected.value, live.value?.turnId, prompt)) &&
  !renderedTranscript.value.some(row => row.turnId === live.value?.turnId && row.prompt?.id === prompt.id)));
const messages = computed(() => renderedTranscript.value.map(message => {
  const previews = new Set((imagesByReply.value.get(message.id) ?? []).map(preview));
  for (const attachment of message.attachments ?? []) if (attachment.image) previews.add(imagePreviewLink(attachment.path, 'upload', props.environment));
  const blocks = md.parse(previews.size && message.text === '［图片］' ? '' : message.text, {});
  for (const block of blocks) for (const token of block.children ?? []) {
    if (token.type !== 'link_open') continue;
    const href = token.attrGet('href') ?? '', previewUrl = reference(href);
    if (previewUrl?.startsWith('/api/files/preview?')) { previews.add(previewUrl); continue; }
    const url = download(href);
    const relative = url && new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('path');
    if (relative && raster(relative)) previews.add(imagePreviewLink(relative, 'upload', props.environment));
  }
  const rendered = md.renderer.render(blocks, md.options, { previews });
  const unique = new Map<string, string>();
  for (const source of previews) {
    const url = new URL(source, location.origin);
    const history = url.searchParams.has('imageHistory');
    url.searchParams.delete('imageHistory');
    if (history || !unique.has(url.href)) unique.set(url.href, source);
  }
  return { ...message, html: DOMPurify.sanitize(rendered, { ADD_ATTR: ['target'] }), previews: [...unique.values()] };
}));
type PairResult = { pairs: { generated: string; upload: string }[]; sizes: Record<string, Record<string, number>> };
const galleryMatches = ref(new Map<string, PairResult>());
const galleryChecks = computed(() => messages.value.filter(message => message.role === 'assistant' &&
    (message.phase === 'final_answer' || imagesByReply.value.has(message.id)) && message.previews.length)
  .map(message => {
    const candidates = { generated: [] as string[], uploads: [] as string[], history: Object.create(null) as Record<string, string> };
    for (const source of message.previews) {
      const query = new URL(source, location.origin).searchParams, name = query.get('path');
      if (name && query.get('source') === 'generated') candidates.generated.push(name);
      if (name && query.get('source') === 'upload') candidates.uploads.push(name);
      const history = query.get('imageHistory');
      if (name && history && query.get('source') === 'generated') candidates.history[name] = history;
    }
    return { id: message.id, key: JSON.stringify([message.id, candidates]), candidates };
  }));
watch(() => JSON.stringify(galleryChecks.value.map(check => check.key)), async (_keys, _, onCleanup) => {
  const checks = galleryChecks.value;
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  for (const { key, candidates } of checks) {
    if (controller.signal.aborted) return;
    if (galleryMatches.value.has(key)) continue;
    try {
      const result = await api('/files/preview-pairs', 'POST', candidates, controller.signal);
      if (!controller.signal.aborted) galleryMatches.value.set(key, result);
    } catch {
      if (!controller.signal.aborted) galleryMatches.value.set(key, { pairs: [], sizes: {} });
    }
  }
}, { immediate: true });
const galleryByMessage = computed(() => {
  const checks = new Map(galleryChecks.value.map(check => [check.id, galleryMatches.value.get(check.key)]));
  return new Map(messages.value.filter(message => checks.has(message.id)).map(message => {
    const match = checks.get(message.id);
    if (!match) return [message.id, undefined] as const;
    const copies = new Map<string, string[]>();
    const aliases = new Set<string>();
    for (const pair of match.pairs) {
      const original = pair.generated;
      const copy = imagePreviewLink(pair.upload, 'upload', props.environment);
      copies.set(original, [...(copies.get(original) ?? []), copy]);
      aliases.add(copy);
    }
    return [message.id, message.previews.filter(url => !aliases.has(url)).map(url => {
      const query = new URL(url, location.origin).searchParams;
      return { url, alternatives: query.get('source') === 'generated' ? copies.get(query.get('path') ?? '') ?? [] : [],
        bytes: match.sizes[query.get('source') ?? '']?.[query.get('path') ?? ''] };
    })] as const;
  }));
});
const galleryContext = computed(() => JSON.stringify([props.accountId, props.environment, selected.value]));
const previewAttempts = shallowRef<{ messageId: string; attempt: PreviewAttempt }[]>([]);
const debugMessage = ref<Pick<ConversationMessage, 'id' | 'role' | 'time' | 'turnId' | 'itemId'>>();
let debugClicks = { id: '', count: 0, last: 0 };
const debugSession = ref('');
let titleClicks = { id: '', count: 0, last: 0 };
function inspectSessionTitle(id: string, entry: string) {
  if (!id) return;
  const now = performance.now(), key = entry + ':' + id;
  const count = titleClicks.id === key && now - titleClicks.last <= 650 ? titleClicks.count + 1 : 1;
  titleClicks = { id: key, count: count === 5 ? 0 : count, last: now };
  if (count !== 5) return;
  const session = sessions.value.find(item => item.id === id);
  debugSession.value = [
    '环境 ID  ' + props.environment, '会话 ID  ' + id, '标题  ' + (session?.title ?? currentTitle.value),
    ...(selected.value === id && live.value?.turnId ? ['回合 ID  ' + live.value.turnId] : []),
  ].join('\n');
}
watch(galleryContext, () => {
  previewAttempts.value = [];
  debugMessage.value = undefined;
  debugSession.value = '';
  debugClicks = { id: '', count: 0, last: 0 };
}, { flush: 'sync' });
function recordPreviewAttempt(messageId: string, attempt: PreviewAttempt) {
  if (attempt.context === galleryContext.value)
    previewAttempts.value = [...previewAttempts.value.slice(-159), { messageId, attempt }];
}
function openMessageDebug(message: ConversationMessage) {
  const now = performance.now();
  const count = debugClicks.id === message.id && now - debugClicks.last <= 650 ? debugClicks.count + 1 : 1;
  debugClicks = { id: message.id, count, last: now };
  if (count !== 5) return;
  debugClicks.count = 0;
  const { id, role, time, turnId, itemId } = message;
  debugMessage.value = { id, role, time, turnId, itemId };
}
const messageDebugText = computed(() => {
  const message = debugMessage.value;
  if (!message) return '';
  const stages = { request: '网络请求失败', http: 'HTTP 请求失败', response: '响应不是可读图片',
    transfer: '图片数据传输失败', decode: '图片解码失败', ready: '加载成功' };
  const attempts = previewAttempts.value.filter(record => record.messageId === message.id).map(({ attempt }) => {
    const query = new URL(attempt.url, location.origin).searchParams;
    return [
      `第 ${attempt.index + 1} 张 ${attempt.fallback ? '备用源' : '主源'} (${query.get('source')})`,
      JSON.stringify(query.get('path')), attempt.status === undefined ? '' : `HTTP ${attempt.status}`,
      attempt.code, attempt.history && attempt.phase === 'ready' ? '从原会话记录加载成功' : stages[attempt.phase],
    ].filter(Boolean).join(' · ');
  });
  return [
    `环境 ID  ${props.environment}`, `会话 ID  ${selected.value}`, `消息 ID  ${message.id}`,
    `回合 ID  ${message.turnId ?? '未记录'}`, `原生条目 ID  ${message.itemId ?? '未记录'}`,
    `发送方  ${message.role === 'user' ? '用户' : 'Codex'}`, message.time ? `时间  ${displayTime(message.time)}` : '',
    '', '本页图片预览记录', ...(attempts.length ? attempts : ['当前页面尚无该消息的图片请求记录。']),
  ].join('\n');
});
function raster(path: string) { return /\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(path); }
const failedImages = ref(new Set<string>());
const imageDialog = ref('');
function preview(step: ConversationStep) { return imagePreviewLink(step.image!, step.imageSource!, props.environment, step.imageHistory); }
function markBroken(source: string) { failedImages.value = new Set(failedImages.value).add(source); }
const historyBox = ref<HTMLElement>();
const following = ref(true);
let olderController: AbortController | undefined;
let lastOlder = 0;
function rememberPosition() {
  const view = historyBox.value;
  if (!view || !selected.value) return;
  following.value = view.scrollHeight - view.scrollTop - view.clientHeight < 72;
  if (view.scrollTop < 50 && !following.value) void loadOlder();
}
function toLatest() {
  const view = historyBox.value;
  if (view && following.value) view.scrollTop = view.scrollHeight;
}
watch([messages, () => live.value?.revision], async () => { await nextTick(); toLatest(); }, { flush: 'post' });
const fileNotice = ref('');
async function run(action: () => Promise<any>) { error.value = ''; try { return await action(); } catch (e: any) { if (cancelled(e) || !isActive.value) return; error.value = e.message || '操作失败'; ElNotification({ title: '操作未完成', message: error.value, type: 'error', position: 'bottom-right', duration: 10000 }); } }
let listedDirectory: string | undefined, fileListRevision = 0;
let directoryRequest: AbortController | undefined;
const fileUpdatesVisible = ref(!document.hidden && navigator.onLine);
async function refreshFiles(signal?: AbortSignal) {
  const requested = directory.value;
  if (directoryRequest) return;
  const revision = ++fileListRevision;
  const result = await api('/files?path=' + encodeURIComponent(requested), 'GET', undefined, signal);
  if (directoryRequest || directory.value !== requested || revision !== fileListRevision) return;
  applyFileListing(requested, result);
}
async function navigateDirectory(requested: string) {
  directoryRequest?.abort();
  const request = new AbortController();
  directoryRequest = request;
  ++fileListRevision;
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]);
    const result = await api('/files?path=' + encodeURIComponent(requested), 'GET', undefined, signal);
    if (directoryRequest !== request || request.signal.aborted) return;
    directory.value = requested;
    applyFileListing(requested, result);
  } finally { if (directoryRequest === request) directoryRequest = undefined; }
}
function applyFileListing(requested: string, result: { files: any[]; uploadRoot?: string }) {
  const sameDirectory = listedDirectory === requested;
  const existing = new Map((sameDirectory ? files.value : []).map(file => [file.path, file]));
  const updated = result.files.map((file: any) => {
    const prior = existing.get(file.path);
    return prior && prior.version === file.version && prior.modified === file.modified && prior.size === file.size && prior.directory === file.directory && prior.unsupported === file.unsupported ? prior : file;
  });
  if (updated.length !== files.value.length || updated.some((file: any, index: number) => file !== files.value[index])) {
    const retained = new Set(updated.filter((file: any) => file === existing.get(file.path)).map((file: any) => file.path));
    checked.value = checked.value.filter(path => retained.has(path));
    files.value = updated;
  }
  listedDirectory = requested;
  uploadRoot.value = result.uploadRoot || '';
}
function applySessions(rows: typeof sessions.value) {
  const list = rows.filter(row => !removedSessions.has(row.id));
  const pending = sessions.value.find(row => row.id === draftSessionId);
  if (createdSession && (removedSessions.has(createdSession.id) || list.some(row => row.id === createdSession!.id))) createdSession = undefined;
  const immediate = createdSession ?? (creatingSession.value ? pending : undefined);
  if (immediate && !list.some(row => row.id === immediate.id)) {
    const index = list.findIndex(row => !row.pinned);
    list.splice(index === -1 ? list.length : index, 0, immediate);
  }
  for (const [index, row] of sessions.value.entries()) {
    if (deletingSessions.has(row.id) && !removedSessions.has(row.id) && !list.some(item => item.id === row.id)) list.splice(index, 0, row);
  }
  sessions.value = list;
  for (const row of list) if (row.baseOutputDir !== undefined && drafts.has(row.id) &&
      draftFor(row.id).baseOutputDir !== (row.baseOutputDir ?? undefined)) applyBaseOutputDir(row.id, row.baseOutputDir);
}
async function refreshSessions() { applySessions((await api('/sessions?names=1')).sessions); }
async function readHistory(immediate = false) {
  const interval = live.value?.busy ? 1800 : socket?.connected ? 8000 : 3500;
  if (!available.value || !selected.value || selected.value === draftSessionId || historyController || !alive || (!immediate && Date.now() - lastHistoryRead < interval)) return;
  const id = selected.value, controller = new AbortController();
  historyController = controller;
  lastHistoryRead = Date.now();
  try {
    for (let index = 0; index < 6; index++) {
      const offset = cursor.value, version = generation.value;
      const query = new URLSearchParams({ cursor: String(offset), timeline: '1' });
      if (!version || version === 'pending') query.set('newest', '25');
      if (version && version !== 'pending') query.set('generation', version);
      const page = await api('/sessions/' + id + '/events?' + query, 'GET', undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]));
      if (controller.signal.aborted || id !== selected.value) return;
      if (page.generation === 'pending' && version && version !== 'pending') return;
      if (page.reset || version !== page.generation || page.cursor < offset) events.value = page.events;
      else if (page.events.length) {
        if (!following.value) historyLimit.value += page.events.filter((item: ConversationMessage) => item.role !== 'operation').length;
        events.value.push(...page.events);
      }
      if (page.older !== undefined) olderCursor.value = page.older;
      if (Array.isArray(page.turns)) {
        const snapshots = new Map<string, LiveTurn>(page.turns.map((turn: LiveTurn) => [turn.turnId!, turn]));
        for (const turn of finishedTurns.value) if (turn.turnId) snapshots.set(turn.turnId, turn);
        finishedTurns.value = [...snapshots.values()].sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? '')).slice(-32);
      }
      cursor.value = page.cursor; generation.value = page.generation;
      historyLoaded.value = true; historyWarning.value = ''; transientHistoryFailures = 0;
      await nextTick();
      if (!page.more || page.cursor <= offset && version === page.generation) break;
    }
  } catch (e: any) {
    if (!cancelled(e) && !controller.signal.aborted && id === selected.value) {
      const temporary = transientHistory(e);
      if (temporary && ++transientHistoryFailures < 3) {
        lastHistoryRead = 0;
        return;
      }
      const description = temporary ? '连接暂时中断，页面将自动重试。' : e.message;
      if (!dismissedHistory.has(id + ':' + description)) historyWarning.value = description;
    }
  } finally { if (historyController === controller) historyController = undefined; }
}

async function loadOlder(fetchNext = false, sentIndex = false) {
  const view = historyBox.value, id = selected.value;
  if (!view || !id || submissionHere.value || !historyLoaded.value || !hasOlder.value || loadingOlder.value || !sentIndex && Date.now() - lastOlder < 180) return;
  const controller = new AbortController(), version = generation.value;
  olderController = controller; loadingOlder.value = true; if (!sentIndex) following.value = false;
  const height = view.scrollHeight, top = view.scrollTop;
  try {
    if ((fetchNext || renderedTranscript.value.length === transcript.value.length) && olderCursor.value !== null) {
      const query = new URLSearchParams({ newest: '25', before: String(olderCursor.value), generation: version, timeline: '1' });
      const page = await api('/sessions/' + id + '/events?' + query, 'GET', undefined, controller.signal);
      if (controller.signal.aborted || id !== selected.value || version !== generation.value) return;
      const ids = new Set(events.value.map(item => item.id));
      events.value = [...page.events.filter((item: ConversationMessage) => !ids.has(item.id)), ...events.value];
      olderCursor.value = page.older ?? null;
    }
    if (!sentIndex) {
      historyLimit.value += 10;
      await nextTick();
      if (!controller.signal.aborted && selected.value === id) view.scrollTop = top + view.scrollHeight - height;
    }
  } catch (error: any) {
    if (!cancelled(error) && id === selected.value) historyWarning.value = error.message;
  } finally {
    if (olderController === controller) { loadingOlder.value = false; olderController = undefined; lastOlder = Date.now(); }
  }
}

function setLive(result: LiveTurn) {
  if (live.value?.revision && result.revision < live.value.revision && result.revision !== 0) return;
  const becameIdle = live.value?.busy && !result.busy;
  live.value = result;
  if (becameIdle && !socket?.connected) void refreshSessions().catch(() => {});
  if (result.busy || !result.turnId) return;
  if (!finishedTurns.value.some(turn => turn.turnId === result.turnId)) {
    finishedTurns.value = [...finishedTurns.value.slice(-31), result];
    void readHistory(true);
  }
}

const manualCompaction = ref('');
const contextCompacting = computed(() => Boolean(live.value?.contextCompacting || selected.value && manualCompaction.value === selected.value));
const contextLocked = computed(() => sending.value || live.value?.busy);
watch(contextLocked, locked => { if (locked) baseDirectoryPicker.value = undefined; });
const contextPercent = computed(() => live.value?.contextPercent === undefined ? undefined : Math.max(0, Math.min(100, live.value.contextPercent)));
const waterHeight = computed(() => 14 * (contextPercent.value ?? 0) / 100);
const contextClip = useId();
const contextLabel = computed(() => [contextCompacting.value ? '正在压缩上下文' : contextLocked.value ? '任务执行期间无法压缩上下文' : '',
  contextPercent.value === undefined ? '上下文占用暂不可用' : '上下文已使用 ' + contextPercent.value + '%'].filter(Boolean).join(' · '));
async function compactContext() {
  const id = selected.value, percent = live.value?.contextPercent;
  if (!id || percent === undefined || contextCompacting.value || contextLocked.value) return;
  try {
    await whileActive(ElMessageBox.confirm(`当前上下文空间剩余 ${100 - percent}%，是否执行压缩？`, '压缩会话上下文',
      { confirmButtonText: '执行压缩', cancelButtonText: '取消' }));
  } catch { return; }
  if (selected.value !== id || contextCompacting.value || contextLocked.value) return;
  manualCompaction.value = id;
  try {
    const result = await api('/sessions/' + id + '/compact', 'POST');
    if (selected.value === id && live.value) live.value = { ...live.value, contextCompacting: false, contextPercent: result.contextPercent };
  } catch (failure: any) {
    if (selected.value === id && !cancelled(failure)) composerError.value = failure.message;
  } finally { if (manualCompaction.value === id) manualCompaction.value = ''; }
}

async function openLog() {
  if (!selected.value) return;
  logController?.abort();
  const controller = new AbortController(), id = selected.value;
  logController = controller;
  logOpen.value = true; logLoading.value = true; logText.value = ''; logError.value = ''; logTruncated.value = false;
  try {
    const result = await api('/sessions/' + id + '/log', 'GET', undefined, controller.signal);
    if (!controller.signal.aborted) { logText.value = result.text; logTruncated.value = result.truncated; }
  } catch (e: any) {
    if (!cancelled(e) && !controller.signal.aborted) logError.value = e.message;
  } finally {
    if (!controller.signal.aborted) logLoading.value = false;
  }
}

function watchLive() {
  if (isActive.value && available.value && selected.value === liveSession && liveController && !liveController.signal.aborted) return;
  liveController?.abort();
  clearTimeout(liveTimer);
  if (!isActive.value || !available.value || !selected.value || selected.value === draftSessionId) return;
  const id = selected.value, controller = new AbortController();
  liveSession = id;
  liveController = controller;
  async function update() {
    let next = 1400;
    try {
      const observed = live.value;
      const since = observed?.busy ? observed.revision ?? -1 : -1;
      const result = await api('/sessions/' + id + '/live?since=' + since, 'GET', undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]));
      if (controller.signal.aborted || selected.value !== id) return;
      if (result.revision !== 0 || observed === live.value) setLive(result);
      void readPaidSlot();
      if (result.busy) next = 60;
    } catch {
      if (controller.signal.aborted) return;
    }
    if (!controller.signal.aborted && selected.value === id) liveTimer = setTimeout(update, next);
  }
  void update();
}
watch([selected, isActive, available], watchLive);
const loadingPreferences = ref(false), savingPreferences = ref(false);
let preferenceEpoch = 0;
let savedPreference = { model: '', effort: '', fast: false, policy: defaultPolicy as ApprovalPolicy };
function preferenceBody() { return { model: model.value, fast: fastTurn.value, policy: policy.value, ...(effort.value ? { effort: effort.value } : {}) }; }
function flashSession(event: PointerEvent) {
  if (event.pointerType === 'touch' || event.button !== 0 || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  (event.currentTarget as HTMLElement).animate([ { filter: 'brightness(.91)', transform: 'scale(.985)' },
    { filter: 'brightness(1)', transform: 'scale(1)' } ], { duration: 240, easing: 'ease-out' });
}
async function choose(id: string) {
  showTab('conversation');
  if (id === selected.value) return readHistory(true);
  historyController?.abort(); historyController = undefined;
  olderController?.abort(); olderController = undefined; loadingOlder.value = false;
  logController?.abort(); logOpen.value = false;
  rememberPosition();
  following.value = true;
  const epoch = ++preferenceEpoch;
  historyLimit.value = 10; olderCursor.value = null; composerError.value = '';
  lastHistoryRead = 0; transientHistoryFailures = 0; selected.value = id; cursor.value = 0; generation.value = '';
  events.value = []; finishedTurns.value = []; live.value = undefined; historyWarning.value = ''; historyLoaded.value = false;
  if (id === draftSessionId) { loadingPreferences.value = true; return; }
  void readHistory(true);
  imageDialog.value = '';
  remember(storageKey, id);
  try { sessionStorage.setItem(storageKey, id); } catch { /* Keep the active session in component state. */ }
  loadingPreferences.value = true;
  model.value = '';
  effort.value = '';
  fastTurn.value = false;
  policy.value = defaultPolicy;
  modelError.value = '';
  if (!id) {
    const draft = remembered<{ model: string; effort: string; fast: boolean; policy?: ApprovalPolicy }>(storageKey + ':new-preferences', { model: '', effort: '', fast: false });
    model.value = draft.model && modelList.value.some(row => row.model === draft.model) ? draft.model : defaultModel.value;
    effort.value = draft.effort || selectedModel.value?.defaultEffort || '';
    fastTurn.value = draft.fast;
    policy.value = isApprovalPolicy(draft.policy) ? draft.policy : defaultPolicy;
    loadingPreferences.value = false;
    return;
  }
  try {
    const saved = await api('/sessions/' + id + '/preferences');
    if (epoch !== preferenceEpoch) return;
    if (saved.baseOutputDir !== undefined) applyBaseOutputDir(id, saved.baseOutputDir);
    model.value = saved.model || defaultModel.value;
    effort.value = saved.effort || selectedModel.value?.defaultEffort || '';
    fastTurn.value = saved.fast === true || saved.fast === 1;
    policy.value = isApprovalPolicy(saved.policy) ? saved.policy : defaultPolicy;
    savedPreference = { model: model.value, effort: effort.value, fast: fastTurn.value, policy: policy.value };
  } catch (e: any) {
    if (!cancelled(e) && epoch === preferenceEpoch) modelError.value = e.message;
  } finally {
    if (epoch === preferenceEpoch) loadingPreferences.value = false;
  }
}
async function savePreference(modelChanged = false) {
  if (modelChanged) effort.value = selectedModel.value?.defaultEffort || '';
  const id = selected.value;
  if (!id) {
    remember(storageKey + ':new-preferences', { model: model.value, effort: effort.value, fast: fastTurn.value, policy: policy.value });
    return;
  }
  savingPreferences.value = true;
  try {
    await api('/sessions/' + id + '/preferences', 'PUT', preferenceBody());
    if (id === selected.value) { savedPreference = { model: model.value, effort: effort.value, fast: fastTurn.value, policy: policy.value }; modelError.value = ''; }
  } catch (e: any) {
    if (id === selected.value) {
      model.value = savedPreference.model; effort.value = savedPreference.effort; fastTurn.value = savedPreference.fast; policy.value = savedPreference.policy; modelError.value = e.message;
    }
  }
  finally { savingPreferences.value = false; }
}
const pendingApprovals = ref(new Set<string>());
async function answerApproval(id: string, decision: 'accept' | 'decline' | 'acceptForSession') {
  if (pendingApprovals.value.has(id)) return;
  const session = selected.value;
  pendingApprovals.value.add(id);
  try {
    await run(async () => {
      await api('/sessions/' + session + '/approvals', 'POST', { id, decision });
      const state = await api('/sessions/' + session + '/live');
      if (selected.value === session) setLive(state);
    });
  } finally { pendingApprovals.value.delete(id); }
}
const signIn = ref<InstanceType<typeof CodexSignIn>>();
const codexIdentity = ref<{ type: string; name?: string; email?: string }>();
let credentialGeneration = '', bindingGeneration = '', bindingRead = false;
async function readBinding() {
  if (!isActive.value || bindingRead) return;
  bindingRead = true;
  try {
    const result = await api('/codex/binding');
    if (!alive || !isActive.value) return;
    const changed = bindingGeneration && (result.generation !== bindingGeneration ||
      (result.credentialGeneration ?? '') !== credentialGeneration);
    credentialGeneration = result.credentialGeneration ?? '';
    bindingGeneration = result.generation ?? '';
    if (changed) {
      codexIdentity.value = undefined;
      codexReady(false);
      void signIn.value?.retry();
    }
  } catch { /* Account changes will be retried on the next visible poll. */ }
  finally { bindingRead = false; }
}
const bindingRefresh = setInterval(() => { if (!document.hidden) void readBinding(); }, 3500);
onUnmounted(() => clearInterval(bindingRefresh));
watch(() => props.authRevision, () => {
  codexIdentity.value = undefined;
  codexReady(false);
  void signIn.value?.retry();
  void readBinding();
});
function codexReady(ready: boolean) {
  if (!isActive.value) return;
  const changed = available.value !== ready;
  available.value = ready;
  if (!ready) {
    accountDataRevision++;
    quota.value = undefined; quotaError.value = ''; modelList.value = []; defaultModel.value = ''; modelError.value = '';
    socket?.disconnect();
    panelMode.value = 'files';
    showingPrompts.value = false;
  } else if (changed) {
    void readBinding();
    void run(start);
    void loadModels();
    void loadQuota();
  }
}
function connectWorkspace() {
  if (socket?.active) return;
  socket?.disconnect();
  socket = io({ transports: ['websocket', 'polling'], tryAllTransports: true, auth: { environment: props.environment } });
  socket.on('connect', () => { if (isActive.value && available.value) void readHistory(true); });
  socket.on('wallet.changed', value => { availableMilk.value = value.available; emit('wallet', value); });
  socket.on('download.insufficient', (message: string) => notifyMilkShortage('下载失败', message));
  socket.on('sessions.changed', data => {
    if (!isActive.value || !available.value) return;
    const old = sessions.value.find(session => session.id === selected.value)?.modified;
    applySessions(data.sessions);
    if (old !== sessions.value.find(session => session.id === selected.value)?.modified) void readHistory(true);
  });
}
function markDownload(event: MouseEvent) {
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
  if (!link || link.origin !== location.origin || !['/api/files/download', '/api/files/folder-download'].includes(link.pathname)) return;
  const url = new URL(link.href);
  if (socket?.connected && socket.id) url.searchParams.set('downloadSocket', socket.id);
  else url.searchParams.delete('downloadSocket');
  link.href = url.href;
}
async function start() {
  connectWorkspace();
  await Promise.all([refreshFiles(), refreshSessions()]);
  if (!opened) {
    opened = true;
    if (selected.value) return;
    let tabSession: string | null = null;
    try { tabSession = sessionStorage.getItem(storageKey); } catch { /* Fall back to the remembered session. */ }
    const prior = tabSession ?? remembered(storageKey, '');
    if (prior && sessions.value.some(s => s.id === prior)) await choose(prior);
  }
}
async function folder() { const name = prompt('新建文件夹名称'); if (!name) return; await run(async () => { await api('/files/folder', 'POST', { path: [directory.value, name].filter(Boolean).join('/') }); await refreshFiles(); }); }
async function renameFile(file: MenuFile) { const name = prompt('新名称', file.name); if (!name || name === file.name) return; await run(async () => { await api('/files/rename', 'POST', { source: file.path, destination: [...file.path.split('/').slice(0, -1), name].join('/'), expected: file.version }); await refreshFiles(); }); }
async function renameSession(session: { id: string; title: string; baseOutputDir?: string | null }) {
  let title: string;
  try {
    const message = typeof session.baseOutputDir === 'string' || draftFor(session.id).baseOutputDir !== undefined
      ? h('small', '修改会话标题后，桌面客户端对应的本地产物接收目录也将随之重命名。') : '输入会话标题';
    const answer = await whileActive(ElMessageBox.prompt(message, '修改会话标题', {
      inputValue: session.title, inputValidator: value => !!value.trim() && value.trim().length <= 120 || '请输入 1～120 个字符',
      confirmButtonText: '保存', cancelButtonText: '取消',
    }));
    title = answer.value;
  } catch { return; }
  await run(async () => { await api('/sessions/' + session.id + '/title', 'PUT', { title }); await refreshSessions(); });
}
async function remove(file: any) { if (!confirm('将“' + file.name + '”移入回收站？')) return; await run(async () => { try { await api('/files/trash', 'POST', { path: file.path }); await refreshFiles(); fileNotice.value = '“' + file.name + '”已移入回收站。'; } catch (e: any) { fileNotice.value = '“' + file.name + '”回收失败：' + e.message; throw e; } }); }
async function showTrash() { panelMode.value = 'trash'; await run(async () => { trash.value = (await api('/trash')).entries; }); }
const trashBusy = ref(false);
async function emptyTrash() {
  if (trashBusy.value) return;
  try {
    await whileActive(ElMessageBox.confirm('永久删除回收站内的所有文件和目录？删除后无法恢复。', '清空回收站',
      { type: 'warning', confirmButtonText: '永久清空', cancelButtonText: '取消' }));
  } catch { return; }
  trashBusy.value = true;
  try { await run(async () => {
    try { await api('/trash/empty', 'POST', {}); }
    finally { trash.value = (await api('/trash')).entries; }
  }); } finally { trashBusy.value = false; }
}
const directorySizes = ref<Record<string, { bytes: number | null; files?: number; directories?: number }>>({});
watch([directory, panelMode, files, isActive], ([_, mode, entries, active], __, cleanup) => {
  if (!active || mode !== 'files') return;
  const abort = new AbortController();
  cleanup(() => abort.abort());
  const timer = setTimeout(async () => {
    const folders = entries.filter(file => file.directory && !file.unsupported).map(file => file.path);
    for (let index = 0; index < folders.length && !abort.signal.aborted; index += 4) {
      try {
        const { results } = await api('/files/directory-sizes', 'POST', { paths: folders.slice(index, index + 4) }, abort.signal);
        if (!abort.signal.aborted) for (const item of results) directorySizes.value[item.path] = item;
      } catch { return; }
    }
  }, 120);
  cleanup(() => clearTimeout(timer));
});
watch(directory, () => { directorySizes.value = {}; });
function directorySize(path: string) {
  const bytes = directorySizes.value[path]?.bytes;
  if (bytes === null) return '目录 · 大小暂不可用';
  if (bytes === undefined) return '目录';
  const unit = bytes < 1024 ? [1, 'B'] as const : bytes < 1024 ** 2 ? [1024, 'KB'] as const : [1024 ** 2, 'MB'] as const;
  return '目录 · ' + new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(bytes / unit[0]) + ' ' + unit[1];
}
async function restore(id: string) { await run(async () => {
  await api('/trash/restore', 'POST', { id });
  if (panelMode.value === 'trash') trash.value = (await api('/trash')).entries;
  else if (panelMode.value === 'files') await refreshFiles();
}); }
async function copy(value: string) { await run(async () => { await navigator.clipboard.writeText(value); }); }
async function copyConfirmed(button: HTMLButtonElement, value: string) {
  await run(async () => {
    await navigator.clipboard.writeText(value);
    if (!button.isConnected) return;
    const label = button.dataset.copyLabel ?? button.textContent ?? '';
    button.dataset.copyLabel = label;
    button.textContent = '✓';
    button.classList.add('copy-confirmed');
    clearTimeout(copiedButtons.get(button));
    copiedButtons.set(button, setTimeout(() => {
      button.textContent = label;
      button.classList.remove('copy-confirmed');
      copiedButtons.delete(button);
    }, 2000));
  });
}
function dragComposerFiles(event: DragEvent) {
  if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
}
function dropComposerFiles(event: DragEvent) {
  const files = event.dataTransfer?.files;
  if (!files?.length) return;
  event.preventDefault();
  sendFiles(files, true);
}
const promptItem = ref<PromptItem>();
const showingPrompts = ref(false);
const copiedPrompt = ref<number>();
const promptCopyError = ref('');
const promptOptions = computed(() => promptItem.value ? filePromptOptions(promptItem.value) : []);
function showPrompts(item: PromptItem) {
  promptItem.value = item;
  copiedPrompt.value = undefined;
  promptCopyError.value = '';
  showingPrompts.value = true;
}
async function copyPromptOption(text: string, index: number) {
  promptCopyError.value = '';
  try {
    await navigator.clipboard.writeText(text);
    copiedPrompt.value = index;
  } catch {
    promptCopyError.value = '写入剪贴板失败，可选中提示词手动复制。';
  }
}
async function copyPrompt(items: { realPath: string; directory?: boolean }[]) { if (items.length) await copy(filePrompt(items)); }
const uploadError = ref('');
const uploadAbort = new AbortController();
let uploadQueue = Promise.resolve(), uploadOrder = Date.now();
const pendingAttachments = computed(() => uploads.value.filter(row => row.draft === selected.value && ['waiting', 'sending'].includes(row.state)).length);
function referenceFile(file: { path: string; name: string; image?: boolean }, session = selected.value, order = ++uploadOrder) {
  const target = draftFor(session);
  if (target.attachments.some(item => item.path === file.path)) return;
  target.attachments.push({ path: file.path, name: file.name, image: file.image ?? raster(file.name), order });
  target.attachments.sort((a, b) => (a.order || 0) - (b.order || 0));
  saveDraft(session);
}
function referenceFiles(items: { path: string; name: string; image?: boolean }[]) {
  for (const item of items) referenceFile(item);
  ElNotification({ title: '已引用到会话输入框', message: items.length === 1 ? items[0].name : `已引用 ${items.length} 个文件`, type: 'success', position: 'bottom-right', duration: 3500 });
}
const checkedFiles = computed(() => sortedFiles.value.filter(file => checked.value.includes(file.path)));
function removeAttachment(index: number) { attachments.value.splice(index, 1); saveDraft(selected.value); }
function queueUpload(row: UploadRow) {
  row.state = 'waiting'; row.error = '';
  uploadQueue = uploadQueue.then(async () => {
    if (!row.file || !alive) return;
    row.state = 'sending';
    try {
      if (row.batch && !row.batch.started) {
        await api('/transfers', 'POST', { id: row.batch.id, direction: 'up', expected: row.batch.expected });
        row.batch.started = true;
      }
      const value = await uploadChunks(row.file, row.id, api, scoped, props.csrf, uploadAbort.signal, progress => { row.progress = progress; }, row.directory, row.batch?.id);
      if (!alive) return;
      row.result = value; row.progress = 100; row.state = 'done'; row.file = undefined;
      if (row.draft !== undefined) referenceFile({ path: value.path, name: value.originalName ?? row.name, image: value.image }, row.draft, row.order);
      if (isActive.value) { panelMode.value = 'files'; showingUploads.value = true; }
    } catch (e: any) {
      if (cancelled(e)) { row.state = 'failed'; row.error = '上传已取消，可重试'; return; }
      row.state = 'failed'; row.error = e.message || '上传未完成';
      uploadError.value = row.name + '：' + row.error;
      if (e.code === 'MILK_INSUFFICIENT') notifyMilkShortage('上传失败', uploadError.value, 12000);
      else if (isActive.value) ElNotification({ title: '上传失败', message: uploadError.value, type: 'error', position: 'top-right', duration: 12000 });
      if (isActive.value && e.code === 'STORAGE_QUOTA') emit('storageLimit');
    }
  }).catch(() => {});
}
function retryUpload(row: UploadRow) {
  if (row.batch) {
    // The original batch is settled before this new upload reaches the front of the queue.
    row.batch = undefined;
    row.id = crypto.randomUUID();
    row.progress = 0;
  }
  queueUpload(row);
}
function sendFiles(items: FileList | File[] | null, attach = false) {
  if (!items?.length || !isActive.value || !available.value || !alive) return;
  uploadError.value = '';
  panelMode.value = 'files';
  showingUploads.value = true;
  const batch = items.length > 1 ? { id: crypto.randomUUID(), expected: items.length, started: false } : undefined;
  for (const file of Array.from(items)) {
    const row = reactive<UploadRow>({ id: crypto.randomUUID(), file, name: file.name || 'pasted.png', progress: 0, state: 'waiting',
      draft: attach ? selected.value : undefined, order: ++uploadOrder, directory: attach ? undefined : directory.value, batch });
    uploads.value.push(row); queueUpload(row);
  }
  if (batch) {
    const endRequest: typeof props.request = (url, method, body, signal) => props.request(scoped(url), method, body, signal);
    uploadQueue = uploadQueue.then(() => endUploadBatch(batch.id, endRequest)).catch(error => {
      if (alive && isActive.value && !cancelled(error))
        ElNotification({ title: '上传批次结算未完成', message: '剩余冻结会在服务端结算后释放。', type: 'warning', position: 'top-right' });
    });
  }
}
function chooseFiles(event: Event, attach: boolean) {
  const target = event.target as HTMLInputElement;
  sendFiles(target.files, attach);
  target.value = '';
}
function paste(event: ClipboardEvent) {
  if (!isActive.value || !available.value) return;
  const items = event.clipboardData?.files;
  if (!items?.length) return;
  const target = event.target instanceof Element ? event.target : undefined;
  const composer = !!target?.closest('.composer'), filesPane = !!target?.closest('.files');
  if (!composer && !filesPane && target?.closest('input, textarea, [contenteditable="true"]')) return;
  event.preventDefault();
  sendFiles(items, composer || !filesPane);
}
function resumeUpdates() {
  fileUpdatesVisible.value = !document.hidden && navigator.onLine;
  if (!isActive.value || document.hidden || !available.value) return;
  void readHistory(true);
  void refreshAgentUpdates();
  watchLive();
}
onMounted(() => {
  document.addEventListener('paste', paste);
  document.addEventListener('visibilitychange', resumeUpdates);
  window.addEventListener('online', resumeUpdates);
  window.addEventListener('offline', resumeUpdates);
});
onActivated(() => {
  isActive.value = true;
  connectWorkspace();
  timer = setInterval(() => {
    if (available.value && selected.value && selected.value !== draftSessionId) { void readHistory(); void refreshAgentUpdates(); }
  }, 1000);
});
watch([isActive, available, fileUpdatesVisible, panelMode, showingUploads, directory], ([active, ready, visible, mode, uploadsOpen, path], _, cleanup) => {
  if (!active || !ready || !visible || mode !== 'files' || uploadsOpen) return;
  const controller = new AbortController();
  let retry: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => { controller.abort(); clearTimeout(retry); });
  const query = new URLSearchParams({ path });
  async function followChanges() {
    try {
      while (!controller.signal.aborted) {
        const previous = query.get('after');
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]);
        const { revision } = await api('/files/changes?' + query, 'GET', undefined, signal);
        if (controller.signal.aborted) return;
        if (revision !== previous) await refreshFiles(AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]));
        query.set('after', revision);
      }
    } catch {
      if (!controller.signal.aborted) retry = setTimeout(() => void followChanges(), 2500);
    }
  }
  void followChanges();
});
function suspend() {
  isActive.value = false;
  activation++;
  if (confirmations) ElMessageBox.close();
  available.value = false;
  liveController?.abort();
  historyController?.abort(); historyController = undefined;
  directoryRequest?.abort(); directoryRequest = undefined;
  olderController?.abort(); olderController = undefined; loadingOlder.value = false;
  logController?.abort(); logOpen.value = false;
  clearTimeout(liveTimer);
  socket?.disconnect();
  if (timer) clearInterval(timer);
  showingPrompts.value = false;
  fileMenu.value = undefined; clearFileHold();
  batchFile.value = undefined; fullCode.value = undefined; sentOpen.value = false; debugMessage.value = undefined;
  imageDialog.value = ''; previewFile.value = undefined; baseDirectoryPicker.value = undefined;
}
onDeactivated(suspend);
onUnmounted(() => {
  alive = false; uploadAbort.abort(); suspend();
  for (const timer of copiedButtons.values()) clearTimeout(timer);
  for (const timer of Object.values(scrollTimers)) clearTimeout(timer);
  document.removeEventListener('paste', paste);
  document.removeEventListener('visibilitychange', resumeUpdates);
  window.removeEventListener('online', resumeUpdates);
  window.removeEventListener('offline', resumeUpdates);
});
</script>

<template>
  <main v-show="!available" class="codex-login-shell">
    <CodexSignIn ref="signIn" :request="api" :active="isActive" @ready="codexReady" @identity="codexIdentity = $event" />
  </main>
  <template v-if="available">
    <div ref="viewport" class="workbench-viewport" @pointerdown.capture="startSwipe" @pointermove.passive="moveSwipe"
      @pointerup="endSwipe" @pointercancel="endSwipe" @lostpointercapture.self="endSwipe" @click.capture="suppressSwipeClick">
    <main ref="track" class="workspace" :class="'tab-' + mobileTab" :style="{ '--mobile-page-offset': pageOffset }" @click.capture="markDownload">
    <section class="panel session-list" :inert="narrow && mobileTab !== 'sessions' || undefined">
      <div class="panel-heading"><h2>Codex 会话</h2><el-button text @click="run(refreshSessions)">刷新</el-button></div>
      <el-button class="new-session" type="primary" plain :disabled="creatingSession || sending" @click="newSession">＋ 新建会话</el-button>
      <p v-if="sessionNotice" class="row-result success" role="status">{{ sessionNotice }}</p>
      <div class="side-scroll" :class="{ 'scroll-thumb-active': scrolling.sessions }" @scroll.passive="showScrollThumb('sessions')">
        <p v-if="!sessions.length" class="empty-sessions">还没有会话。新建后即可开始，也可在原终端运行 Codex。</p>
        <template v-for="(s, index) in sessions" :key="s.id">
        <hr v-if="index > 0 && sessions[index - 1].pinned && !s.pinned" class="session-pin-divider" />
        <el-dropdown trigger="contextmenu" placement="bottom-start" popper-class="session-context-menu" class="session-wrap" :disabled="s.id === draftSessionId || deletingSessions.has(s.id)"
          @command="(command: string) => command === 'rename' ? renameSession(s) : command === 'pin' ? pinSession(s) : command === 'workspace' ? openSessionWorkspace(s.id) : deleteSession(s)">
          <button class="session" :class="{ active: selected === s.id, 'session-deleting': deletingSessions.has(s.id) }" :aria-pressed="selected === s.id" @pointerdown="flashSession"
            :aria-busy="s.id === draftSessionId || deletingSessions.has(s.id)" :disabled="s.id === draftSessionId || deletingSessions.has(s.id)"
            :title="[s.title, displayTime(s.modified)].filter(Boolean).join('\n')" @click="inspectSessionTitle(s.id, 'list'); choose(s.id)">
            <strong><span v-if="s.busy || selected === s.id && live?.busy" class="session-running" aria-label="执行中"></span>{{ s.pinned ? '⌃ ' : '' }}{{ sessionTitlePreview(s.title) }}</strong>
            <ComposerGlow v-if="deletingSessions.has(s.id)" active :cycle="1150" :halo=".36" />
          </button>
          <template #dropdown><el-dropdown-menu>
            <el-dropdown-item command="rename"><span aria-hidden="true">✎</span> 修改标题</el-dropdown-item>
            <el-dropdown-item command="workspace">指定工作区目录</el-dropdown-item>
            <el-dropdown-item command="pin"><span aria-hidden="true">⚑</span> {{ s.pinned ? '取消置顶' : '置顶' }}</el-dropdown-item>
            <el-dropdown-item command="delete" divided class="session-context-delete"><span aria-hidden="true">⌫</span> 删除</el-dropdown-item>
            <template v-if="displayTime(s.modified)">
              <li class="session-context-divider" role="separator"></li>
              <li class="session-context-time" role="presentation">{{ displayTime(s.modified) }}</li>
            </template>
          </el-dropdown-menu></template>
        </el-dropdown>
        </template>
      </div>
      <QuotaBadge :identity="codexIdentity" :value="quota" :error="quotaError" @refresh="loadQuota" />
    </section>
    <section class="panel conversation" :inert="narrow && mobileTab !== 'conversation' || undefined">
      <div class="panel-heading">
        <h2 ref="titleBox" class="conversation-title" :class="{ 'title-overflow': titleOverflow }" :title="currentTitle"
          @pointerdown.left.prevent @click="inspectSessionTitle(selected, 'heading')">
          <span class="title-marquee"><span ref="titleText">{{ currentTitle }}</span><span v-if="titleOverflow" aria-hidden="true">{{ currentTitle }}</span></span>
        </h2>
        <small v-if="live?.busy" role="status">{{ live.status }}</small>
        <div v-if="selected && selected !== draftSessionId" class="conversation-log-button conversation-history-tools">
          <el-button text size="small" @click="openSent">查看已发</el-button><span aria-hidden="true">|</span>
          <el-button text size="small" @click="openLog">log</el-button>
        </div>
      </div>
      <el-alert v-if="historyWarning" title="历史暂时无法读取" :description="historyWarning" type="warning" show-icon @close="dismissHistory" />
      <div ref="historyBox" class="conversation-history" @scroll.passive="rememberPosition" @load.capture="toLatest">
        <button v-if="selected && hasOlder" type="button" class="load-older" :disabled="loadingOlder" @click="loadOlder()">{{ loadingOlder ? '正在加载更早消息…' : '加载更早消息' }}</button>
        <p v-if="!selected" class="conversation-empty">选择左侧会话，或直接输入消息开始新会话。</p>
        <p v-else-if="!messages.length && !historyWarning" class="conversation-empty">{{ historyLoaded ? '还没有可显示的消息。' : '正在读取会话…' }}</p>
        <template v-for="m in messages" :key="m.turnId && m.itemId ? m.turnId + ':' + m.itemId + ':' + m.role : m.id">
          <div v-if="m.step?.imageState" class="image-operation" :data-state="m.step.imageState" role="status">
            <div v-if="m.step.imageState === 'running'" class="image-progress" aria-hidden="true"><i v-for="tile in 12" :key="tile" :style="{ '--tile': tile }"></i></div>
            <span>{{ m.step.imageState === 'running' ? '正在生成图片' : m.step.imageState === 'failed' ? '图片生成未完成' : '图片已生成' }}</span>
            <button v-if="m.step.image && m.step.imageSource && !attachedSteps.has(preview(m.step)) && !failedImages.has(preview(m.step))" class="image-preview" type="button" @click="imageDialog = preview(m.step)">
              <CachedImage :source="preview(m.step)" :account="accountId" alt="生成的图片" loading="lazy" @load="toLatest" @error="markBroken(preview(m.step))" />
            </button>
            <small v-if="m.step.image && m.step.imageSource && failedImages.has(preview(m.step))">图片暂不可读取。</small>
            <small v-else-if="m.step.text">{{ m.step.text }}</small>
          </div>
          <details v-else-if="m.step && (m.step.text || m.step.output || m.step.image && m.step.imageSource)" class="codex-progress" :open="!m.step.done">
            <summary><span aria-hidden="true" class="operation-dot" :class="{ working: !m.step.done }"></span><template v-if="m.step.agent"><span class="agent-avatar" :style="{ '--agent-hue': avatar(m.step.agent.id).hue }" aria-hidden="true">{{ avatar(m.step.agent.id).glyph }}</span>{{ agentName(m.step.agent) }} · {{ m.step.agent.state }}</template><template v-else>{{ m.step.label }}<template v-if="m.step.agents?.length"> · {{ m.step.agents.map(agentName).join('、') }}</template></template><small>{{ m.step.label === '正在处理' || m.step.label === '思考摘要' ? (m.step.done ? '✔' : '执行中') : m.step.status || (m.step.done ? '已完成' : '执行中') }}</small></summary>
            <pre v-if="m.step.text">{{ m.step.text }}</pre>
            <pre v-if="m.step.output">{{ m.step.output }}</pre>
            <button v-if="m.step.image && m.step.imageSource && !failedImages.has(preview(m.step))" class="image-preview" type="button" @click="imageDialog = preview(m.step)">
              <CachedImage :source="preview(m.step)" :account="accountId" alt="已查看的图片" loading="lazy" @error="markBroken(preview(m.step))" />
            </button>
          </details>
          <div v-else-if="m.step" class="codex-progress codex-progress-label"><span aria-hidden="true" class="operation-dot" :class="{ working: !m.step.done }"></span>{{ m.step.label }}<small>{{ m.step.label === '正在处理' ? (m.step.done ? '✔' : activeProgressLabel) : m.step.status || (m.step.done ? '已完成' : '执行中') }}</small></div>
          <article v-else class="message debug-message" :class="m.role" :data-sent-key="m.role === 'user' ? sentKey(m) : undefined">
            <button type="button" class="message-debug-trigger" aria-label="连续点按五次打开消息调试信息"
              @pointerdown.prevent @click="openMessageDebug(m)">⋯</button>
            <ComposerGlow v-if="m.role === 'user' && sentGlow === sentKey(m)" :active="true" :cycle="1000" :fade-out="0" />
            <small>{{ m.role === 'user' ? '你' : 'Codex' }}{{ m.time ? ' · ' + displayTime(m.time) : '' }}</small>
            <ConversationQuestion v-if="m.prompt && openQuestions.has(m.id)"
              :prompt="m.prompt" :answer="values => answerPrompt(m.prompt!, values, m.turnId)" />
            <ul v-else-if="m.prompt && !m.text" class="question-history">
              <li v-for="question in m.prompt.questions" :key="question.id">{{ question.question }}</li>
            </ul>
            <div v-else v-html="m.html" @click="messageAction"></div>
            <template v-if="galleryByMessage.has(m.id)">
              <MessageGallery v-if="galleryByMessage.get(m.id)?.length" :items="galleryByMessage.get(m.id)!" :account="accountId"
                :context="galleryContext" @enlarge="imageDialog = $event" @diagnostic="recordPreviewAttempt(m.id, $event)" />
              <p v-else role="status">正在核对图片…</p>
            </template>
            <div v-else-if="m.previews.length" class="message-images">
              <template v-for="source in m.previews" :key="source">
                <button v-if="!failedImages.has(source)" class="image-preview" type="button" @click="imageDialog = source">
                  <CachedImage :source="source" :account="accountId" alt="会话图片" loading="lazy" @error="markBroken(source)" />
                </button>
                <button v-else class="image-retry" type="button" @click="failedImages.delete(source)">图片暂不可读取，重试</button>
              </template>
            </div>
            <div class="message-files">
              <a v-for="file in m.attachments?.filter(item => !item.image) || []" :key="file.path" target="_blank" rel="noopener noreferrer" :href="'/api' + scoped('/files/download?path=' + encodeURIComponent(file.path))">{{ file.path.split('/').at(-1) }}</a>
            </div>
            <footer class="message-actions">
              <button v-if="m.ruleMessage?.appliedRules.length" type="button" @click="rulePreview = { mode: 'rules', message: m.ruleMessage }">查看附加规则</button>
              <button v-if="m.ruleMessage" type="button" @click="rulePreview = { mode: 'prompt', message: m.ruleMessage }">查看完整提示词</button>
              <button type="button" title="复制消息" aria-label="复制消息" @click="copyConfirmed($event.currentTarget as HTMLButtonElement, m.text)">⧉ 复制</button>
            </footer>
            <small v-if="m.ruleMessage?.changed">已通知 Codex 当前规则有变化。旧规则可能仍在历史上下文中，可新建会话独立开始。</small>
          </article>
        </template>
        <ConversationQuestion v-for="question in standaloneQuestions" :key="selected + ':' + live?.turnId + ':' + question.id" :prompt="question"
          :answer="values => answerPrompt(question, values)" />
        <div v-for="approval in live?.approvals || []" :key="approval.id" class="approval-card" role="status">
          <strong>待审批 · {{ approval.title }}</strong>
          <pre v-if="approval.details">{{ approval.details }}</pre>
          <el-button size="small" :disabled="pendingApprovals.has(approval.id)" @click="answerApproval(approval.id, 'decline')">拒绝</el-button>
          <el-button size="small" v-if="approval.canAcceptForSession" :disabled="pendingApprovals.has(approval.id)" @click="answerApproval(approval.id, 'acceptForSession')">本次会话允许</el-button>
          <el-button size="small" type="primary" v-if="approval.canAccept" :disabled="pendingApprovals.has(approval.id)" @click="answerApproval(approval.id, 'accept')">仅允许这次</el-button>
        </div>
        <details v-if="queuedLive?.queued?.length" class="queued-followups" open>
          <summary>排队消息（{{ queuedLive.queued.length }}）</summary>
          <ol v-if="queuedLive.queueEntries" class="queued-message-list" role="list">
            <li v-for="(item, index) in queuedLive.queueEntries" :key="item.id">
              <span class="queued-message-number" aria-hidden="true">{{ index + 1 }}</span>
              <span class="queued-message-text">{{ item.text }}</span>
              <span class="queued-message-actions">
                <el-button v-if="live?.busy && live.turnId" text type="success" :disabled="queueChanging || !!submissionHere" @click="controlQueue('steer', item.id)">插队</el-button>
                <el-button text :disabled="queueChanging || !!submissionHere" @click="controlQueue('withdraw', item.id)">撤回并编辑</el-button>
              </span>
            </li>
          </ol>
          <ol v-else class="queued-message-list" role="list">
            <li v-for="(text, index) in queuedLive.queued" :key="index">
              <span class="queued-message-number" aria-hidden="true">{{ index + 1 }}</span>
              <span class="queued-message-text">{{ text }}</span>
            </li>
          </ol>
          <el-button v-if="!live?.busy" text :disabled="queueChanging" @click="controlQueue('retry')">继续发送</el-button>
          <el-button text :disabled="queueChanging" @click="controlQueue('clear')">清空等待消息</el-button>
        </details>
        <p v-if="live?.busy" class="conversation-working" role="status"><span class="operation-dot working" aria-hidden="true"></span>{{ live.status }}</p>
        <el-alert v-if="live?.error && live.turnId" :key="live.turnId + ':' + live.error" :title="live.error" type="error" show-icon />
        <p v-if="contextCompacting" class="conversation-compacting-note" role="status"><span class="operation-dot working" aria-hidden="true"></span>上下文压缩中，请稍候…</p>
      </div>
      <button v-if="selected && !following" type="button" class="conversation-follow" @click="following = true; toLatest()">↓ 回到最新消息</button>
      <el-dialog :model-value="!!imageDialog" title="图片预览" width="min(900px, 94vw)" align-center append-to-body @close="imageDialog = ''">
        <CachedImage v-if="imageDialog" class="conversation-image-full" :source="imageDialog" :account="accountId" alt="生成的图片" />
        <a v-if="imageDialog" :href="imageDialog + '&download=1'" class="image-download">下载图片</a>
      </el-dialog>
      <el-dialog :model-value="!!rulePreview" :title="rulePreview?.mode === 'rules' ? '附加规则' : '完整提示词'" width="min(800px, 94vw)" append-to-body
        @close="rulePreview = undefined">
        <template v-if="rulePreview?.mode === 'prompt'">
          <pre class="reference-code" style="white-space: pre-wrap">{{ rulePreview.message.composedPrompt }}</pre>
          <el-button text @click="copy(rulePreview.message.composedPrompt)">复制完整提示词</el-button>
        </template>
        <ul v-else-if="rulePreview">
          <li v-for="rule in rulePreview.message.appliedRules" :key="rule.filename">
            {{ rule.filename }} · {{ { user: '用户级', session: '会话级', both: '用户级和会话级' }[rule.scope] }} · {{ rule.injectContent ? '全文注入' : '路径引用' }}
            <code>{{ rule.path }}</code>
          </li>
        </ul>
      </el-dialog>
      <el-dialog v-model="logOpen" title="log.md" width="80vw" align-center append-to-body destroy-on-close
        class="conversation-log-dialog" @close="logController?.abort()">
        <p v-if="logLoading" role="status">正在读取日志…</p>
        <el-alert v-else-if="logError" :title="logError" type="warning" :closable="false" />
        <template v-else>
          <p v-if="logTruncated">仅显示最近可读取的部分日志。</p>
          <pre v-if="logText">{{ logText }}</pre>
          <p v-else>这段会话没有可补查的操作日志。</p>
        </template>
      </el-dialog>
      <el-dialog :model-value="Boolean(debugMessage)" title="消息调试信息" width="min(760px, 94vw)" align-center append-to-body destroy-on-close
        class="conversation-log-dialog" @close="debugMessage = undefined">
        <pre>{{ messageDebugText }}</pre>
        <template #footer>
          <el-button @click="copyConfirmed($event.currentTarget as HTMLButtonElement, messageDebugText)">复制调试信息</el-button>
        </template>
      </el-dialog>
      <el-dialog :model-value="Boolean(debugSession)" title="会话调试信息" width="min(760px, 94vw)" align-center append-to-body destroy-on-close
        class="conversation-log-dialog" @close="debugSession = ''">
        <pre>{{ debugSession }}</pre>
        <template #footer>
          <el-button @click="copyConfirmed($event.currentTarget as HTMLButtonElement, debugSession)">复制调试信息</el-button>
        </template>
      </el-dialog>
      <el-dialog v-model="sentOpen" title="查看已发" :width="sentWidth + 'px'" class="sent-history-dialog" append-to-body align-center>
        <p v-if="!sentMessages.length">暂无已发送消息。</p>
        <ol class="sent-history-list"><li v-for="item in sentMessages" :key="sentKey(item)">
          <button type="button" @click="jumpSent(item)">{{ sentExcerpt(item) }}</button>
        </li></ol>
        <el-button v-if="olderCursor !== null" text :loading="loadingOlder" @click="loadOlder(true)">加载更早消息</el-button>
      </el-dialog>
      <div v-if="slotOffer || paidSlot && ['waiting', 'starting', 'failed'].includes(paidSlot.state)" class="paid-slot-actions">
        <template v-if="slotOffer">
          <el-button :disabled="applyingSlot" @click="requestPaidSlot('reserve')">预约空闲槽位 · {{ paidSlotPrices.reserve }}g</el-button>
          <el-button :disabled="applyingSlot" @click="requestPaidSlot('immediate')">等不及了，现在执行</el-button>
          <span v-if="applyingSlotKind" role="status">{{ applyingSlotKind === 'immediate' ? '正在分配一次性钞能力任务槽位中' : '正在预约公共备用任务槽位' }}</span>
        </template>
        <template v-else-if="paidSlot">
          <span role="status">{{ paidSlot.state === 'failed' ? paidSlot.failure || '任务槽位分配失败' : paidSlot.kind === 'immediate' ? '正在分配一次性钞能力任务槽位中' : paidSlot.state === 'starting' ? '正在启动任务…' : '正在预约公共备用任务槽位' }}</span>
          <el-button v-if="paidSlot.state === 'waiting'" text @click="cancelPaidSlot">{{ paidSlot.kind === 'immediate' ? '取消分配' : '取消预约' }}</el-button>
        </template>
      </div>
      <p v-if="availableMilk !== undefined && availableMilk < 200" class="milk-balance-notice" role="status">
        {{ availableMilk < 15 ? '可用奶粉不足 15g，请充值后发送新消息。' : '奶粉余额不足 200g，请及时充值。' }}
      </p>
      <form v-if="available" class="composer" :class="{ 'composer-compact': compactComposer }" @submit.prevent="sendMessage()" @input="activity" @dragover="dragComposerFiles" @drop.stop="dropComposerFiles">
        <button type="button" class="composer-context" :class="{ 'context-compacting': contextCompacting }"
          :disabled="contextCompacting || contextLocked || live?.contextPercent === undefined" :title="contextLabel" :aria-label="contextLabel" @click="compactContext">
          <svg v-if="contextLocked" viewBox="0 0 24 24" aria-hidden="true">
            <clipPath :id="contextClip"><circle cx="12" cy="12" r="7" /></clipPath>
            <rect x="5" :y="19 - waterHeight" width="14" :height="waterHeight" :clip-path="'url(#' + contextClip + ')'" fill="#7dc8f6" />
            <g fill="none" stroke="var(--app-muted)" stroke-width="2"><circle cx="12" cy="12" r="8" /><path d="m6.4 6.4 11.2 11.2" /></g>
          </svg>
          <svg v-else viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" fill="none" stroke="var(--app-line)" stroke-width="2" />
            <circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2" pathLength="100" :stroke-dasharray="(contextCompacting ? 28 : live?.contextPercent ?? 0) + ' 100'" transform="rotate(-90 12 12)" />
          </svg>
        </button>
        <button type="button" class="composer-speed" :disabled="loadingPreferences || savingPreferences" :aria-pressed="fastTurn" :title="fastTurn ? '加速推理' : '普通推理速度'" :aria-label="fastTurn ? '切换为普通推理速度' : '切换为加速推理'" @click="fastTurn = !fastTurn; savePreference()">
          <svg viewBox="0 0 24 24" :fill="fastTurn ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M13.4 2.5 5.5 13h5.3l-1 8.5L18.5 11H13z" /></svg>
        </button>
        <ComposerGlow :active="!!submissionHere" />
        <div class="composer-options">
          <ComposerOutputDirectory :directory="baseOutputDir" :locked="!!contextLocked" @choose="baseDirectoryPicker = selected"
            @clear="setBaseOutputDir()" @open="compressionDirectory" />
          <el-select v-model="policy" placement="top-start" :fallback-placements="['top-start']" class="composer-policy" :class="{ 'composer-policy-full': policy === 'full' }" aria-label="审批策略" :disabled="loadingPreferences || savingPreferences" @change="savePreference()"><el-option label="请求批准" value="request" /><el-option label="帮我批准" value="auto" /><el-option label="只读" value="readonly" /><el-option class="composer-policy-full" label="完全访问" value="full" /></el-select>
          <el-select v-model="model" placement="top-start" :fallback-placements="['top-start']" :style="{ '--composer-option-width': 'calc(' + Math.min(22, String(selectedModel?.label || model || '默认模型').length) + 'ch + 42px)' }" placeholder="默认模型" aria-label="Codex模型" :disabled="!modelList.length || loadingPreferences || savingPreferences" @change="savePreference(true)"><el-option v-for="m in modelList" :key="m.model" :label="m.label" :value="m.model" /></el-select>
          <el-select v-model="effort" placement="top-start" :fallback-placements="['top-start']" :style="{ '--composer-option-width': 'calc(' + Math.max(5, effort.length) + 'ch + 30px)' }" placeholder="强度" aria-label="推理强度" :disabled="!selectedModel?.efforts?.length || loadingPreferences || savingPreferences" @change="savePreference()"><el-option v-for="e in selectedModel?.efforts || []" :key="e" :value="e" :label="e" /></el-select>
        </div>
        <el-alert v-if="composerError" :title="composerError" type="error" show-icon @close="composerError = ''" />
        <div v-if="attachments.length" class="composer-attachments">
          <span v-for="(item, index) in attachments" :key="item.path" class="composer-attachment" :title="item.name">
            <img v-if="item.image" :src="imagePreviewLink(item.path, 'upload', environment) + '&thumbnail=1'" :alt="'图片 ' + (attachments.slice(0, index + 1).filter(a => a.image).length)" width="42" height="42">
            <span v-else>{{ item.name }}</span>
            <button type="button" :aria-label="'移除' + item.name" @click="removeAttachment(index)">×</button>
          </span>
        </div>
        <el-alert v-if="withdrawWarning" title="请先备份并清空下方输入框的内容，才可撤回" type="warning" show-icon @close="withdrawWarning = false" />
        <el-input v-model="draft" :disabled="withdrawing || selected === draftSessionId" class="composer-editor" type="textarea" :autosize="{ minRows: 4, maxRows: 8 }" placeholder="向 Codex 发送消息，可粘贴图片；Enter 换行，Ctrl+Enter 发送" aria-label="发送给Codex的消息" @input="resetRecall" @keydown="recallMessage" @keydown.ctrl.enter.prevent="sendMessage()" />
        <div class="composer-tools">
          <div class="composer-attachments-tools">
            <PromptLibrary ref="promptLibrary" :request="request" :active="isActive" />
            <RuleLibrary v-if="isActive" ref="ruleLibrary" :request="api" :environment="environmentLabel || ''" :sessions="sessions" :session="selected" @new-session="newSession" />
            <el-dropdown class="composer-library-menu" trigger="click" placement="top-start" :teleported="false" popper-class="composer-library-popup" @command="openComposerMenu">
              <el-button class="composer-library-toggle" aria-label="更多输入选项"><span class="composer-library-icon" aria-hidden="true"></span></el-button>
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item command="prompts">提示词</el-dropdown-item>
                  <el-dropdown-item command="rules">规则</el-dropdown-item>
                  <el-dropdown-item class="composer-file-menu-item" command="file">+ 文件</el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
            <el-button class="composer-add-file" :disabled="selected === draftSessionId" @click="fileInput?.click()">+ 文件</el-button>
            <input ref="fileInput" hidden type="file" multiple @change="chooseFiles($event, true)" />
            <small v-if="pendingAttachments" role="status">正在上传 {{ pendingAttachments }} 项</small>
          </div>
          <div class="composer-send-controls">
            <div v-if="live?.busy" class="composer-turn-controls">
              <el-button @click="stopReply">停止</el-button>
              <el-button v-if="live.turnId" :disabled="!!pendingAttachments || !draft.trim() && !attachments.length" :loading="sending" @click="sendMessage(true)">插队发送</el-button>
            </div>
            <el-button native-type="submit" type="primary" :loading="sending" :disabled="!!pendingAttachments || loadingPreferences || savingPreferences || (!draft.trim() && !attachments.length) || ['waiting', 'starting'].includes(paidSlot?.state || '')">{{ live?.busy ? '排队发送' : '发送' }}</el-button>
          </div>
        </div>
        <p v-if="modelError" class="model-error">{{ modelError }} <el-button text @click="loadModels">重试</el-button></p>
      </form>
    </section>
    <section class="panel files" :inert="narrow && mobileTab !== 'files' || undefined"
      @dragover.prevent @drop.prevent="sendFiles(Array.from($event.dataTransfer?.files || []))">
      <div class="file-main-tabs" aria-label="右栏视图">
        <button type="button" :aria-pressed="panelMode === 'files'" @click="panelMode = 'files'">我的文件</button>
        <button v-if="sessionWorkspace" type="button" :aria-pressed="panelMode === 'workspace'" @click="panelMode = 'workspace'">工作区</button>
        <button type="button" :aria-pressed="panelMode === 'trash'" @click="showTrash">回收站</button>
        <button type="button" :aria-pressed="panelMode === 'compression'" @click="panelMode = 'compression'">压图</button>
        <button v-if="hasSubagents" type="button" class="agent-workspace-tab" :aria-pressed="panelMode === 'subagents'" @click="openSubagents()">子代理
          <ComposerGlow :active="agentTabNotice && panelMode !== 'subagents'" :cycle="1150" :halo=".36" />
        </button>
      </div>
      <SessionWorkspaceFiles v-if="panelMode === 'workspace' && sessionWorkspace" :key="selected + ':' + sessionWorkspace"
        :session="selected" :workspace="sessionWorkspace" :request="api" />
      <template v-else-if="panelMode === 'subagents'">
        <h2>子代理</h2>
        <div class="toolbar">
          <el-button v-for="agent in subagents" :key="agent.id" class="agent-tab" :class="{ 'agent-tab-selected': currentAgent === agent.id }" :aria-pressed="currentAgent === agent.id"
            :title="[agent.title, agent.state, agent.nativeId].filter(Boolean).join(' · ')" plain @click="openSubagents(agent.id)">
            <span class="agent-avatar" :style="{ '--agent-hue': avatar(agent.nativeId || agent.id).hue }" aria-hidden="true">{{ avatar(agent.nativeId || agent.id).glyph }}</span>{{ agent.title }}
            <ComposerGlow :active="Boolean(agent.marker && agentsRead[agent.id] !== agent.marker)" :cycle="1150" :halo=".36" />
          </el-button>
        </div>
        <p v-if="agentPending" role="status">正在读取…</p>
        <el-alert v-if="agentError" :title="agentError" type="error" />
        <div ref="agentView" class="side-scroll" @scroll.passive="agentScroll">
          <el-button v-if="currentAgent && agentBefore !== null" :loading="agentPending" text @click="openSubagents(currentAgent, true)">加载更早消息</el-button>
          <template v-for="item in subagentMessages" :key="item.id">
          <details v-if="item.step" class="codex-progress">
            <summary><template v-if="item.step.agent"><span class="agent-avatar" :style="{ '--agent-hue': avatar(item.step.agent.id).hue }" aria-hidden="true">{{ avatar(item.step.agent.id).glyph }}</span>{{ item.step.agent.name }} · {{ item.step.agent.state }}</template><template v-else>{{ item.step.label }}</template></summary>
            <pre v-if="item.step.text">{{ item.step.text }}</pre><pre v-if="item.step.output">{{ item.step.output }}</pre>
            <button v-if="item.step.image && item.step.imageSource && !failedImages.has(preview(item.step))" class="image-preview" type="button" @click="imageDialog = preview(item.step)">
              <CachedImage :source="preview(item.step)" :account="accountId" alt="会话图片" loading="lazy" @error="markBroken(preview(item.step))" />
            </button>
          </details>
          <article v-else class="message" :class="item.role">
            <small>{{ item.role === 'user' ? '委派任务' : '子代理' }}{{ item.time ? ' · ' + displayTime(item.time) : '' }}</small>
            <div v-html="DOMPurify.sanitize(md.render(item.text), { ADD_ATTR: ['target'] })" @click="messageAction"></div>
          </article>
          </template>
        </div>
      </template>
      <template v-else-if="panelMode === 'trash'">
        <div v-if="trash.length" class="toolbar"><el-button type="danger" plain :loading="trashBusy" @click="emptyTrash">清空</el-button></div>
        <div class="side-scroll"><p v-if="!trash.length">回收站为空。</p>
          <div v-for="item in trash" :key="item.id" class="trash-row"><span>{{ item.path }}</span><el-button @click="restore(item.id)">恢复文件</el-button></div>
        </div>
      </template>
      <template v-else-if="panelMode === 'files'">
      <el-alert v-if="fileNotice" :title="fileNotice" :type="fileNotice.includes('失败') ? 'error' : 'success'" show-icon @close="fileNotice = ''" />
      <el-alert v-if="uploadError" :title="uploadError" type="error" show-icon @close="uploadError = ''" />
      <div class="toolbar">
        <el-button @click="run(() => navigateDirectory(directory.split('/').slice(0,-1).join('/')))" :disabled="showingUploads || !directory">上级</el-button>
        <el-button @click="run(refreshFiles)">刷新</el-button><el-button :disabled="showingUploads" @click="folder">新建目录</el-button>
        <el-button :type="showingUploads ? 'primary' : 'default'" @click="showingUploads = !showingUploads">{{ showingUploads ? '返回文件夹' : '最近上传' }}</el-button>
      </div>
      <label class="upload"><span class="upload-title">上传文件 <span aria-hidden="true">↥</span></span><small>拖入文件或点击选择 · 单个文件最多 50 MB</small><input type="file" aria-label="选择要上传的文件" multiple @change="chooseFiles($event, false)" /></label>
      <nav v-if="!showingUploads" class="breadcrumb" aria-label="当前文件路径">
        <div ref="fileBreadcrumb" class="breadcrumb-path file-breadcrumb-path">
          <button type="button" :aria-current="!crumbs.length ? 'page' : undefined" @click="run(() => navigateDirectory(''))">根目录</button>
          <template v-for="(crumb, index) in crumbs" :key="crumb.path"><span aria-hidden="true">/</span><button type="button" :aria-current="index === crumbs.length - 1 ? 'page' : undefined" @click="run(() => navigateDirectory(crumb.path))">{{ crumb.name }}</button></template>
        </div>
        <div class="file-sort">
          <button type="button" :title="priorityLabels[filePriority]" :aria-label="priorityLabels[filePriority] + '，点击切换'" @click="filePriority = (filePriority + 1) % 3">{{ ['⇅', '▰↑', '▤↑'][filePriority] }}</button>
          <button type="button" :aria-label="fileOrder === 'time' ? '按时间排序，切换为按名称排序' : '按名称排序，切换为按时间排序'" :title="fileOrder === 'time' ? '按上传时间排序' : '按名称排序'" @click="fileOrder = fileOrder === 'time' ? 'name' : 'time'">{{ fileOrder === 'time' ? '◷' : 'A–Z' }}</button>
          <button type="button" :aria-label="fileAscending ? '升序，切换为降序' : '降序，切换为升序'" :title="fileAscending ? '升序' : '降序'" @click="fileAscending = !fileAscending">{{ fileAscending ? '↑' : '↓' }}</button>
        </div>
      </nav>
      <div v-if="!showingUploads && checked.length" class="file-batch-actions">
        <div>
          <el-button @click="checked = []">取消</el-button>
          <el-button @click="checked = sortedFiles.filter(file => !file.unsupported).map(file => file.path)">全选</el-button>
          <el-button v-if="checkedFiles.length && checkedFiles.every(file => !file.directory)" @click="referenceFiles(checkedFiles)">引用</el-button>
          <el-button @click="copy(checkedFiles.map(file => file.realPath).join('\n'))">拷贝路径</el-button>
        </div>
        <div>
          <el-button @click="beginBatch('copy')">复制</el-button>
          <el-button @click="beginBatch('move')">移动</el-button>
          <el-button :disabled="!checkedFiles.some(imageCandidates)" @click="compression?.openSelection(directory, checkedFiles)">压图</el-button>
          <el-button type="danger" plain @click="beginBatch('trash')">批量删</el-button>
        </div>
      </div>
      <div class="side-scroll" :class="{ 'scroll-thumb-active': scrolling.files }" @scroll.passive="showScrollThumb('files')">
      <button v-if="!showingUploads && uploads.some(row => row.state === 'sending')" type="button" class="file-home" @click="showingUploads = true">正在上传 {{ uploads.find(row => row.state === 'sending')?.progress }}% · 查看进度</button>
      <div v-if="showingUploads" class="recent-uploads" aria-label="最近上传">
        <p v-if="!uploads.length">暂无最近上传。</p>
        <article v-for="row in uploads.slice().reverse()" :key="row.id" class="upload-result">
          <strong>{{ row.name }}</strong>
          <el-progress :percentage="row.progress" :status="row.state === 'failed' ? 'exception' : row.state === 'done' ? 'success' : undefined" />
          <small v-if="row.state === 'waiting'">等待上传</small>
          <small v-else-if="row.state === 'sending'" role="status">{{ row.progress >= 99 ? '正在校验文件…' : '上传中' }}</small>
          <template v-else-if="row.result">
            <el-button text @click="copy(row.result.realPath)">路径</el-button>
            <el-button text @click="showPrompts(row.result)">提示词</el-button>
            <el-button text @click="referenceFiles([{ path: row.result.path, name: row.name, image: row.result.image }])">引用</el-button>
          </template>
          <template v-else><p role="alert">{{ row.error }}</p><el-button text @click="retryUpload(row)">重试上传</el-button></template>
        </article>
      </div>
      <template v-else>
        <small v-if="files.length >= 2000">当前只显示前2000项，请进入子目录查看。</small>
        <div v-for="f in sortedFiles" :key="f.path" class="file" :class="{ 'file-selection-locked': fileHolding || fileMenu }" @contextmenu.stop="openFileMenu($event, f)"
          @pointerdown="holdFile($event, f)" @pointermove="moveFileHold" @pointerup="clearFileHold" @pointercancel="clearFileHold"
          @click.capture="(event: MouseEvent) => { if (Date.now() - fileLongPress < 600) { event.preventDefault(); event.stopPropagation(); } }">
          <div class="file-head">
            <input v-if="!f.unsupported" v-model="checked" type="checkbox" :value="f.path" :aria-label="'选择' + f.name" />
            <button class="file-name" :disabled="f.unsupported || (!f.directory && f.size >= 10_000_000)" @click="openFile(f)">
              <CachedImage v-if="!f.unsupported && !f.directory && raster(f.name) && !failedImages.has(f.path)" class="file-thumbnail" :source="imagePreviewLink(f.path, 'upload', environment) + '&thumbnail=1'" :account="accountId" :version="f.version" loading="lazy" alt="" @error="markBroken(f.path)" />
              <svg v-else-if="f.directory" class="file-folder-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M1.5 5.5a2 2 0 0 1 2-2H9l2.2 2h9.3a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-17a2 2 0 0 1-2-2Z"/><path d="M1.5 9h21v9a2 2 0 0 1-2 2h-17a2 2 0 0 1-2-2Z"/></svg>
              <svg v-else viewBox="0 0 20 20" aria-hidden="true"><path d="M5 2.5h7l3 3v12H5z M12 2.5v4h3" /></svg>
              <span>{{ f.name }}</span>
            </button>
            <small>{{ f.unsupported ? '不支持链接' : f.directory ? directorySize(f.path) : Math.ceil(f.size / 1024) + ' KB' }}
              <span v-if="f.directory && directorySizes[f.path]?.files !== undefined" class="directory-counts"
                :aria-label="directorySizes[f.path].directories + ' 个子目录，' + directorySizes[f.path].files + ' 个文件'">
                <span aria-hidden="true">{{ directorySizes[f.path].directories }} <svg viewBox="0 0 20 20"><path d="M2 5h6l2 2h8v9H2Z"/></svg>
                  {{ directorySizes[f.path].files }} <svg viewBox="0 0 20 20"><path d="M5 2.5h7l3 3v12H5z M12 2.5v4h3"/></svg></span>
              </span>
            </small>
          </div>
          <div v-if="!f.unsupported" class="file-actions">
            <el-button text @click="copy(f.realPath)">路径</el-button><el-button text @click="showPrompts(f)">提示词</el-button>
            <el-button v-if="!f.directory" text @click="referenceFiles([f])">引用</el-button><el-button v-if="!f.directory" text @click="renameFile(f)">重命名</el-button>
            <a v-if="!f.directory" :href="'/api' + scoped('/files/download?path=' + encodeURIComponent(f.path))">下载</a>
            <a v-else :href="'/api' + scoped('/files/folder-download?path=' + encodeURIComponent(f.path))" target="_blank" rel="noopener">ZIP 下载</a>
            <el-button v-if="!f.directory && /\.(?:html?|svg)$/i.test(f.name)" text @click="openWebview(f.path)">webview</el-button>
            <el-button text type="danger" @click="remove(f)">回收</el-button>
          </div>
        </div>
      </template>
      </div>
      </template>
      <ImageCompressionPanel ref="compression" :request="api" :active="isActive" :visible="panelMode === 'compression'"
        @navigate="compressionDirectory" @show-jobs="panelMode = 'compression'"
        @problem="error => { if (error.code === 'MILK_INSUFFICIENT') notifyMilkShortage('压图未开始', error.message); }" />
    </section>
  </main>
  </div>
  <nav class="mobile-tabs" aria-label="工作台导航">
    <button v-for="tab in mobileTabs" :key="tab.id" type="button" :data-tab="tab.id" :aria-current="mobileTab === tab.id ? 'page' : undefined" @click="showTab(tab.id)">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="tab.icon" /></svg>
      <span>{{ tab.label }}</span>
    </button>
  </nav>
  <BatchFileDialog v-if="batchFile" v-bind="batchFile" :request="api" @close="batchFile = undefined" @done="batchFinished" />
  <BatchFileDialog v-if="workspacePicker" operation="workspace" :items="[]" :initial-folder="workspacePicker.path" :request="workspaceTree"
    :select-workspace="chooseWorkspace" @close="workspacePicker = undefined" />
  <el-dialog :model-value="!!fullCode" title="代码全文" append-to-body align-center width="55vw"
    :fullscreen="narrow" class="full-code-dialog" @close="fullCode = undefined">
    <template v-if="fullCode">
      <div class="full-code-toolbar">
        <strong>{{ fullCode.language || '纯文本' }}</strong>
        <el-button :aria-pressed="fullCodeWrap" :type="fullCodeWrap ? 'primary' : 'default'" @click="fullCodeWrap = !fullCodeWrap">自动换行</el-button>
        <el-button @click="copy(fullCode.text)">复制代码</el-button>
      </div>
      <pre class="full-code-content" :class="{ 'full-code-wrap': fullCodeWrap }"><code v-html="fullCode.html"></code></pre>
    </template>
  </el-dialog>
  <BatchFileDialog v-if="baseDirectoryPicker !== undefined" operation="select" :items="[]" :request="api" :initial-folder="baseOutputDir"
    @close="baseDirectoryPicker = undefined" @select="value => setBaseOutputDir(value, baseDirectoryPicker)" />
  <Teleport to="body">
    <div v-if="fileMenu" class="file-context-backdrop" @click.self="fileMenu = undefined" @contextmenu.prevent>
      <div class="file-context-menu" role="group" aria-label="文件操作" :style="{ left: fileMenu.x + 'px', top: fileMenu.y + 'px' }" @keydown.esc.stop="fileMenu = undefined">
        <button type="button" @click="renameFile(fileMenu.file); fileMenu = undefined">重命名</button>
        <a :href="'/api' + scoped('/files/folder-download?path=' + encodeURIComponent(fileMenu.file.path))" target="_blank" rel="noopener" @click="fileMenu = undefined">ZIP 下载</a>
        <button type="button" @click="beginFileMenuBatch('copy')">复制</button>
        <button type="button" @click="beginFileMenuBatch('move')">移动</button>
        <button type="button" @click="copy(fileMenu.file.realPath); fileMenu = undefined">路径</button>
        <button type="button" @click="showPrompts(fileMenu.file); fileMenu = undefined">提示词</button>
        <button v-if="imageCandidates(fileMenu.file)" type="button" @click="compression?.open(fileMenu.file); fileMenu = undefined">批量压缩到JPG</button>
      </div>
    </div>
  </Teleport>
  <UploadFilePreview v-if="previewFile" :file="previewFile" :account="accountId" :environment="environment" :request="api"
    :previous="previewPosition > 0" :next="previewPosition >= 0 && previewPosition + 1 < previewableFiles.length" @navigate="switchPreview"
    @close="previewFile = undefined" @saved="run(refreshFiles)" />
  <el-dialog v-model="showingPrompts" :title="promptItem?.directory ? '目录提示词' : '文件提示词'" width="min(680px, 94vw)">
    <p class="path">{{ promptItem?.realPath }}</p>
    <el-alert v-if="promptCopyError" :title="promptCopyError" type="error" show-icon :closable="false" />
    <div class="file-prompt-options">
      <div v-for="(option, index) in promptOptions" :key="option.label" class="file-prompt-option">
        <div><strong>{{ option.label }}</strong><p>{{ option.text }}</p></div>
        <el-button :aria-label="'复制' + option.label" @click="copyPromptOption(option.text, index)">{{ copiedPrompt === index ? '已复制' : '复制' }}</el-button>
      </div>
    </div>
  </el-dialog>
  </template>
</template>
