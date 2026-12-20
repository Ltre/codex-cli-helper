<script setup lang="ts">
import { ref, watch } from 'vue';
import { cancelled } from './browser-state';
import { displayTime } from './display-time';
import { milkRecordLabel } from './milk-records';

const props = defineProps<{ request: (url: string, method?: string, body?: any) => Promise<any>; fullscreen?: boolean; showMilkJar?: boolean }>();
const emit = defineEmits<{ wallet: [value: { balance: number; available: number }]; milkJar: [] }>();
const open = defineModel<boolean>({ required: true });
const page = ref(1), result = ref<{
  balance: number; frozen: number; available: number; entries: { id: string; purpose: string; delta: number; balance: number | null; occurred: number }[];
  total: number; size: number; page: number;
}>();
const loading = ref(false), error = ref(''), retry = ref(0);
watch([open, page, retry], async ([visible, requested], _prior, cleanup) => {
  if (!visible) { result.value = undefined; page.value = 1; return; }
  let current = true;
  cleanup(() => { current = false; });
  loading.value = true; error.value = '';
  try {
    const data = await props.request('/account/milk/statement?page=' + requested);
    if (current) { result.value = data; emit('wallet', data); }
  } catch (reason: any) { if (current && !cancelled(reason)) error.value = reason.message; }
  finally { if (current) loading.value = false; }
});
</script>

<template>
  <el-dialog v-model="open" append-to-body :fullscreen="fullscreen" :title="fullscreen ? '奶粉流水' : '奶粉记录'" width="min(700px, 94vw)">
    <el-alert v-if="error" :title="error" type="error" show-icon :closable="false">
      <el-button text @click="retry++">重试</el-button>
    </el-alert>
    <p v-if="result">
      账面 {{ result.balance }}g · 冻结 {{ result.frozen }}g · 可用 {{ result.available }}g<template v-if="showMilkJar"> · 查看 <el-link class="milk-jar-link" href="#milk-jar" type="primary" @click.prevent="emit('milkJar')">奶粉罐</el-link></template>
    </p>
    <el-table v-loading="loading" :data="result?.entries || []" row-key="id" :empty-text="loading ? '正在读取…' : '暂无奶粉流水'" :max-height="fullscreen ? '65vh' : '55vh'">
      <el-table-column label="活动" min-width="105"><template #default="{ row }">{{ milkRecordLabel(row.purpose) }}</template></el-table-column>
      <el-table-column label="变动" width="80"><template #default="{ row }">{{ row.delta > 0 ? '+' : '' }}{{ row.delta }}g</template></el-table-column>
      <el-table-column v-if="fullscreen" label="变动后余额" min-width="105"><template #default="{ row }">{{ row.balance == null ? '—' : row.balance + 'g' }}</template></el-table-column>
      <el-table-column label="时间" min-width="142"><template #default="{ row }">{{ displayTime(row.occurred) }}</template></el-table-column>
    </el-table>
    <el-pagination v-if="result" class="milk-history-pages" small background layout="prev, pager, next" :pager-count="5" :disabled="loading"
      :current-page="result.page" :page-size="result.size" :total="result.total" @current-change="page = $event" />
  </el-dialog>
</template>

<style scoped>
.milk-history-pages { justify-content: center; margin-top: 16px; }
.milk-jar-link { display: inline; font-weight: 700; color: var(--app-link, var(--el-color-primary)); text-decoration: underline; text-underline-offset: 3px; white-space: nowrap; }
.milk-jar-link:hover { color: var(--el-color-primary-light-3); }
</style>
