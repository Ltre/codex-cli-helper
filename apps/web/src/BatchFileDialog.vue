<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref } from 'vue';
import { ElMessageBox } from 'element-plus';
import type { LoadFunction } from 'element-plus';
type FileEntry = { path: string; name: string; directory: boolean; unsupported?: boolean; version: string };
const props = defineProps<{ items: FileEntry[]; operation: 'copy' | 'move' | 'trash' | 'select' | 'workspace'; initialFolder?: string;
  request: (url: string, method?: string, body?: any) => Promise<any>; selectWorkspace?: (path: string) => Promise<void> }>();
const emit = defineEmits<{ close: []; done: [paths: string[]]; select: [path: string] }>();
const folder = ref(props.initialFolder ?? ''), treeVersion = ref(0), pending = ref(false), issues = ref<string[]>([]);
const operation = ref(props.operation);
const workspace = props.operation === 'workspace';
const selecting = props.operation === 'select' || workspace;
const inline = ref<{ parent: string; name: string }>();
const inlineInput = ref<HTMLInputElement>();
const segments = folder.value ? folder.value.split('/') : [];
const expanded = ref(['', ...segments.map((_, index) => segments.slice(0, index + 1).join('/'))]);
const menu = ref<{ path: string; x: number; y: number }>();
const remaining = ref(props.items.slice());
const load: LoadFunction = async (node, resolve, reject) => {
  if (node.level === 0) {
    resolve([{ name: workspace ? '工作区根部' : '根目录', path: '', directory: true }]);
    return;
  }
  try {
    const data = await props.request('/files?' + new URLSearchParams({ path: node.data.path ?? '' }));
    resolve(data.files.filter((item: FileEntry) => !item.unsupported && item.directory));
  } catch (error: any) { issues.value = [error.message]; reject(); }
};
function showMenu(event: MouseEvent | PointerEvent, node: FileEntry) {
  if (!node.directory || pending.value) return;
  event.preventDefault();
  folder.value = node.path;
  menu.value = { path: node.path, x: Math.min(event.clientX, innerWidth - 160), y: Math.min(event.clientY, innerHeight - 48) };
}
let hold: ReturnType<typeof setTimeout> | undefined, heldPoint: { x: number; y: number } | undefined;
function clearHold() { clearTimeout(hold); heldPoint = undefined; }
function startHold(event: PointerEvent, entry: FileEntry) {
  if (event.pointerType !== 'touch') return;
  heldPoint = { x: event.clientX, y: event.clientY };
  hold = setTimeout(() => showMenu(event, entry), 520);
}
function moveHold(event: PointerEvent) { if (heldPoint && Math.hypot(event.clientX - heldPoint.x, event.clientY - heldPoint.y) > 8) clearHold(); }
function newFolder() {
  const parent = menu.value?.path ?? folder.value;
  menu.value = undefined;
  inline.value = { parent, name: '新建文件夹' };
  const node = tree.value?.getNode(parent);
  if (node && !node.expanded) node.expand();
  void nextTick(() => { inlineInput.value?.focus(); inlineInput.value?.select(); });
}
function updateTree(path: string) {
  folder.value = path;
  const parts = path.split('/');
  expanded.value = ['', ...parts.map((_, i) => parts.slice(0, i + 1).join('/'))];
  treeVersion.value++;
}
const validName = (value: string) => value.length > 0 && value.length <= 160 && !/[\\/\x00-\x1f\x7f]/.test(value) && value !== '.' && value !== '..';
const tree = ref<any>();
async function saveInline() {
  if (!inline.value || pending.value) return;
  const name = inline.value.name.trim(), parent = inline.value.parent;
  if (!validName(name)) { issues.value = ['请输入有效的目录名称。']; return; }
  pending.value = true;
  try {
    const path = [parent, name].filter(Boolean).join('/');
    await props.request('/files/folder', 'POST', { path });
    inline.value = undefined; updateTree(path); issues.value = [];
  } catch (error: any) { issues.value = [error.message]; }
  finally { pending.value = false; }
}
async function multiLevel() {
  if (pending.value) return;
  let segments: string[];
  try {
    const result = await ElMessageBox.prompt('在所选目录内输入多级路径，如 项目/素材。', '创建多级目录并选中', {
      inputValidator: value => value.split('/').length <= 12 && value.split('/').every(part => validName(part.trim())) || '请输入由斜杠分隔的有效目录名',
    });
    segments = result.value.split('/').map(part => part.trim());
  } catch { return; }
  pending.value = true;
  try {
    let path = folder.value;
    for (const segment of segments) {
      const result = await props.request('/files?' + new URLSearchParams({ path }));
      const existing = result.files.find((item: FileEntry) => item.name === segment);
      path = [path, segment].filter(Boolean).join('/');
      if (existing && (!existing.directory || existing.unsupported)) throw new Error('同名路径不是可用目录。');
      if (!existing) await props.request('/files/folder', 'POST', { path });
    }
    updateTree(path); issues.value = [];
  } catch (error: any) { issues.value = [error.message]; }
  finally { pending.value = false; }
}
async function apply() {
  if (pending.value) return;
  if (props.operation === 'select') { emit('select', folder.value); return; }
  if (workspace ? !folder.value : !remaining.value.length) return;
  pending.value = true; issues.value = [];
  try {
    if (workspace) { await props.selectWorkspace?.(folder.value); return; }
    const response = await props.request('/files/batch', 'POST', { operation: operation.value, target: folder.value,
      items: remaining.value.map(({ path, version }) => ({ path, version })) });
    const success = new Set<string>(response.results.filter((item: any) => item.ok).map((item: any) => item.path));
    const names = new Map(remaining.value.map(item => [item.path, item.name]));
    issues.value = response.results.filter((item: any) => !item.ok).map((item: any) => (names.get(item.path) ?? item.path) + '：' + item.error);
    remaining.value = remaining.value.filter(item => !success.has(item.path));
    emit('done', [...success]);
    if (!remaining.value.length) emit('close');
  } catch (error: any) { issues.value = [error.message]; }
  finally { pending.value = false; }
}
function close() { if (!pending.value) emit('close'); }
onBeforeUnmount(clearHold);
</script>

<template>
  <el-dialog :model-value="true" append-to-body align-center :title="workspace ? '指定工作区目录' : operation === 'select' ? '指定产物保存基准目录' : operation === 'trash' ? '批量移入回收站' : `复制/移动 ${items.length} 项`" width="min(610px, 94vw)" class="batch-dialog" :before-close="close">
    <div @click="menu = undefined">
      <template v-if="operation === 'trash'">
        <p>确定将以下项目移入回收站吗？</p>
        <ul class="batch-items"><li v-for="item in remaining" :key="item.path">{{ item.name }}</li></ul>
      </template>
      <template v-else>
        <div v-if="!selecting" class="batch-methods"><button type="button" :aria-pressed="operation === 'copy'" @click="operation = 'copy'">复制到</button><button type="button" :aria-pressed="operation === 'move'" @click="operation = 'move'">移动到</button></div>
        <p v-if="workspace">请选择工作区根部下的目录。右键或长按任意目录可新建子目录。</p>
        <p v-else>{{ operation === 'select' ? '选择网盘根目录或其子目录。' : '点击选择目标。' }}右键或长按目录可新建子目录。</p>
        <el-tree ref="tree" :key="treeVersion" class="batch-tree" lazy :load="load" node-key="path" :props="{ label: 'name' }"
          :expand-on-click-node="true" :default-expanded-keys="expanded" :current-node-key="folder" @node-click="(node: FileEntry) => { folder = node.path; }" @node-contextmenu="showMenu">
          <template #default="{ data }"><span class="batch-node" :class="{ 'node-selected': folder === data.path }" @pointerdown="startHold($event, data)" @pointermove="moveHold" @pointerup="clearHold" @pointercancel="clearHold"><span aria-hidden="true">📁</span>{{ data.name }}</span></template>
        </el-tree>
        <form v-if="inline" class="batch-inline" @submit.prevent="saveInline"><span aria-hidden="true">📁</span><input ref="inlineInput" v-model="inline.name" aria-label="新建目录名称" @keydown.esc.stop="inline = undefined"><el-button size="small" native-type="submit" :loading="pending">创建</el-button><el-button size="small" @click="inline = undefined">取消</el-button></form>
        <output class="batch-path" aria-label="已选目标目录">{{ workspace && !folder ? '请选择一个工作区目录' : (workspace ? '~/mydir/codex/workspace-list' : '') + '/' + folder }}</output>
        <button v-if="!selecting" class="batch-action" type="button" :disabled="pending" @click="multiLevel">创建多级目录并选中</button>
        <button class="batch-action" type="button" :disabled="pending" @click.stop="newFolder">{{ workspace && !folder ? '新建工作区目录' : '在所选目录新建子目录' }}</button>
      </template>
      <ul v-if="issues.length" class="batch-items batch-errors"><li v-for="issue in issues" :key="issue">{{ issue }}</li></ul>
      <button v-if="menu" type="button" class="tree-context" :style="{ left: menu.x + 'px', top: menu.y + 'px' }" @click.stop="newFolder">新建子目录</button>
    </div>
    <template #footer>
      <div v-if="operation === 'select'" class="base-directory-notice">
        <el-popover trigger="click" placement="top-start" width="min(360px, calc(100vw - 38px))">
          <template #reference>
            <el-button circle class="base-directory-info" aria-label="指定基准目录使用说明">i</el-button>
          </template>
          <section class="base-directory-guide" aria-label="指定基准目录使用说明">
            <h3>指定基准目录</h3>
            <p>为当前运行环境的产物指定网盘保存起点。选中「项目输出」后，要求保存到 <code>reports/summary.txt</code>，目标应为 <code>项目输出/reports/summary.txt</code>。</p>
            <dl>
              <dt>什么时候生效</dt>
              <dd>系统在每条消息发送时校验所选目录，并把它作为补充规则附到该条消息。选择会保留到你重新指定或清除。已发出的任务沿用发送时的设置。</dd>
              <dt>影响哪些路径</dt>
              <dd>影响新产物的相对保存路径和未指定保存位置的产物。读取来源、已有文件的原位编辑、以 <code>/</code> 或 <code>~</code> 开头的路径仍按原有规则解析。</dd>
              <dt>结果为什么会不同</dt>
              <dd>这是给模型的路径指示。旧消息和上下文摘要、已经开始的操作、含糊或互相冲突的路径要求，都可能影响模型理解。请写清要保存的相对路径和文件名，完成后在网盘核对实际位置。</dd>
            </dl>
          </section>
        </el-popover>
        <p class="base-directory-note">
          本次设定，可能无法对之前已经下达的需求生效。<br>
          这是不可抗力，此后需求能否被遵循，取决于LLM的智力。
        </p>
      </div>
      <el-button :disabled="pending" @click="close">取消</el-button>
      <el-button :type="operation === 'trash' ? 'danger' : 'primary'" :loading="pending" :disabled="workspace && !folder" @click="apply">{{ selecting || operation === 'trash' ? '确认' : operation === 'copy' ? '复制' : '移动' }}</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.base-directory-notice { display: flex; align-items: flex-start; gap: 9px; margin: 0 0 14px; text-align: start; }
.base-directory-note { color: var(--el-color-danger); line-height: 1.6; margin: 0; }
.base-directory-info { flex: none; width: 28px; height: 28px; border-color: var(--el-color-primary-light-5); color: var(--el-color-primary); font: italic 700 16px Georgia, serif; }
.base-directory-info:hover, .base-directory-info:focus-visible { border-color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
.base-directory-guide { max-height: min(55dvh, 340px); overflow: auto; padding: 3px; line-height: 1.6; overflow-wrap: anywhere; }
.base-directory-guide h3 { margin: 0 0 6px; font-size: 15px; color: var(--el-text-color-primary); }
.base-directory-guide p, .base-directory-guide dl { margin: 0; }
.base-directory-guide dt { margin-top: 8px; font-weight: 650; color: var(--el-text-color-primary); }
.base-directory-guide dd { margin: 2px 0 0; }
.batch-items, .batch-tree { max-height: 48dvh; overflow: auto; overflow-wrap: anywhere; }
.batch-tree { min-height: min(24dvh, 210px); border: 1px solid #cdd7e3; border-radius: 9px; padding: 9px; }
.batch-node { display: inline-flex; align-items: center; gap: 7px; max-width: 100%; border-radius: 5px; padding-inline: 7px; line-height: 26px; }
.node-selected { color: white; background: linear-gradient(110deg, #2465c8, #174c94); }
.batch-methods { display: flex; gap: 8px; }
.batch-methods button, .batch-action, .batch-path { padding: 9px 12px; border: 1px solid #d4dce7; border-radius: 8px; font: inherit; color: inherit; background: #f4f6fb; }
.batch-methods button { flex: 1; cursor: pointer; }
.batch-methods button[aria-pressed=true] { background: #e0e6fc; border-color: #5c6eb9; color: #4054a9; font-weight: 600; }
.batch-action, .batch-path { width: 100%; display: block; margin-top: 9px; text-align: start; overflow-wrap: anywhere; }
.batch-path { background: white; }
.batch-action { cursor: pointer; }
.batch-inline { display: flex; gap: 5px; align-items: center; margin-top: 8px; }
.batch-inline input { flex: 1; min-width: 0; font: inherit; padding: 4px 6px; }
.batch-errors { color: #ae2929; }
.tree-context { position: fixed; border: 1px solid var(--app-line); background: var(--app-surface); color: var(--app-ink); padding: 9px 13px; border-radius: 8px; z-index: 10; box-shadow: 0 8px 22px #182c4329; }
</style>
