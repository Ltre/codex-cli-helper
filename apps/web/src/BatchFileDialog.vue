<script setup lang="ts">
import { ref } from 'vue';
import { ElMessageBox } from 'element-plus';
import type { LoadFunction } from 'element-plus';
type FileEntry = { path: string; name: string; directory: boolean; unsupported?: boolean; version: string };
const props = defineProps<{ items: FileEntry[]; operation: 'copy' | 'move' | 'trash'; request: (url: string, method?: string, body?: any) => Promise<any> }>();
const emit = defineEmits<{ close: []; done: [paths: string[]] }>();
const folder = ref(''), treeVersion = ref(0), pending = ref(false), issues = ref<string[]>([]);
const menu = ref<{ path: string; x: number; y: number }>();
const remaining = ref(props.items.slice());
const load: LoadFunction = async (node, resolve, reject) => {
  if (node.level === 0) { resolve([{ name: '根目录', path: '', directory: true }]); return; }
  try {
    const data = await props.request('/files?' + new URLSearchParams({ path: node.data.path }));
    resolve(data.files.filter((item: FileEntry) => !item.unsupported).map((item: FileEntry) => ({ ...item, leaf: !item.directory })));
  } catch (error: any) { issues.value = [error.message]; reject(); }
};
function showMenu(event: MouseEvent, node: FileEntry) {
  if (!node.directory || pending.value) return;
  event.preventDefault();
  menu.value = { path: node.path, x: Math.min(event.clientX, innerWidth - 132), y: Math.min(event.clientY, innerHeight - 44) };
}
async function newFolder() {
  const parent = menu.value?.path ?? folder.value;
  menu.value = undefined;
  let name: string;
  try {
    const result = await ElMessageBox.prompt('在「' + (parent || '根目录') + '」下创建文件夹。', '新建目录', {
      inputValidator: value => !!value.trim() && !/[\\/]/.test(value) && !['.', '..'].includes(value.trim()) || '请输入单个文件夹名称',
    });
    name = result.value.trim();
  } catch { return; }
  try {
    const path = [parent, name].filter(Boolean).join('/');
    await props.request('/files/folder', 'POST', { path });
    folder.value = path;
    treeVersion.value++;
  } catch (error: any) { issues.value = [error.message]; }
}
async function apply() {
  if (pending.value || !remaining.value.length) return;
  pending.value = true; issues.value = [];
  try {
    const response = await props.request('/files/batch', 'POST', { operation: props.operation, target: folder.value,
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
</script>

<template>
  <el-dialog :model-value="true" append-to-body align-center :title="operation === 'trash' ? '批量移入回收站' : operation === 'copy' ? '复制到' : '移动到'" width="min(610px, 94vw)" :before-close="close">
    <div @click="menu = undefined">
      <template v-if="operation === 'trash'">
        <p>确定将以下项目移入回收站吗？</p>
        <ul class="batch-items"><li v-for="item in remaining" :key="item.path">{{ item.name }}</li></ul>
      </template>
      <template v-else>
        <p>目标目录：{{ folder || '根目录' }}</p>
        <el-tree :key="treeVersion" class="batch-tree" lazy :load="load" node-key="path" :props="{ label: 'name', isLeaf: 'leaf' }"
          highlight-current :default-expanded-keys="['']" :current-node-key="folder" @node-click="(node: FileEntry) => { if (node.directory) folder = node.path; }">
          <template #default="{ data }"><span @contextmenu.stop="showMenu($event, data)">{{ data.directory ? '▸ ' : '' }}{{ data.name }}</span></template>
        </el-tree>
        <el-button text @click="newFolder">新建目录</el-button>
      </template>
      <ul v-if="issues.length" class="batch-items batch-errors"><li v-for="issue in issues" :key="issue">{{ issue }}</li></ul>
      <button v-if="menu" type="button" class="tree-context" :style="{ left: menu.x + 'px', top: menu.y + 'px' }" @click.stop="newFolder">＋ 新建目录</button>
    </div>
    <template #footer>
      <el-button :disabled="pending" @click="close">取消</el-button>
      <el-button :type="operation === 'trash' ? 'danger' : 'primary'" :loading="pending" @click="apply">确认</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.batch-items, .batch-tree { max-height: 48dvh; overflow: auto; overflow-wrap: anywhere; }
.batch-errors { color: #ae2929; }
.tree-context { position: fixed; border: 1px solid var(--app-line); background: var(--app-surface); color: var(--app-ink); padding: 7px 12px; border-radius: 6px; z-index: 10; }
</style>
