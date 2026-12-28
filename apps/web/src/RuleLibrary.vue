<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { ElMessageBox } from 'element-plus';
import { cancelled } from './browser-state';

type Scope = 'user' | 'session';
type Selection = { file: string; enabled: boolean; injectContent: boolean };
type Saved = { version: string; value: { schemaVersion: 1; scope: Scope; sessionId?: string; enabled: boolean; rules: Selection[] } };
type Effective = { filename: string; scope: Scope | 'both'; injectContent: boolean };
const props = defineProps<{
  request: (url: string, method?: string, body?: any) => Promise<any>;
  environment: string;
  sessions: { id: string; title: string }[];
  session: string;
  label?: string;
}>();
const emit = defineEmits<{ 'new-session': []; opened: [] }>();
function reportEditing() { window.dispatchEvent(new Event('codex-workspace-active')); }
const open = ref(false), selected = ref(''), search = ref(''), pending = ref(false), error = ref('');
const listing = ref<{ files: string[]; user: Saved; session?: Saved; effective: Effective[] | { error: string }; changedRules?: string[] }>();
const editor = ref<{ file: string; text: string; previous?: string; viewing?: boolean }>();
const dismissedChanges = ref('');
let epoch = 0;
const historyKey = crypto.randomUUID();
let confirming = false;
const dirty = computed(() => !!editor.value && !editor.value.viewing && editor.value.text !== editor.value.previous);
const scopes: Scope[] = ['user', 'session'];
const files = computed(() => (listing.value?.files || []).filter(file => file.toLocaleLowerCase().includes(search.value.trim().toLocaleLowerCase())));
const labels = { user: '用户级', session: '本会话', both: '用户级和本会话' };
const contextNotice = computed(() => listing.value?.changedRules?.length
  ? JSON.stringify([selected.value, listing.value.changedRules, listing.value.user.version, listing.value.session?.version]) : '');

function route(session: string, file?: string) {
  return '/rules?' + new URLSearchParams({ ...(session && { session }), ...(file && { file }) });
}
function openLibrary() {
  if (open.value) return;
  selected.value = props.session;
  search.value = '';
  editor.value = undefined;
  open.value = true;
  history.pushState({ ...history.state, codexRules: historyKey }, '');
  window.addEventListener('popstate', onBack);
  emit('opened');
}
async function closeLibrary(fromBack = false) {
  if (!open.value || confirming) return;
  if (fromBack && history.state?.codexRules !== historyKey) history.pushState({ ...history.state, codexRules: historyKey }, '');
  if (pending.value) return;
  if (dirty.value) {
    confirming = true;
    try {
      await ElMessageBox.confirm('规则有尚未保存的修改。', '退出规则管理', {
        confirmButtonText: '放弃编辑', cancelButtonText: '继续编辑', type: 'warning',
      });
    } catch { return; }
    finally { confirming = false; }
  }
  editor.value = undefined;
  open.value = false;
  cleanHistory();
}
function onBack() { void closeLibrary(true); }
function cleanHistory() {
  window.removeEventListener('popstate', onBack);
  if (history.state?.codexRules === historyKey) history.back();
}
onBeforeUnmount(cleanHistory);
defineExpose({ show: openLibrary });
async function load() {
  const version = ++epoch;
  error.value = '';
  listing.value = undefined;
  try {
    const result = await props.request(route(selected.value));
    if (version === epoch) listing.value = result;
  } catch (reason: any) { if (version === epoch && !cancelled(reason)) error.value = reason.message; }
}
watch([open, selected], ([visible]) => { if (visible) void load(); else ++epoch; });
async function change(body: any) {
  if (pending.value) return false;
  pending.value = true;
  const version = epoch;
  try {
    await props.request(route(selected.value), 'POST', body);
    if (epoch !== version) return false;
    await load();
    return true;
  } catch (reason: any) {
    if (epoch === version && !cancelled(reason)) {
      await load();
      error.value = reason.message;
    }
    return false;
  } finally { pending.value = false; }
}
const row = (scope: Scope, file: string) => listing.value?.[scope]?.value.rules.find(item => item.file === file);
async function configure(scope: Scope, file?: string, property: 'enabled' | 'injectContent' = 'enabled', direction?: number) {
  const current = listing.value?.[scope];
  if (!current) return;
  const config = { ...current.value, rules: current.value.rules.map(item => ({ ...item })) };
  if (!file) config.enabled = !config.enabled;
  else {
    const index = config.rules.findIndex(item => item.file === file);
    if (direction !== undefined) {
      const next = index + direction;
      if (index < 0 || next < 0 || next >= config.rules.length) return;
      const [value] = config.rules.splice(index, 1);
      config.rules.splice(next, 0, value);
    } else if (index >= 0) config.rules[index][property] = !config.rules[index][property];
    else config.rules.push({ file, enabled: property === 'enabled', injectContent: property === 'injectContent' });
  }
  await change({ action: 'configure', scope, config, version: current.version });
}
async function upload(event: Event) {
  const input = event.target as HTMLInputElement, file = input.files?.[0];
  input.value = '';
  if (!file) return;
  try {
    if (file.size > 64 * 1024) throw Error('Markdown 规则不能超过 64 KiB');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    editor.value = { file: file.name.normalize('NFC'), text };
  } catch (reason: any) { error.value = reason.message; }
}
async function read(file: string, action: 'view' | 'edit' | 'download') {
  const version = epoch;
  try {
    const result = await props.request(route(selected.value, file));
    if (version !== epoch) return;
    if (action !== 'download') editor.value = { file, text: result.text, previous: result.text, viewing: action === 'view' };
    else {
      const url = URL.createObjectURL(new Blob([result.text], { type: 'text/plain;charset=utf-8' }));
      const download = document.createElement('a');
      download.href = url; download.download = file; download.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  } catch (reason: any) { if (version === epoch && !cancelled(reason)) error.value = reason.message; }
}
async function submitEditor() {
  const value = editor.value;
  if (value && await change({ ...value, action: value.previous === undefined ? 'install' : 'edit' })) editor.value = undefined;
}
async function rename(file: string) {
  let target: string;
  try { target = (await ElMessageBox.prompt('修改 Markdown 文件名', '重命名规则', { inputValue: file, confirmButtonText: '保存', cancelButtonText: '取消' })).value; }
  catch { return; }
  if (target !== file) await change({ action: 'rename', file, target: target.normalize('NFC') });
}
async function remove(file: string) {
  try { await ElMessageBox.confirm('删除「' + file + '」及所有作用域中的引用？', '删除规则', { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }); }
  catch { return; }
  await change({ action: 'delete', file });
}
</script>

<template>
  <el-button class="composer-prompts" @click="openLibrary">{{ label || '规则' }}</el-button>
  <el-dialog :model-value="open" title="规则管理" width="80vw" class="rule-library-dialog" align-center append-to-body destroy-on-close :before-close="() => closeLibrary()">
    <div class="rules-page">
      <div class="rules-tools">
        <span>当前运行环境 · {{ environment || '已选环境' }}</span>
        <el-select v-model="selected" aria-label="当前会话" :disabled="pending">
          <el-option label="未指定会话" value="" />
          <el-option v-for="item in sessions" :key="item.id" :label="item.title" :value="item.id" />
        </el-select>
        <el-input v-model="search" placeholder="搜索规则文件" aria-label="搜索规则文件" />
        <el-button :disabled="pending" @click="editor = { file: '', text: '' }">＋ 安装规则</el-button>
        <label>上传 Markdown <input type="file" accept=".md,text/markdown" :disabled="pending" @change="upload"></label>
      </div>
      <el-alert v-if="error" :title="error" type="error" :closable="false" />
      <el-form v-if="editor" label-position="top" @submit.prevent="submitEditor">
        <el-form-item label="规则文件名"><el-input v-model="editor.file" :disabled="editor.previous !== undefined" placeholder="工作规则.md" /></el-form-item>
        <el-form-item label="Markdown 正文"><el-input v-model="editor.text" type="textarea" :rows="9" :readonly="editor.viewing" @input="reportEditing" /></el-form-item>
        <el-button @click="editor = undefined">{{ editor.viewing ? '关闭' : '取消' }}</el-button>
        <el-button v-if="!editor.viewing" native-type="submit" type="primary" :disabled="pending" :loading="pending">保存</el-button>
      </el-form>
      <template v-if="listing">
        <div v-if="contextNotice && dismissedChanges !== contextNotice" class="rules-context" role="status">
          <strong>规则配置已变更</strong>
          <span>{{ listing.changedRules?.join('、') }} 的旧版本可能仍留在会话上下文中。</span>
          <el-button text @click="dismissedChanges = contextNotice">继续当前会话</el-button>
          <el-button text type="primary" @click="async () => { await closeLibrary(); if (!open) emit('new-session'); }">新建会话</el-button>
        </div>
        <div class="rules-tools">
          <label v-for="scope in scopes" :key="scope"><input type="checkbox" :checked="listing[scope]?.value.enabled"
            :disabled="pending || !listing[scope]" @change="configure(scope)"> {{ labels[scope] }}规则总开关</label>
        </div>
        <div class="rules-table">
          <table>
            <thead><tr><th rowspan="2">规则文件</th><th colspan="2">用户级</th><th colspan="2">本会话</th><th rowspan="2">管理</th></tr>
              <tr><th>启用</th><th>全文注入</th><th>启用</th><th>全文注入</th></tr></thead>
            <tbody>
              <tr v-for="file in files" :key="file">
                <th scope="row">{{ file }}</th>
                <template v-for="scope in scopes" :key="scope">
                  <td><input type="checkbox" :aria-label="file + ' ' + labels[scope] + '启用'" :checked="row(scope, file)?.enabled"
                    :disabled="pending || !listing[scope]" @change="configure(scope, file)"></td>
                  <td><input type="checkbox" :aria-label="file + ' ' + labels[scope] + '全文注入'" :checked="row(scope, file)?.injectContent"
                    :disabled="pending || !listing[scope]" @change="configure(scope, file, 'injectContent')"></td>
                </template>
                <td>
                  <el-button text @click="read(file, 'view')">查看</el-button><el-button text @click="read(file, 'edit')">编辑</el-button>
                  <el-button text @click="read(file, 'download')">下载</el-button><el-button text :disabled="pending" @click="rename(file)">重命名</el-button>
                  <el-button text type="danger" :disabled="pending" @click="remove(file)">删除</el-button>
                </td>
              </tr>
              <tr v-if="!files.length"><td colspan="6">没有符合条件的规则</td></tr>
            </tbody>
          </table>
        </div>
        <h3>当前会话有效规则<span v-if="Array.isArray(listing.effective)">（{{ listing.effective.length }}）</span></h3>
        <p v-if="!Array.isArray(listing.effective)" role="alert">{{ listing.effective.error }}</p>
        <template v-else>
          <p v-if="!listing.effective.length">没有启用的规则。</p>
          <ol><li v-for="item in listing.effective" :key="item.filename">{{ item.filename }} · {{ labels[item.scope] }} · {{ item.injectContent ? '全文注入' : '路径引用' }}</li></ol>
        </template>
        <details v-for="scope in scopes" :key="scope">
          <summary>{{ labels[scope] }}应用顺序</summary>
          <ol><li v-for="(item, index) in listing[scope]?.value.rules" :key="item.file">
            {{ item.file }}<span v-if="!item.enabled">（停用）</span>
            <el-button text :disabled="pending || index === 0" aria-label="上移" @click="configure(scope, item.file, 'enabled', -1)">↑</el-button>
            <el-button text :disabled="pending || index === (listing[scope]?.value.rules.length ?? 0) - 1" aria-label="下移" @click="configure(scope, item.file, 'enabled', 1)">↓</el-button>
          </li></ol>
        </details>
        <details>
          <summary>查看 JSON 配置</summary>
          <pre>{{ JSON.stringify({ user: listing.user.value, session: listing.session?.value }, null, 2) }}</pre>
        </details>
      </template>
      <p v-else-if="!error" role="status">正在读取规则…</p>
    </div>
  </el-dialog>
</template>

<style scoped>
:global(.rule-library-dialog) { display: flex; flex-direction: column; height: 75dvh; }
:global(.rule-library-dialog .el-dialog__body) { min-height: 0; overflow: auto; }
@media (max-width: 640px) {
  :global(.rule-library-dialog) { width: 100%; height: 100dvh; margin: 0; }
}
.rules-page { max-width: 1120px; margin: 0 auto; display: grid; gap: 16px; }
.rules-tools { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
.rules-tools .el-input, .rules-tools .el-select { width: min(220px, 100%); }
.rules-context { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 12px; background: #fff8e8; border-radius: 8px; }
.rules-page pre { overflow: auto; padding: 12px; }
.rules-table { overflow-x: auto; }
.rules-table table { width: 100%; min-width: 690px; border-collapse: collapse; }
.rules-table th, .rules-table td { border-bottom: 1px solid var(--app-line); padding: 7px 8px; text-align: center; }
.rules-table th[scope=row] { text-align: start; overflow-wrap: anywhere; }
</style>
