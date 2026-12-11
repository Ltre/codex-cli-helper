<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { ElMessageBox } from 'element-plus';
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';

const props = defineProps<{ file: { name: string; path: string }; environment: string; request: (url: string, method?: string, body?: any) => Promise<any> }>();
const emit = defineEmits<{ close: []; saved: [] }>();
const photo = /\.(png|jpe?g|gif|bmp|avif|webp)$/i.test(props.file.name);
const audio = /\.(mp3|m4a|aac|flac|wav|opus|ogg)$/i.test(props.file.name);
const video = /\.(mkv|webm|mp4|mov|avi|m4v|mpg|mpeg)$/i.test(props.file.name);
const markdown = /\.(md|markdown)$/i.test(props.file.name);
const mermaid = /\.(mmd|mermaid)$/i.test(props.file.name);
const query = '?' + new URLSearchParams({ path: props.file.path });
const media = '/api/files/media' + query + '&' + new URLSearchParams({ environment: props.environment });
const original = ref(''), version = ref(''), allowed = ref(false), editing = ref(false), pending = ref(false), error = ref(''), diagram = ref('');
const dirty = ref(false), dark = ref(false);
const mount = ref<HTMLElement>();
let editor: import('@codemirror/view').EditorView | undefined;
let changeTheme: (() => void) | undefined;
let alive = true;
const md = new MarkdownIt({ html: false, breaks: true });
const rendered = computed(() => markdown && original.value.length <= 512_000 ? DOMPurify.sanitize(md.render(original.value), { FORBID_TAGS: ['img'] }) : '');
onMounted(async () => {
  if (photo || video || audio) return;
  pending.value = true;
  try {
    const result = await props.request('/files/text' + query);
    original.value = result.text; allowed.value = result.editable; version.value = result.version;
    if (mermaid && original.value.length < 30_000) {
      const { default: diagrams } = await import('mermaid');
      diagrams.initialize({ startOnLoad: false, securityLevel: 'strict', maxTextSize: 30_000, flowchart: { htmlLabels: false } });
      const { svg } = await diagrams.render('preview-' + crypto.randomUUID(), original.value);
      diagram.value = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ['foreignObject', 'style', 'a'] });
    }
  } catch (reason: any) { if (alive) error.value = reason.message || '文件无法预览'; }
  finally { pending.value = false; }
});
onBeforeUnmount(() => { alive = false; editor?.destroy(); });
async function beginEdit() {
  pending.value = true; error.value = '';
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
  finally { pending.value = false; }
}
async function save() {
  if (!editor || pending.value || !dirty.value) return;
  pending.value = true; error.value = '';
  const text = editor.state.sliceDoc();
  try {
    const result = await props.request('/files/text' + query, 'PUT', { text, version: version.value });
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
      <el-button v-if="allowed && !editing" :loading="pending" @click="beginEdit">编辑</el-button>
      <template v-if="editing">
        <el-button @click="changeTheme?.()">{{ dark ? '浅色主题' : '深色主题' }}</el-button>
        <el-button type="primary" :disabled="!dirty" :loading="pending" @click="save">保存</el-button>
      </template>
    </div>
    <el-alert v-if="error" :title="error" type="error" show-icon />
    <img v-if="photo" class="file-preview-media" :src="media" :alt="file.name" @error="error = '图片无法预览'">
    <audio v-else-if="audio" :src="media" controls preload="metadata" @error="error = '浏览器无法播放该音频格式'"></audio>
    <video v-else-if="video" class="file-preview-media" :src="media" controls preload="metadata" @error="error = '浏览器无法播放该视频格式'"></video>
    <div v-else-if="editing" ref="mount" class="file-code-editor"></div>
    <div v-else-if="diagram" class="file-diagram" v-html="diagram"></div>
    <div v-else-if="rendered" class="preview-text" v-html="rendered"></div>
    <pre v-else-if="version" class="preview-text">{{ original }}</pre>
    <p v-else-if="pending" role="status">正在读取文件…</p>
  </el-dialog>
</template>

<style>
.upload-file-preview { width: min(960px, 94vw); }
.upload-file-preview.file-editing { width: min(90dvh, 94vw); height: 90dvh; display: flex; flex-direction: column; }
.upload-file-preview .el-dialog__header { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 0; }
.upload-file-preview .el-dialog__body { min-height: 0; display: flex; flex-direction: column; gap: 10px; }
.upload-file-preview.file-editing .el-dialog__body { flex: 1; }
.preview-tools { display: flex; justify-content: flex-end; flex-shrink: 0; }
.file-preview-media { display: block; max-width: 100%; max-height: 70dvh; margin: auto; }
.preview-text, .file-diagram { max-height: 72dvh; overflow: auto; }
.file-code-editor { flex: 1; min-height: 0; overflow: hidden; border: 1px solid var(--app-line); border-radius: 7px; }
.file-code-editor .cm-editor { height: 100%; }
@media(max-width: 900px) {
  .upload-file-preview.file-editing { width: 100%; height: 100dvh; margin: 0; border-radius: 0; }
}
</style>
