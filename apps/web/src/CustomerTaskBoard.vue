<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
const props = defineProps<{ request: (url: string) => Promise<any> }>();
type Task = { account: number; username: string; environment: string; session: string; first: number; paid: number; slotSource?: 'reserve' | 'immediate' | 'rented' };
type Summary = { id: number; username: string; today: number; todayDuration: number; todayUpload: number; todayDownload: number; todayMilk: number;
  total: number; duration: number; upload: number; download: number };
const report = ref<{ active: Task[]; accounts: Summary[]; limits: Record<string, number>; public: { capacity: number; occupied: number; waiting: number } }>();
const clock = ref(Date.now()), failure = ref('');
let timer: ReturnType<typeof setInterval>, waiting = false, alive = true, last = 0;
async function refresh() {
  if (waiting) return;
  waiting = true; last = Date.now();
  try {
    const result = await props.request('/admin/tasks');
    if (alive) { report.value = result; failure.value = ''; }
  } catch (error: any) { if (alive) failure.value = error.message; }
  finally { waiting = false; }
}
onMounted(() => {
  void refresh();
  timer = setInterval(() => {
    clock.value = Date.now();
    if (!document.hidden && clock.value - last >= 3000) void refresh();
  }, 1000);
});
onUnmounted(() => { alive = false; clearInterval(timer); });
const groups = computed(() => {
  const groups = new Map<string, Task[]>();
  for (const task of report.value?.active.filter(task => !task.paid || task.slotSource === 'rented') || []) {
    const group = groups.get(task.environment) ?? [];
    group.push(task);
    groups.set(task.environment, group);
  }
  return [...groups.values()].sort((a, b) => b.length - a.length || a[0].first - b[0].first).slice(0, 5);
});
const publicTasks = computed(() => report.value?.active.filter(task => task.slotSource === 'reserve') ?? []);
const temporaryTasks = computed(() => report.value?.active.filter(task => task.slotSource === 'immediate') ?? []);
function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(part => String(part).padStart(2, '0')).join(':');
}
const formatBytes = (bytes: number) => bytes < 1024 ? bytes + ' B' : new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(bytes / 1024 ** 2) + ' MiB';
</script>
<template>
  <section class="admin-panel">
    <div class="table-heading"><h2>正在执行任务的客户</h2><el-button text @click="refresh">刷新</el-button></div>
    <el-alert v-if="failure" :title="failure" type="error" :closable="false" />
    <p v-else-if="!report" role="status">正在读取客户任务…</p>
    <p v-if="report && !groups.length">当前没有执行中的任务。</p>
    <article v-for="group in groups" :key="group[0].environment" class="task-board-group">
      <strong>{{ group[0].username }}</strong> · 自有槽位 {{ group.filter(task => !task.paid).length }} / {{ report?.limits[group[0].environment] ?? '—' }}
      <p v-for="task in group" :key="task.session">{{ task.slotSource === 'rented' ? '附加租用槽位' : '自有槽位' }} · {{ elapsed(clock - task.first) }}</p>
    </article>
    <h2>公共备用任务槽位</h2>
    <p v-if="report">占用 {{ report.public.occupied }} / {{ report.public.capacity }} · 等待 {{ report.public.waiting }}</p>
    <p v-for="task in publicTasks" :key="task.environment + ':' + task.session">公共备用槽位 · {{ task.username }} · {{ elapsed(clock - task.first) }}</p>
    <template v-if="temporaryTasks.length"><h2>钞能力临时槽位</h2>
      <p v-for="task in temporaryTasks" :key="task.environment + ':' + task.session">钞能力临时槽位 · {{ task.username }} · {{ elapsed(clock - task.first) }}</p>
    </template>
  </section>
  <section class="admin-panel">
    <h2>全部客户的任务及用量统计</h2>
    <el-table :data="report?.accounts || []" empty-text="暂无统计">
      <el-table-column prop="username" label="客户" min-width="120" />
      <el-table-column prop="today" label="今日任务数" />
      <el-table-column label="今日总时长" min-width="106"><template #default="{ row }">{{ elapsed(row.todayDuration) }}</template></el-table-column>
      <el-table-column label="今日上传" min-width="100"><template #default="{ row }">{{ formatBytes(row.todayUpload) }}</template></el-table-column>
      <el-table-column label="今日下载" min-width="100"><template #default="{ row }">{{ formatBytes(row.todayDownload) }}</template></el-table-column>
      <el-table-column label="今日奶粉消耗" min-width="112"><template #default="{ row }">{{ row.todayMilk }}g</template></el-table-column>
      <el-table-column prop="total" label="历史任务数" />
      <el-table-column label="历史总时长" min-width="106"><template #default="{ row }">{{ elapsed(row.duration) }}</template></el-table-column>
      <el-table-column label="历史上传" min-width="100"><template #default="{ row }">{{ formatBytes(row.upload) }}</template></el-table-column>
      <el-table-column label="历史下载" min-width="100"><template #default="{ row }">{{ formatBytes(row.download) }}</template></el-table-column>
    </el-table>
  </section>
</template>
