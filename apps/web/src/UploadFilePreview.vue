<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ElMessageBox } from 'element-plus';
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import { cachedMedia } from './media-cache';

const props = defineProps<{ file: { name: string; path: string; version?: string }; account: number; environment: string; previous: boolean; next: boolean; request: (url: string, method?: string, body?: any) => Promise<any> }>();
const emit = defineEmits<{ close: []; saved: []; navigate: [direction: number] }>();
const photo = computed(() => /\.(png|jpe?g|gif|bmp|avif|webp)$/i.test(props.file.name));
const audio = computed(() => /\.(mp3|m4a|aac|flac|wav|opus|ogg)$/i.test(props.file.name));
const video = computed(() => /\.(mkv|webm|mp4|mov|avi|m4v|mpg|mpeg)$/i.test(props.file.name));
const markdown = computed(() => /\.(md|markdown)$/i.test(props.file.name));
const query = computed(() => '?' + new URLSearchParams({ path: props.file.path }));
const media = computed(() => '/api/files/media' + query.value + '&' + new URLSearchParams({ environment: props.environment }));
const original = ref(''), version = ref(''), allowed = ref(false), editing = ref(false), pending = ref(false), error = ref(''), diagram = ref('');
const loading = ref(false), transitioning = ref(false), mediaUrl = ref('');
const dirty = ref(false), dark = ref(false);
const openingEditor = ref(false);
const mount = ref<HTMLElement>();
const frame = ref<HTMLElement>();
let touch: { id: number; x: number; y: number; offset: number; tracking: boolean } | undefined;
let movement: Animation | undefined;
let revision = 0;
let editor: import('@codemirror/view').EditorView | undefined;
let changeTheme: (() => void) | undefined;
let alive = true;
const md = new MarkdownIt({ html: false, breaks: true });
const rendered = computed(() => markdown.value && original.value.length <= 512_000 ? DOMPurify.sanitize(md.render(original.value), { FORBID_TAGS: ['img'] }) : '');
watch(() => [props.file.path, props.file.version], async (_, __, cleanup) => {
  const id = ++revision;
  const abort = new AbortController();
  let objectUrl = '';
  cleanup(() => { abort.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); });
  original.value = version.value = diagram.value = error.value = ''; allowed.value = pending.value = false;
  mediaUrl.value = '';
  loading.value = true;
  try {
    if (photo.value || video.value || audio.value) {
      const body = await cachedMedia(media.value, props.account, props.file.version, abort.signal);
      if (abort.signal.aborted) return;
      if (body) objectUrl = URL.createObjectURL(body);
      mediaUrl.value = objectUrl || media.value;
      return;
    }
    const result = await props.request('/files/text' + query.value);
    if (!alive || id !== revision) return;
    original.value = result.text; allowed.value = result.editable; version.value = result.version;
    if (/\.(mmd|mermaid)$/i.test(props.file.name) && result.text.length < 30_000) {
      const { default: diagrams } = await import('mermaid');
      diagrams.initialize({ startOnLoad: false, securityLevel: 'strict', maxTextSize: 30_000, flowchart: { htmlLabels: false } });
      const { svg } = await diagrams.render('preview-' + crypto.randomUUID(), result.text);
      if (alive && id === revision) diagram.value = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ['foreignObject', 'style', 'a'] });
    }
  } catch (reason: any) { if (alive && id === revision) error.value = reason.message || '文件无法预览'; }
  finally { if (id === revision && !mediaUrl.value) loading.value = false; }
}, { immediate: true });
const canNavigate = (direction: number) => !transitioning.value && !editing.value && !openingEditor.value && (direction < 0 ? props.previous : props.next);
function mediaFailed(message: string) { loading.value = false; error.value = message; }
function navigate(direction: number, offset = 0) {
  if (!canNavigate(direction)) return;
  const element = frame.value;
  if (!element || matchMedia('(prefers-reduced-motion: reduce)').matches) { emit('navigate', direction); return; }
  transitioning.value = true;
  movement?.cancel();
  movement = element.animate([{ transform: `translateX(${offset}px)` }, { transform: `translateX(${-direction * element.clientWidth}px)` }],
    { duration: 170, easing: 'cubic-bezier(.2,.8,.2,1)' });
  movement.onfinish = () => {
    emit('navigate', direction);
    void nextTick(() => { transitioning.value = false; });
  };
}
function keyNavigation(event: KeyboardEvent) {
  if ((event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
      (event.target instanceof Element && event.target.closest('input,textarea,video,audio,[contenteditable]'))) return;
  const direction = event.key === 'ArrowLeft' ? -1 : 1;
  if (canNavigate(direction)) { event.preventDefault(); navigate(direction); }
}
function touchStart(event: PointerEvent) {
  if (!event.isPrimary || event.pointerType !== 'touch' || editing.value || openingEditor.value || transitioning.value ||
      (event.target instanceof Element && event.target.closest('audio,video,button,a'))) return;
  touch = { id: event.pointerId, x: event.clientX, y: event.clientY, offset: 0, tracking: false };
}
function touchMove(event: PointerEvent) {
  if (!touch || event.pointerId !== touch.id || !frame.value) return;
  const offset = event.clientX - touch.x, vertical = event.clientY - touch.y;
  if (!touch.tracking) {
    if (Math.abs(vertical) > 9 && Math.abs(vertical) > Math.abs(offset)) { touch = undefined; return; }
    if (Math.abs(offset) <= 9) return;
    touch.tracking = true; frame.value.setPointerCapture(event.pointerId); movement?.cancel();
  }
  touch.offset = canNavigate(offset > 0 ? -1 : 1) ? offset : offset * .28;
  frame.value.style.transform = `translateX(${touch.offset}px)`;
}
function touchEnd(event: PointerEvent) {
  const element = frame.value;
  if (!touch || touch.id !== event.pointerId || !element) return;
  const offset = touch.offset, direction = offset > 0 ? -1 : 1;
  const commit = event.type === 'pointerup' && Math.abs(offset) >= Math.min(110, element.clientWidth * .22) && canNavigate(direction);
  touch = undefined; element.style.transform = '';
  if (!offset) return;
  if (commit) { navigate(direction, offset); return; }
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  movement = element.animate([{ transform: `translateX(${offset}px)` }, { transform: 'translateX(0)' }],
    { duration: 170, easing: 'cubic-bezier(.2,.8,.2,1)' });
}
onMounted(() => window.addEventListener('keydown', keyNavigation));
onBeforeUnmount(() => { alive = false; editor?.destroy(); movement?.cancel(); window.removeEventListener('keydown', keyNavigation); });
async function beginEdit() {
  if (openingEditor.value) return;
  openingEditor.value = true; pending.value = true; error.value = '';
  try {
    const [{ basicSetup, EditorView }, { Compartment, EditorState }, { languages }, { oneDark }] = await Promise.all([
      import('codemirror'), import('@codemirror/state'), import('@codemirror/language-data'), import('@codemirror/theme-one-dark'),
    ]);
    const suffix = props.file.name.split('.').at(-1)?.toLowerCase() ?? '';
    const language = await languages.find(item => item.extensions.includes(suffix) || item.filename?.test(props.file.name))?.load().catch(() => undefined);
    if (!alive) return;
    const theme = new Compartment();
    editing.value = true;
    await nextTick();
    if (!alive || !mount.value) return;
    const settings = [basicSetup, EditorState.lineSeparator.of(original.value.includes('\r\n') ? '\r\n' : '\n'),
      theme.of(dark.value ? oneDark : []), EditorView.updateListener.of(update => {
        if (update.docChanged) dirty.value = update.state.sliceDoc() !== original.value;
      })];
    if (language) settings.push(language);
    editor = new EditorView({ parent: mount.value, doc: original.value, extensions: settings });
    changeTheme = () => { dark.value = !dark.value; editor?.dispatch({ effects: theme.reconfigure(dark.value ? oneDark : []) }); };
    editor.focus();
  } catch (reason: any) { error.value = reason.message || '编辑器未能打开'; }
  finally { pending.value = false; openingEditor.value = false; }
}
async function save() {
  if (!editor || pending.value || !dirty.value) return;
  pending.value = true; error.value = '';
  const text = editor.state.sliceDoc();
  try {
    const result = await props.request('/files/text' + query.value, 'PUT', { text, version: version.value });
    version.value = result.version; original.value = text; dirty.value = editor.state.sliceDoc() !== text;
    emit('saved');
  } catch (reason: any) { error.value = reason.message || '保存未完成'; }
  finally { pending.value = false; }
}
async function close() {
  if (pending.value && editing.value) return;
  if (dirty.value) {
    try { await ElMessageBox.confirm('有尚未保存的文件修改。', '关闭编辑器', { confirmButtonText: '放弃编辑', cancelButtonText: '继续编辑' }); }
    catch { return; }
  }
  emit('close');
}
</script>

<template>
  <el-dialog :model-value="true" :title="file.name" append-to-body align-center class="upload-file-preview" :class="{ 'file-editing': editing }" :before-close="close">
    <div class="preview-tools">
      <el-button v-if="!editing" :disabled="!canNavigate(-1)" aria-label="上一个文件" @click="navigate(-1)">←</el-button>
      <el-button v-if="!editing" :disabled="!canNavigate(1)" aria-label="下一个文件" @click="navigate(1)">→</el-button>
      <el-button v-if="allowed && !editing" :disabled="transitioning || loading" :loading="pending" @click="beginEdit">编辑</el-button>
      <template v-if="editing">
        <el-button @click="changeTheme?.()">{{ dark ? '浅色主题' : '深色主题' }}</el-button>
        <el-button type="primary" :disabled="!dirty" :loading="pending" @click="save">保存</el-button>
      </template>
    </div>
    <el-alert v-if="error" :title="error" type="error" show-icon />
    <div class="preview-stage" :aria-busy="loading">
    <div ref="frame" class="preview-swipe-frame" @pointerdown="touchStart" @pointermove="touchMove" @pointerup="touchEnd" @pointercancel="touchEnd">
    <img v-if="photo && mediaUrl" :key="mediaUrl" class="file-preview-media" :src="mediaUrl" :alt="file.name" @load="loading = false" @error="mediaFailed('图片无法预览')">
    <audio v-else-if="audio && mediaUrl" :key="mediaUrl" :src="mediaUrl" controls preload="metadata" @loadedmetadata="loading = false" @error="mediaFailed('浏览器无法播放该音频格式')"></audio>
    <video v-else-if="video && mediaUrl" :key="mediaUrl" class="file-preview-media" :src="mediaUrl" controls preload="metadata" @loadedmetadata="loading = false" @error="mediaFailed('浏览器无法播放该视频格式')"></video>
    <div v-else-if="editing" ref="mount" class="file-code-editor"></div>
    <div v-else-if="diagram" class="file-diagram" v-html="diagram"></div>
    <div v-else-if="rendered" class="preview-text" v-html="rendered"></div>
    <pre v-else-if="version" class="preview-text">{{ original }}</pre>
    </div>
    <div v-if="loading" class="preview-loading" role="status" aria-label="正在加载预览"><span></span></div>
    </div>
  </el-dialog>
</template>

<style>
.upload-file-preview { width: min(960px, 94vw); }
.upload-file-preview.file-editing { width: min(90dvh, 94vw); height: 90dvh; display: flex; flex-direction: column; }
.upload-file-preview .el-dialog__header { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 0; }
.upload-file-preview .el-dialog__body { min-height: 0; display: flex; flex-direction: column; gap: 10px; }
.upload-file-preview.file-editing .el-dialog__body { flex: 1; }
.preview-tools { display: flex; justify-content: flex-end; flex-shrink: 0; }
.upload-file-preview .el-dialog__body { overflow: hidden; }
.preview-swipe-frame { touch-action: pan-y; min-height: 0; }
.preview-stage { position: relative; min-height: 140px; }
.file-editing .preview-stage, .file-editing .preview-swipe-frame { flex: 1; display: flex; min-height: 0; touch-action: auto; }
.preview-loading { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: none; }
.preview-loading span { width: 28px; height: 28px; border: 3px solid var(--app-line); border-top-color: var(--el-color-primary); border-radius: 50%; animation: preview-spin .7s linear infinite; }
@keyframes preview-spin { to { transform: rotate(360deg); } }
.file-preview-media { display: block; max-width: 100%; max-height: 70dvh; margin: auto; }
.preview-text, .file-diagram { max-height: 72dvh; overflow: auto; }
.file-code-editor { flex: 1; min-height: 0; overflow: hidden; border: 1px solid var(--app-line); border-radius: 7px; }
.file-code-editor .cm-editor { height: 100%; }
@media(max-width: 900px) {
  .upload-file-preview.file-editing { width: 100%; height: 100dvh; margin: 0; border-radius: 0; }
}
</style>
