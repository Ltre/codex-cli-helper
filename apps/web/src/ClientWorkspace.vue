<script setup lang="ts">
import { computed, nextTick, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue';
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import { io, type Socket } from 'socket.io-client';
import { ElMessageBox, ElNotification } from 'element-plus';
import QuotaBadge from './QuotaBadge.vue';
import CodexSignIn from './CodexSignIn.vue';
import PromptLibrary from './PromptLibrary.vue';
import { filePrompt, filePromptOptions, type PromptItem } from './prompts';
import { displayTime } from './display-time';
import { imagePreviewLink, mergeTranscript, replyImages, uploadDownloadLink, type ConversationMessage, type ConversationStep, type LiveTurn } from './conversation-content';
const props = defineProps<{
  request: (url: string, method?: string, body?: any, signal?: AbortSignal) => Promise<any>;
  csrf: string;
  accountId: number;
  environment: string;
}>();
const error = ref('');
const isActive = ref(false);
let alive = true;
let opened = false;
function scoped(url: string) {
  return url + (url.includes('?') ? '&' : '?') + 'environment=' + encodeURIComponent(props.environment);
}
const api = (url: string, method?: string, body?: any, signal?: AbortSignal) => {
  if (!alive) return Promise.reject(new Error('工作区已关闭'));
  return props.request(scoped(url), method, body, signal);
};
const available = ref(false);
const fileInput = ref<HTMLInputElement>();
const files = ref<any[]>([]), directory = ref(''), sessions = ref<any[]>([]), selected = ref('');
const events = ref<ConversationMessage[]>([]), cursor = ref(0), generation = ref(''), uploadRoot = ref('');
const uploads = ref<{ name: string; progress: number; result?: string }[]>([]), trash = ref<any[]>([]), showingTrash = ref(false);


const draft = ref(''), sending = ref(false), composerError = ref(''), sessionNotice = ref(''), modelList = ref<any[]>([]), model = ref(''), effort = ref(''), modelError = ref('');
const quota = ref<any>(), quotaError = ref(''), live = ref<LiveTurn>(), attachments = ref<{ path: string; name: string }[]>([]);
const finishedTurns = ref<LiveTurn[]>([]);
const selectedModel = computed(() => modelList.value.find(m => m.model === model.value));
async function loadModels() { try { modelList.value = (await api('/models')).models; if (!model.value) { model.value = modelList.value[0]?.model || ''; effort.value = selectedModel.value?.defaultEffort || ''; } modelError.value = ''; } catch (e: any) { modelError.value = e.message; } }
async function loadQuota() { try { quota.value = await api('/quota'); quotaError.value = ''; } catch (e: any) { quotaError.value = e.message; } }
async function newSession() { await run(async () => { const r = await api('/sessions', 'POST', {}); await refreshSessions(); await choose(r.id); sessionNotice.value = '新会话已创建。'; }); }
async function pinSession(s: any) { await run(async () => { await api('/sessions/' + s.id + '/pin', 'PUT', { pinned: !s.pinned }); await refreshSessions(); sessionNotice.value = s.pinned ? '已取消置顶。' : '会话已置顶。'; }); }
async function deleteSession(s: any) {
  try { await ElMessageBox.confirm('永久删除“' + s.title + '”及其派生子会话？Codex原始会话记录也会删除，无法恢复。', '删除Codex会话', { type: 'warning', confirmButtonText: '永久删除', cancelButtonText: '取消' }); } catch { return; }
  await run(async () => {
    let removed = '会话已删除。';
    try { await api('/sessions/' + s.id, 'DELETE'); }
    catch (e: any) {
      if (!e.message?.includes('从 Web 列表移除')) throw e;
      try { await ElMessageBox.confirm(e.message, '移除 Web 列表条目', { confirmButtonText: '仅从列表移除', cancelButtonText: '取消' }); }
      catch { return; }
      await api('/sessions/' + s.id + '/hide', 'POST');
      removed = '已从 Web 列表移除。原始记录保留。';
    }
    if (selected.value === s.id) { selected.value = ''; events.value = []; live.value = undefined; }
    await refreshSessions(); sessionNotice.value = removed;
  });
}
async function sendMessage(steer = false) {
  if (!available.value || loadingPreferences.value || savingPreferences.value || sending.value || (!draft.value.trim() && !attachments.value.length)) return;
  const expectedTurnId = live.value?.turnId;
  if (steer && (!live.value?.busy || !expectedTurnId)) return;
  sending.value = true; composerError.value = '';
  try {
    if (!selected.value) {
      const initial = { model: model.value, effort: effort.value };
      const r = await api('/sessions', 'POST', {});
      await refreshSessions(); await choose(r.id);
      if (initial.model) {
        model.value = initial.model; effort.value = initial.effort;
        await api('/sessions/' + r.id + '/preferences', 'PUT', preferenceBody());
      }
    }
    const id = selected.value, text = draft.value, currentAttachments = attachments.value.slice();
    await api('/sessions/' + id + '/messages', 'POST', { text, images: currentAttachments.map(i => i.path),
      mode: steer ? 'steer' : 'queue', ...(steer ? { expectedTurnId } : {}),
      ...(model.value ? { model: model.value } : {}), ...(effort.value ? { effort: effort.value } : {}) });
    if (draft.value === text) draft.value = '';
    attachments.value = attachments.value.filter(image => !currentAttachments.includes(image));
    watchLive();
  } catch (e: any) { if (e.status === 409 && /Codex 登录状态/.test(e.message)) { available.value = false; void signIn.value?.retry(); } composerError.value = e.message; if (isActive.value) ElNotification({ title: '消息未发送', message: e.message, type: 'error', position: 'bottom-right', duration: 10000 }); }
  finally { sending.value = false; }
}
async function stopReply() { await run(async () => { await api('/sessions/' + selected.value + '/stop', 'POST', {}); }); }
async function controlQueue(operation: 'retry' | 'clear') {
  const id = selected.value;
  await run(async () => {
    await api('/sessions/' + id + '/queue', 'POST', { operation });
    const state = await api('/sessions/' + id + '/live');
    if (id === selected.value) setLive(state);
  });
}

const mobileTab = ref('sessions'), checked = ref<string[]>([]);
const crumbs = computed(() => directory.value.split('/').filter(Boolean).map((name, i, all) => ({ name, path: all.slice(0, i + 1).join('/') })));
let socket: Socket | undefined, timer: ReturnType<typeof setInterval> | undefined, lastHistoryRead = 0;
let historyController: AbortController | undefined, logController: AbortController | undefined;
let liveController: AbortController | undefined, liveTimer: ReturnType<typeof setTimeout> | undefined;
let liveSession = '';
const historyWarning = ref('');
const historyLoaded = ref(false);
const logOpen = ref(false), logLoading = ref(false), logText = ref(''), logError = ref(''), logTruncated = ref(false);
const dismissedHistory = new Set<string>();
function dismissHistory() {
  dismissedHistory.add(selected.value + ':' + historyWarning.value);
  historyWarning.value = '';
}
const md = new MarkdownIt({ html: false, linkify: false, breaks: true });
const download = (href: string) => uploadDownloadLink(href, uploadRoot.value, props.environment);
const validateLink = md.validateLink.bind(md);
md.validateLink = href => !!download(href) || validateLink(href);
md.renderer.rules.link_open = (tokens, index, options, _env, self) => {
  const url = download(tokens[index].attrGet('href') || '');
  if (url) tokens[index].attrSet('href', url);
  return self.renderToken(tokens, index, options);
};
const image = md.renderer.rules.image!;
md.renderer.rules.image = (tokens, index, options, env, self) => {
  const url = download(tokens[index].attrGet('src') || '');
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
const transcript = computed(() => mergeTranscript(events.value, live.value?.busy ? [...finishedTurns.value, live.value] : finishedTurns.value));
const imagesByReply = computed(() => replyImages(transcript.value, live.value?.busy ? live.value.turnId : undefined));
const attachedSteps = computed(() => new Set([...imagesByReply.value.values()].flat().map(preview)));
const messages = computed(() => transcript.value.map(message => {
  const previews = new Set((imagesByReply.value.get(message.id) ?? []).map(preview));
  const blocks = md.parse(message.text, {});
  for (const block of blocks) for (const token of block.children ?? []) {
    if (token.type !== 'link_open') continue;
    const url = download(token.attrGet('href') ?? '');
    const relative = url && new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('path');
    if (relative && raster(relative)) previews.add(imagePreviewLink(relative, 'upload', props.environment));
  }
  const rendered = md.renderer.render(blocks, md.options, { previews });
  return { ...message, html: DOMPurify.sanitize(rendered), previews: [...previews] };
}));
function raster(path: string) { return /\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(path); }
const failedImages = ref(new Set<string>());
const imageDialog = ref('');
function preview(step: ConversationStep) { return imagePreviewLink(step.image!, step.imageSource!, props.environment); }
function markBroken(source: string) { failedImages.value = new Set(failedImages.value).add(source); }
const historyBox = ref<HTMLElement>();
const following = ref(true);
const readingPosition = new Map<string, number>();
function rememberPosition() {
  const view = historyBox.value;
  if (!view || !selected.value) return;
  following.value = view.scrollHeight - view.scrollTop - view.clientHeight < 72;
  const key = storageKey + ':offset:' + selected.value;
  if (following.value) { readingPosition.delete(selected.value); sessionStorage.removeItem(key); }
  else { readingPosition.set(selected.value, view.scrollTop); sessionStorage.setItem(key, String(view.scrollTop)); }
}
function toLatest() {
  const view = historyBox.value;
  if (view && following.value) view.scrollTop = view.scrollHeight;
}
watch([messages, () => live.value?.revision], async () => { await nextTick(); toLatest(); }, { flush: 'post' });
const fileNotice = ref('');
async function run(action: () => Promise<any>) { error.value = ''; try { return await action(); } catch (e: any) { error.value = e.message || '操作失败'; if (isActive.value) ElNotification({ title: '操作未完成', message: error.value, type: 'error', position: 'bottom-right', duration: 10000 }); } }
async function refreshFiles() {
  const requested = directory.value;
  const result = await api('/files?path=' + encodeURIComponent(requested));
  if (directory.value !== requested) return;
  files.value = result.files; uploadRoot.value = result.uploadRoot || ''; checked.value = [];
}
async function refreshSessions() { sessions.value = (await api('/sessions')).sessions; }
async function readHistory(immediate = false) {
  if (!available.value || !selected.value || historyController || !alive || (!immediate && Date.now() - lastHistoryRead < 1800)) return;
  const id = selected.value, controller = new AbortController();
  historyController = controller;
  lastHistoryRead = Date.now();
  try {
    for (let index = 0; index < 6; index++) {
      const offset = cursor.value, version = generation.value;
      const query = new URLSearchParams({ cursor: String(offset), timeline: '1' });
      if (version && version !== 'pending') query.set('generation', version);
      const page = await api('/sessions/' + id + '/events?' + query, 'GET', undefined, controller.signal);
      if (controller.signal.aborted || id !== selected.value) return;
      if (page.generation === 'pending' && version && version !== 'pending') return;
      if (page.reset || version !== page.generation || page.cursor < offset) events.value = page.events;
      else if (page.events.length) events.value.push(...page.events);
      if (Array.isArray(page.turns)) {
        const snapshots = new Map<string, LiveTurn>(page.turns.map((turn: LiveTurn) => [turn.turnId!, turn]));
        for (const turn of finishedTurns.value) if (turn.turnId) snapshots.set(turn.turnId, turn);
        finishedTurns.value = [...snapshots.values()].sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? '')).slice(-32);
      }
      cursor.value = page.cursor; generation.value = page.generation;
      historyLoaded.value = true; historyWarning.value = '';
      await nextTick();
      if (!page.more || page.cursor <= offset && version === page.generation) break;
    }
  } catch (e: any) {
    if (!controller.signal.aborted && id === selected.value && !dismissedHistory.has(id + ':' + e.message)) historyWarning.value = e.message;
  } finally { if (historyController === controller) historyController = undefined; }
}

function setLive(result: LiveTurn) {
  if (live.value?.revision && result.revision < live.value.revision && result.revision !== 0) return;
  live.value = result;
  if (result.busy || !result.turnId) return;
  if (!finishedTurns.value.some(turn => turn.turnId === result.turnId)) {
    finishedTurns.value = [...finishedTurns.value.slice(-31), result];
    void readHistory(true);
  }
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
    if (!controller.signal.aborted) logError.value = e.message;
  } finally {
    if (!controller.signal.aborted) logLoading.value = false;
  }
}

function watchLive() {
  if (isActive.value && available.value && selected.value === liveSession && liveController && !liveController.signal.aborted) return;
  liveController?.abort();
  clearTimeout(liveTimer);
  if (!isActive.value || !available.value || !selected.value) return;
  const id = selected.value, controller = new AbortController();
  liveSession = id;
  liveController = controller;
  async function update() {
    let next = 1400;
    try {
      const since = live.value?.busy ? live.value.revision ?? -1 : -1;
      const result = await api('/sessions/' + id + '/live?since=' + since, 'GET', undefined, controller.signal);
      if (controller.signal.aborted || selected.value !== id) return;
      setLive(result);
      if (result.busy) next = 60;
    } catch {
      if (controller.signal.aborted) return;
    }
    if (!controller.signal.aborted && selected.value === id) liveTimer = setTimeout(update, next);
  }
  void update();
}
watch([selected, isActive, available], watchLive);
const storageKey = 'session:' + props.accountId + ':' + props.environment;
const loadingPreferences = ref(false), savingPreferences = ref(false);
let preferenceEpoch = 0;
let savedPreference = { model: '', effort: '' };
function preferenceBody() { return { model: model.value, ...(effort.value ? { effort: effort.value } : {}) }; }
async function choose(id: string) {
  mobileTab.value = 'conversation';
  if (id === selected.value) return readHistory(true);
  historyController?.abort(); historyController = undefined;
  logController?.abort(); logOpen.value = false;
  rememberPosition();
  const savedOffset = sessionStorage.getItem(storageKey + ':offset:' + id);
  const savedPosition = readingPosition.get(id) ?? (savedOffset ? Number(savedOffset) : undefined);
  following.value = savedPosition === undefined;
  const epoch = ++preferenceEpoch;
  lastHistoryRead = 0; selected.value = id; cursor.value = 0; generation.value = '';
  events.value = []; finishedTurns.value = []; live.value = undefined; historyWarning.value = ''; historyLoaded.value = false;
  void readHistory(true).then(async () => {
    await nextTick();
    if (epoch === preferenceEpoch && savedPosition !== undefined && historyBox.value) historyBox.value.scrollTop = savedPosition;
  });
  imageDialog.value = '';
  sessionStorage.setItem(storageKey, id);
  loadingPreferences.value = true;
  model.value = '';
  effort.value = '';
  modelError.value = '';
  try {
    const saved = await api('/sessions/' + id + '/preferences');
    if (epoch !== preferenceEpoch) return;
    model.value = saved.model || modelList.value[0]?.model || '';
    effort.value = saved.effort || selectedModel.value?.defaultEffort || '';
    savedPreference = { model: model.value, effort: effort.value };
  } catch (e: any) {
    if (epoch === preferenceEpoch) modelError.value = e.message;
  } finally {
    if (epoch === preferenceEpoch) loadingPreferences.value = false;
  }
}
async function savePreference(modelChanged = false) {
  if (modelChanged) effort.value = selectedModel.value?.defaultEffort || '';
  const id = selected.value;
  if (!id || !model.value) return;
  savingPreferences.value = true;
  try {
    await api('/sessions/' + id + '/preferences', 'PUT', preferenceBody());
    if (id === selected.value) { savedPreference = { model: model.value, effort: effort.value }; modelError.value = ''; }
  } catch (e: any) {
    if (id === selected.value) {
      model.value = savedPreference.model; effort.value = savedPreference.effort; modelError.value = e.message;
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
function codexReady(ready: boolean) {
  if (!isActive.value) return;
  const changed = available.value !== ready;
  available.value = ready;
  if (!ready) {
    socket?.disconnect();
    showingTrash.value = false;
    showingPrompts.value = false;
  } else if (changed) {
    void run(start);
    void loadModels();
    void loadQuota();
  }
}
async function start() {
  socket?.disconnect();
  socket = io({ transports: ['websocket', 'polling'], auth: { environment: props.environment } });
  socket.on('sessions.changed', data => { if (isActive.value) sessions.value = data.sessions; });
  await Promise.all([refreshFiles(), refreshSessions()]);
  if (!opened) {
    opened = true;
    const prior = sessionStorage.getItem(storageKey);
    if (prior && sessions.value.some(s => s.id === prior)) await choose(prior);
  }
}
async function folder() { const name = prompt('新建文件夹名称'); if (!name) return; await run(async () => { await api('/files/folder', 'POST', { path: [directory.value, name].filter(Boolean).join('/') }); await refreshFiles(); }); }
async function renameFile(file: any) { const name = prompt('新的文件名', file.name); if (!name || name === file.name) return; await run(async () => { await api('/files/rename', 'POST', { source: file.path, destination: [directory.value, name].filter(Boolean).join('/') }); await refreshFiles(); }); }
async function renameSession(session: { id: string; title: string }) {
  let title: string;
  try {
    const answer = await ElMessageBox.prompt('输入会话标题', '修改会话标题', {
      inputValue: session.title, inputValidator: value => !!value.trim() && value.trim().length <= 120 || '请输入 1～120 个字符',
      confirmButtonText: '保存', cancelButtonText: '取消',
    });
    title = answer.value;
  } catch { return; }
  await run(async () => { await api('/sessions/' + session.id + '/title', 'PUT', { title }); await refreshSessions(); });
}
async function remove(file: any) { if (!confirm('将“' + file.name + '”移入回收站？')) return; await run(async () => { try { await api('/files/trash', 'POST', { path: file.path }); await refreshFiles(); fileNotice.value = '“' + file.name + '”已移入回收站。'; } catch (e: any) { fileNotice.value = '“' + file.name + '”回收失败：' + e.message; throw e; } }); }
async function showTrash() { await run(async () => { trash.value = (await api('/trash')).entries; showingTrash.value = true; }); }
async function restore(id: string) { await run(async () => { await api('/trash/restore', 'POST', { id }); await showTrash(); await refreshFiles(); }); }
async function copy(value: string) { await run(async () => { await navigator.clipboard.writeText(value); }); }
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
async function sendFiles(items: FileList | File[]) {
  if (!isActive.value || !available.value || !alive) return;
  for (const file of Array.from(items)) {
    if (!alive) return;
    const row = { name: file.name, progress: 0, result: '' }; uploads.value.push(row); const state = uploads.value[uploads.value.length - 1];
    await run(() => new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest(), data = new FormData(); data.append('file', file, file.name || 'pasted.png');
      xhr.open('POST', '/api' + scoped('/uploads')); xhr.setRequestHeader('x-csrf-token', props.csrf);
      xhr.upload.onprogress = e => { if (e.lengthComputable) state.progress = Math.round(e.loaded / e.total * 100); };
      xhr.onerror = () => { state.result = '网络失败'; reject(new Error('上传网络失败')); };
      xhr.onload = () => { if (!alive) { reject(new Error('登录状态已改变，未附加原账号文件')); return; } let r; try { r = JSON.parse(xhr.responseText); } catch { r = {}; } if (xhr.status >= 400) { state.result = r.error || '上传失败'; reject(new Error(state.result)); } else { state.result = r.realPath; state.progress = 100; if (r.image) attachments.value.push({ path: r.path, name: file.name || 'pasted.png' }); resolve(); } };
      xhr.send(data);
    }));
  }
  await run(refreshFiles);
}
function paste(event: ClipboardEvent) { if (!isActive.value || !available.value) return; const items = event.clipboardData?.files; if (items?.length) { event.preventDefault(); void sendFiles(items); } }
onMounted(() => { document.addEventListener('paste', paste); });
onActivated(() => {
  isActive.value = true;
  timer = setInterval(() => {
    if (available.value && selected.value) void readHistory();
  }, 400);
});
function suspend() {
  isActive.value = false;
  available.value = false;
  liveController?.abort();
  historyController?.abort(); historyController = undefined;
  logController?.abort(); logOpen.value = false;
  clearTimeout(liveTimer);
  socket?.disconnect();
  if (timer) clearInterval(timer);
  showingTrash.value = false;
  showingPrompts.value = false;
}
onDeactivated(suspend);
onUnmounted(() => { alive = false; suspend(); document.removeEventListener('paste', paste); });
</script>

<template>
  <main v-show="!available" class="codex-login-shell">
    <CodexSignIn ref="signIn" :request="api" :active="isActive" @ready="codexReady" @identity="codexIdentity = $event" />
  </main>
  <template v-if="available">
  <nav class="mobile-tabs"><el-button v-for="(label, key) in { files: '文件', sessions: '会话列表', conversation: '会话内容' }" :key="key" :type="mobileTab === key ? 'primary' : 'default'" @click="mobileTab = key">{{ label }}</el-button></nav>
    <main class="workspace" :class="'tab-' + mobileTab">
    <section class="panel session-list"><div class="panel-heading"><h2>Codex 会话</h2><el-button text @click="run(refreshSessions)">刷新</el-button></div><el-button class="new-session" type="primary" plain @click="newSession">＋ 新建会话</el-button><p v-if="sessionNotice" class="row-result success" role="status">{{ sessionNotice }}</p><p v-if="!sessions.length" class="empty-sessions">还没有会话。新建后即可开始，也可在原终端运行 Codex。</p><div v-for="s in sessions" :key="s.id" class="session-wrap"><button class="session" :class="{ active: selected === s.id }" @click="choose(s.id)"><strong>{{ s.pinned ? '⌃ ' : '' }}{{ s.title }}</strong><small>{{ displayTime(s.modified) }}</small></button><div class="session-actions"><el-button text aria-label="修改会话标题" title="修改会话标题" @click="renameSession(s)">✎</el-button><el-button text @click="pinSession(s)">{{ s.pinned ? '取消置顶' : '置顶' }}</el-button><el-button text type="danger" @click="deleteSession(s)">删除</el-button></div></div><QuotaBadge  :identity="codexIdentity" :value="quota" :error="quotaError" @refresh="loadQuota" /></section>
    <section class="panel conversation">
      <div class="panel-heading">
        <h2>会话内容</h2>
        <small v-if="live?.busy" role="status">{{ live.status }}</small>
        <el-button v-if="selected" class="conversation-log-button" text size="small" @click="openLog">log</el-button>
      </div>
      <el-alert v-if="historyWarning" title="历史暂时无法读取" :description="historyWarning" type="warning" show-icon @close="dismissHistory" />
      <div ref="historyBox" class="conversation-history" @scroll.passive="rememberPosition" @load.capture="toLatest">
        <p v-if="!selected" class="conversation-empty">选择左侧会话，或直接输入消息开始新会话。</p>
        <p v-else-if="!messages.length && !historyWarning" class="conversation-empty">{{ historyLoaded ? '还没有可显示的消息。' : '正在读取会话…' }}</p>
        <template v-for="m in messages" :key="m.turnId && m.itemId ? m.turnId + ':' + m.itemId + ':' + m.role : m.id">
          <div v-if="m.step?.imageState" class="image-operation" :data-state="m.step.imageState" role="status">
            <div v-if="m.step.imageState === 'running'" class="image-progress" aria-hidden="true"><i v-for="tile in 12" :key="tile" :style="{ '--tile': tile }"></i></div>
            <span>{{ m.step.imageState === 'running' ? '正在生成图片' : m.step.imageState === 'failed' ? '图片生成未完成' : '图片已生成' }}</span>
            <button v-if="m.step.image && m.step.imageSource && !attachedSteps.has(preview(m.step)) && !failedImages.has(preview(m.step))" class="image-preview" type="button" @click="imageDialog = preview(m.step)">
              <img :src="preview(m.step)" alt="生成的图片" @load="toLatest" @error="markBroken(preview(m.step))" />
            </button>
            <small v-if="m.step.image && m.step.imageSource && failedImages.has(preview(m.step))">图片暂不可读取。</small>
            <small v-else-if="m.step.text">{{ m.step.text }}</small>
          </div>
          <details v-else-if="m.step" class="codex-progress">
            <summary><span aria-hidden="true" class="operation-dot" :class="{ working: !m.step.done }"></span>{{ m.step.label }}<small>{{ m.step.status || (m.step.done ? '已完成' : '执行中') }}</small></summary>
            <pre v-if="m.step.text">{{ m.step.text }}</pre>
            <pre v-if="m.step.output">{{ m.step.output }}</pre>
          </details>
          <article v-else class="message" :class="m.role">
            <small>{{ m.role === 'user' ? '你' : 'Codex' }}{{ m.time ? ' · ' + displayTime(m.time) : '' }}</small>
            <div v-html="m.html"></div>
            <div v-if="m.previews.length" class="message-images">
              <template v-for="source in m.previews" :key="source">
                <button v-if="!failedImages.has(source)" class="image-preview" type="button" @click="imageDialog = source">
                  <img :src="source" alt="会话图片" @error="markBroken(source)" />
                </button>
                <button v-else class="image-retry" type="button" @click="failedImages.delete(source)">图片暂不可读取，重试</button>
              </template>
            </div>
          </article>
        </template>
        <div v-for="approval in live?.approvals || []" :key="approval.id" class="approval-card" role="status">
          <strong>待审批 · {{ approval.title }}</strong>
          <pre v-if="approval.details">{{ approval.details }}</pre>
          <el-button size="small" :disabled="pendingApprovals.has(approval.id)" @click="answerApproval(approval.id, 'decline')">拒绝</el-button>
          <el-button size="small" v-if="approval.canAcceptForSession" :disabled="pendingApprovals.has(approval.id)" @click="answerApproval(approval.id, 'acceptForSession')">本次会话允许</el-button>
          <el-button size="small" type="primary" v-if="approval.canAccept" :disabled="pendingApprovals.has(approval.id)" @click="answerApproval(approval.id, 'accept')">仅允许这次</el-button>
        </div>
        <details v-if="live?.queued?.length" class="queued-followups"><summary>排队消息（{{ live.queued.length }}）</summary><ol><li v-for="(text, index) in live.queued" :key="index">{{ text }}</li></ol><el-button v-if="!live.busy" text @click="controlQueue('retry')">继续发送</el-button><el-button text @click="controlQueue('clear')">清空等待消息</el-button></details><p v-if="live?.busy" class="conversation-working" role="status"><span class="operation-dot working" aria-hidden="true"></span>{{ live.status }}</p>
        <el-alert v-if="live?.error" :title="live.error" type="error" :closable="false" show-icon />
      </div>
      <button v-if="selected && !following" type="button" class="conversation-follow" @click="following = true; toLatest()">↓ 回到最新消息</button>
      <el-dialog :model-value="!!imageDialog" title="图片预览" width="min(900px, 94vw)" align-center append-to-body @close="imageDialog = ''">
        <img v-if="imageDialog" class="conversation-image-full" :src="imageDialog" alt="生成的图片" />
        <a v-if="imageDialog" :href="imageDialog + '&download=1'" class="image-download">下载图片</a>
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
      <form v-if="available" class="composer" @submit.prevent="sendMessage()"><el-alert v-if="composerError" :title="composerError" type="error" show-icon @close="composerError = ''" /><div v-if="attachments.length" class="composer-attachments"><el-tag v-for="(image, i) in attachments" :key="image.path" closable @close="attachments.splice(i, 1)">{{ image.name }}</el-tag></div><el-input v-model="draft" type="textarea" :autosize="{ minRows: 3, maxRows: 8 }" placeholder="向 Codex 发送消息，可粘贴图片；Enter 换行，Ctrl+Enter 发送" aria-label="发送给Codex的消息" @keydown.ctrl.enter.prevent="sendMessage()" /><div class="composer-tools"><div class="composer-attachments-tools">
        <PromptLibrary :request="request" :active="isActive" />
        <el-button text @click="fileInput?.click()">+ 文件</el-button>
        <input ref="fileInput" hidden type="file" multiple @change="e => { const target = e.target as HTMLInputElement; if (target.files) sendFiles(target.files); target.value = ''; }" />
      </div><div class="model-controls"><el-select v-model="model" placeholder="默认模型" aria-label="Codex模型" :disabled="!modelList.length || loadingPreferences || savingPreferences" @change="savePreference(true)"><el-option v-for="m in modelList" :key="m.model" :label="m.label" :value="m.model" /></el-select><el-select v-model="effort" placeholder="默认强度" aria-label="推理强度" :disabled="!selectedModel?.efforts?.length || loadingPreferences || savingPreferences" @change="savePreference()"><el-option v-for="e in selectedModel?.efforts || []" :key="e" :value="e" :label="e" /></el-select></div><el-button v-if="live?.busy" @click="stopReply">停止</el-button><el-button v-if="live?.busy && live.turnId" :disabled="!draft.trim() && !attachments.length" :loading="sending" @click="sendMessage(true)">插队发送</el-button><el-button native-type="submit" type="primary" :loading="sending" :disabled="loadingPreferences || savingPreferences || (!draft.trim() && !attachments.length)">{{ live?.busy ? '排队发送' : '发送 ↗' }}</el-button></div><p v-if="modelError" class="model-error">{{ modelError }} <el-button text @click="loadModels">重试</el-button></p></form>
    </section>
    <section class="panel files" @dragover.prevent @drop.prevent="sendFiles(Array.from($event.dataTransfer?.files || []))"><h2>我的文件</h2><el-alert v-if="fileNotice" :title="fileNotice" :type="fileNotice.includes('失败') ? 'error' : 'success'" show-icon @close="fileNotice = ''" /><div class="toolbar"><el-button @click="run(async () => { directory = directory.split('/').slice(0,-1).join('/'); await refreshFiles(); })" :disabled="!directory">上级</el-button><el-button @click="run(refreshFiles)">刷新</el-button><el-button @click="folder">新建目录</el-button><el-button @click="showTrash">回收站</el-button></div><nav class="breadcrumb" aria-label="当前文件路径">
        <button type="button" :aria-current="!crumbs.length ? 'page' : undefined" @click="run(async () => { directory = ''; await refreshFiles(); })">根目录</button>
        <template v-for="(crumb, index) in crumbs" :key="crumb.path"><span aria-hidden="true">/</span><button type="button" :aria-current="index === crumbs.length - 1 ? 'page' : undefined" @click="run(async () => { directory = crumb.path; await refreshFiles(); })">{{ crumb.name }}</button></template>
      </nav><el-button v-if="checked.length" @click="copyPrompt(files.filter(f => checked.includes(f.path)))">复制所选提示词（{{ checked.length }}）</el-button><label class="upload"><span class="upload-title">上传文件 <span aria-hidden="true">↥</span></span><small>拖入文件、粘贴截图或点击选择</small><input type="file" aria-label="选择要上传的文件" multiple @change="e => sendFiles((e.target as HTMLInputElement).files!)" /></label><div v-for="u in uploads" :key="u.name + u.result" class="upload-result"><span>{{ u.name }}</span><el-progress :percentage="u.progress" /><template v-if="u.result?.startsWith('/')"><el-button text @click="copy(u.result!)">复制实际路径</el-button><el-button text @click="copyPrompt([{ realPath: u.result! }])">复制提示词</el-button></template><small v-else>{{ u.result }}</small></div><small v-if="files.length >= 2000">当前只显示前2000项，请进入子目录查看。</small><div v-for="f in files" :key="f.path" class="file"><div class="file-head"><input v-if="!f.unsupported" v-model="checked" type="checkbox" :value="f.path" :aria-label="'选择' + f.name" /><button class="file-name" :disabled="f.unsupported" @click="f.directory ? run(async () => { directory = f.path; await refreshFiles(); }) : undefined"><img v-if="!f.unsupported && !f.directory && raster(f.name) && !failedImages.has(f.path)" class="file-thumbnail" :src="imagePreviewLink(f.path, 'upload', environment) + '&thumbnail=1'" loading="lazy" alt="" @error="markBroken(f.path)" /><svg v-else viewBox="0 0 20 20" aria-hidden="true"><path v-if="f.directory" d="M2.5 5h5l2 2h8v9h-15z" /><path v-else d="M5 2.5h7l3 3v12H5z M12 2.5v4h3" /></svg><span>{{ f.name }}</span></button><small>{{ f.unsupported ? '不支持链接' : f.directory ? '目录' : Math.ceil(f.size / 1024) + ' KB' }}</small></div><div v-if="!f.unsupported" class="file-actions"><el-button text @click="copy(f.realPath)">路径</el-button><el-button text @click="showPrompts(f)">提示词</el-button><el-button v-if="!f.directory" text @click="renameFile(f)">重命名</el-button><a v-if="!f.directory" :href="'/api' + scoped('/files/download?path=' + encodeURIComponent(f.path))">下载</a><a v-else :href="'/api' + scoped('/files/folder-download?path=' + encodeURIComponent(f.path))" target="_blank" rel="noopener">ZIP 下载</a><el-button text type="danger" @click="remove(f)">回收</el-button></div></div></section>
  </main>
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
  <el-dialog v-model="showingTrash" title="回收站"><p>原路径存在同名文件时不会覆盖。目录恢复尚未开放，内容会保留。</p><div v-for="t in trash" :key="t.id" class="trash-row"><span>{{ t.path }}</span><el-button @click="restore(t.id)">恢复文件</el-button></div></el-dialog>
  </template>
</template>
