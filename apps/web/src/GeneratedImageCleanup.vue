<script setup lang="ts">
import { ref } from 'vue';
import { ElMessageBox } from 'element-plus';

type ImageRow = { id: string; image: string; bytes: number; origin?: string; duplicate?: string; state: string; selectable: boolean };
type Plan = { id: string; expires: number; entries: { image: string; export: string; bytes: number }[] };
const props = defineProps<{ endpoint: string; request: (url: string, method?: string, body?: unknown) => Promise<any> }>();
const emit = defineEmits<{ completed: [] }>();
const entries = ref<ImageRow[]>(), chosen = ref<ImageRow[]>([]), busy = ref(false);
const plan = ref<Plan>(), error = ref(''), result = ref<{ status: string }[]>([]);
const mib = (bytes: number) => (bytes / 1024 ** 2).toFixed(2) + ' MiB';
async function act(action: () => Promise<void>) {
  if (busy.value) return;
  error.value = '';
  busy.value = true;
  try { await action(); }
  catch (reason: any) { error.value = reason.message; }
  finally { busy.value = false; }
}
function scan() {
  return act(async () => {
    entries.value = undefined; chosen.value = []; plan.value = undefined; result.value = [];
    const response = await props.request(props.endpoint + '/images');
    entries.value = response.entries;
  });
}
function prepare() {
  if (chosen.value.length < 1 || chosen.value.length > 10) return;
  return act(async () => {
    plan.value = await props.request(props.endpoint + '/images/plan', 'POST', { images: chosen.value.map(row => row.id) });
  });
}
async function execute() {
  const expected = plan.value;
  if (!expected || busy.value) return;
  try {
    await ElMessageBox.prompt('输入「清理生图副本」以确认永久清理。系统将再次核对图片引用和独立网盘成品。', '确认清理生图副本',
      { inputPattern: /^清理生图副本$/, inputErrorMessage: '请输入清理生图副本', confirmButtonText: '清理', cancelButtonText: '取消', type: 'warning' });
  } catch { return; }
  if (expected !== plan.value) return;
  await act(async () => {
    try {
      const response = await props.request(props.endpoint + '/images/execute', 'POST', { id: expected.id, confirmation: '清理生图副本' });
      result.value = response.results;
      entries.value = undefined; chosen.value = [];
      emit('completed');
    } finally { plan.value = undefined; }
  });
}
</script>

<template>
  <section class="generated-cleanup">
    <header><h3>生图专项清理</h3>
      <el-button :loading="busy" @click="scan">扫描生图副本</el-button>
      <el-button type="danger" plain :disabled="busy || !chosen.length || chosen.length > 10" @click="prepare">预览清理计划</el-button>
    </header>
    <p>只有已确认归属和无引用，且网盘有字节相同成品的副本可勾选。每次最多清理 10 张。</p>
    <el-alert v-if="error && !plan" :title="error" type="error" show-icon />
    <el-alert v-if="result.length" :title="'已清理 ' + result.filter(row => row.status === '完成').length + ' 张，跳过 ' + result.filter(row => row.status !== '完成').length + ' 张'"
      type="info" show-icon />
    <el-table v-if="entries" :data="entries" row-key="id" max-height="550" empty-text="未发现可识别的生图文件" @selection-change="(rows: ImageRow[]) => chosen = rows">
      <el-table-column type="selection" :selectable="(row: ImageRow) => row.selectable" />
      <el-table-column label="生图文件" min-width="220" show-overflow-tooltip>
        <template #default="{ row }">{{ row.image.split('/').at(-1) }}</template>
      </el-table-column>
      <el-table-column label="原生会话" min-width="180" show-overflow-tooltip><template #default="{ row }">{{ row.origin || '待核对' }}</template></el-table-column>
      <el-table-column label="相同网盘成品" min-width="210" show-overflow-tooltip><template #default="{ row }">{{ row.duplicate || '—' }}</template></el-table-column>
      <el-table-column label="大小" width="100"><template #default="{ row }">{{ mib(row.bytes) }}</template></el-table-column>
      <el-table-column prop="state" label="核对结果" min-width="200" />
    </el-table>
  </section>
  <el-dialog :model-value="!!plan" append-to-body align-center width="min(740px, 94vw)" title="生图副本清理计划" @close="plan = undefined">
    <template v-if="plan">
      <p>共 {{ plan.entries.length }} 张，文件总大小 {{ mib(plan.entries.reduce((size, row) => size + row.bytes, 0)) }}。计划有效期为两分钟。</p>
      <ul><li v-for="entry in plan.entries" :key="entry.image"><strong>{{ entry.image }}</strong><br>保留网盘成品 {{ entry.export }}</li></ul>
      <el-alert v-if="error" :title="error" type="error" show-icon />
    </template>
    <template #footer><el-button @click="plan = undefined">取消</el-button><el-button type="danger" :loading="busy" @click="execute">确认清理副本</el-button></template>
  </el-dialog>
</template>

<style scoped>
.generated-cleanup { margin-block-start: 18px; }
.generated-cleanup header { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.generated-cleanup header h3 { margin-inline-end: auto; }
.generated-cleanup header .el-button { margin: 0; }
li { margin-block: 8px; overflow-wrap: anywhere; }
</style>
