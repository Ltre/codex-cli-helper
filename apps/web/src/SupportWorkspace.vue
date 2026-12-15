<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { displayTime } from './display-time';
const props = defineProps<{ csrf: string; request: (url: string, method?: string, body?: unknown) => Promise<any> }>();
const customer = ref<any>(), environment = ref(''), sessions = ref<any[]>([]), failure = ref(''), loading = ref(true);
let grant = '';
async function refresh() {
  sessions.value = []; failure.value = '';
  if (!environment.value) return;
  try {
    const query = new URLSearchParams({ environment: environment.value });
    const response = await fetch('/api/admin/support/sessions?' + query, { cache: 'no-store', credentials: 'same-origin',
      headers: { 'x-csrf-token': props.csrf, 'x-codex-support-grant': grant } });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '无法读取会话列表');
    sessions.value = data.sessions;
  } catch (error: any) { failure.value = error.message; }
}
onMounted(async () => {
  try {
    const token = location.pathname.split('/').at(-1);
    const value = await props.request('/admin/support', 'POST', { token });
    customer.value = value.account; grant = value.grant;
    history.replaceState(null, '', '/support');
    environment.value = customer.value.environments[0]?.id || '';
    await refresh();
  } catch (error: any) { failure.value = error.message; }
  finally { loading.value = false; }
});
</script>
<template>
  <main class="admin-panel">
    <div class="table-heading"><h1>客户技术支持</h1><a href="/">返回后台</a></div>
    <p v-if="loading" role="status">正在打开支持会话…</p>
    <el-alert v-if="failure" :title="failure" type="error" />
    <template v-if="customer">
      <h2>{{ customer.username }} · 只读支持</h2>
      <p>{{ customer.enabled ? '账号有效' : customer.reason }} · {{ customer.milk ?? 0 }}g 奶粉</p>
      <el-select v-if="customer.environments.length" v-model="environment" aria-label="运行环境" @change="refresh">
        <el-option v-for="env in customer.environments" :key="env.id" :label="env.label" :value="env.id" />
      </el-select>
      <el-table :data="sessions" empty-text="暂无可查看的会话">
        <el-table-column prop="title" label="会话" />
        <el-table-column label="更新时间"><template #default="{ row }">{{ displayTime(row.modified) }}</template></el-table-column>
        <el-table-column label="任务状态"><template #default="{ row }">{{ row.busy ? '执行中' : '空闲' }}</template></el-table-column>
      </el-table>
    </template>
  </main>
</template>
