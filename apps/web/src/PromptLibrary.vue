<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { ElMessageBox } from 'element-plus';
import uploadDirectoryPrompt from '../../../doc/usage/web-codex-prompt/path-base-on-CODEX_UPLOAD/path-base-on-CODEX_UPLOAD.install?raw';

const props = defineProps<{ request: (url: string, method?: string, body?: any) => Promise<any>; active: boolean; fullscreen?: boolean }>();
const builtIn = [
  uploadDirectoryPrompt,
  '请在 `~/mydir/codex/upload/` 下新建目录 `aaa`。',
  '请在 `~/mydir/tmp/` 下新建多层目录 `aaa/bbb`。',
  '请总结上面的讨论，列出已经确定的事项和待确认的问题。',
  '请先说明你打算怎么做，等我确认后再执行。',
  '请检查本次改动，列出已经验证和仍待验证的内容。',
];
type Snippet = { id: string; text: string };
const prompts = ref<Snippet[]>([]), open = ref(false), pending = ref(false), message = ref(''), error = ref('');
const editor = ref<HTMLTextAreaElement>(), value = ref(''), editing = ref<string>();
let confirmingDelete = false;

async function refresh() { prompts.value = (await props.request('/prompts')).prompts; }
async function show() {
  open.value = true; error.value = ''; message.value = '';
  try { await refresh(); } catch (e: any) { error.value = e.message; }
}
defineExpose({ show });
async function edit(item?: Snippet) {
  editing.value = item?.id ?? ''; value.value = item?.text ?? ''; error.value = '';
  await nextTick(); editor.value?.focus();
}
function cancel() { editing.value = undefined; value.value = ''; }
async function save() {
  if (pending.value || !value.value.trim()) return;
  const id = editing.value;
  pending.value = true; error.value = '';
  try {
    await props.request(id ? '/prompts/' + id : '/prompts', id ? 'PUT' : 'POST', { text: value.value });
    cancel(); await refresh(); message.value = '提示词已保存';
  } catch (e: any) { error.value = e.message; } finally { pending.value = false; }
}
async function remove(id: string) {
  if (pending.value) return;
  pending.value = true;
  try {
    try {
      confirmingDelete = true;
      await ElMessageBox.confirm('确定删除这条常用提示词吗？', '删除提示词', {
        type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消',
      });
    } catch { return; }
    finally { confirmingDelete = false; }
    if (!open.value || !props.active) return;
    error.value = '';
    await props.request('/prompts/' + id, 'DELETE');
    if (editing.value === id) cancel();
    await refresh();
    message.value = '提示词已删除';
  } catch (e: any) { error.value = e.message; }
  finally { pending.value = false; }
}
async function copy(text: string) {
  message.value = ''; error.value = '';
  try { await navigator.clipboard.writeText(text); message.value = '已复制'; }
  catch { error.value = '复制失败，请选中文本手动复制。'; }
}
function closeConfirmation() { if (confirmingDelete) ElMessageBox.close(); }
watch(() => props.active, active => { if (!active) { closeConfirmation(); open.value = false; cancel(); } });
onBeforeUnmount(closeConfirmation);
</script>

<template>
  <el-button class="composer-prompts" @click="show">提示词</el-button>
  <el-dialog v-model="open" title="常用提示词" width="min(620px, 94vw)" :fullscreen="fullscreen" append-to-body @closed="cancel">
    <div class="snippet-list">
      <div v-for="text in builtIn" :key="text" class="snippet-row">
        <button type="button" class="snippet-icon" title="点击复制提示词" aria-label="复制提示词" @click="copy(text)">⧉</button>
        <el-tooltip :content="text" placement="top" popper-class="prompt-hover" :show-after="120"><span class="snippet-preview">{{ text }}</span></el-tooltip>
      </div>
      <div v-for="item in prompts" :key="item.id" class="snippet-row">
        <button type="button" class="snippet-icon" title="点击复制提示词" aria-label="复制提示词" @click="copy(item.text)">⧉</button>
        <el-tooltip :content="item.text" placement="top" popper-class="prompt-hover" :show-after="120"><span class="snippet-preview">{{ item.text }}</span></el-tooltip>
        <button type="button" class="snippet-icon" title="编辑提示词" aria-label="编辑提示词" :disabled="pending" @click="edit(item)">✎</button>
        <button type="button" class="snippet-icon snippet-delete" title="删除提示词" aria-label="删除提示词" :disabled="pending" @click="remove(item.id)">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4 6h16M9 6V3h6v3m3 0-1 14H7L6 6m4 4v6m4-6v6" /></svg>
        </button>
      </div>
    </div>
    <form v-if="editing !== undefined" class="snippet-editor" @submit.prevent="save">
      <textarea ref="editor" v-model="value" rows="4" maxlength="8000" aria-label="常用提示词内容" :disabled="pending" />
      <div><el-button :disabled="pending" @click="cancel">取消</el-button><el-button type="primary" native-type="submit" :loading="pending" :disabled="!value.trim()">保存</el-button></div>
    </form>
    <el-button v-else text aria-label="新增提示词" :disabled="pending" @click="edit()">＋ 新增提示词</el-button>
    <p v-if="error || message" :role="error ? 'alert' : 'status'" class="row-result" :class="error ? 'error' : 'success'">{{ error || message }}</p>
  </el-dialog>
</template>

<style scoped>
.snippet-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; max-height: min(58vh, 500px); overflow-y: auto; overflow-x: hidden; }
.snippet-row { display: flex; align-items: center; min-width: 0; gap: 5px; padding: 6px 3px; border-bottom: 1px solid var(--app-line); }
.snippet-preview { flex: 1 1 0; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.snippet-icon { display: inline-grid; place-items: center; width: 26px; height: 26px; flex: none; background: transparent; border: 0; color: var(--app-accent); border-radius: 4px; cursor: pointer; }
.snippet-icon:hover { background: var(--app-subtle); }
.snippet-delete { color: var(--el-color-danger); }
.snippet-editor { display: grid; gap: 8px; margin-top: 10px; }
.snippet-editor div { display: flex; justify-content: flex-end; }
.snippet-editor textarea { box-sizing: border-box; width: 100%; resize: vertical; font: inherit; color: var(--app-ink); background: var(--app-surface); border: 1px solid var(--app-line); border-radius: 5px; padding: 6px 8px; }
:global(.prompt-hover) { max-width: min(560px, calc(100vw - 30px)); max-height: 50vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
