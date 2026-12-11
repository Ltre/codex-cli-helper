<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { displayTime } from './display-time';
const props = defineProps<{ request: (url: string) => Promise<any> }>();
const snapshot = ref<any>(), previous = ref<any>(), error = ref(''), pending = ref(false);
const column = ref<'cpuMicros' | 'memory' | 'ioRead' | 'ioWrite' | 'diskUsed' | 'networkRead'>('memory');
const columns = { cpuMicros: 'CPU', memory: '内存', ioRead: '读取 I/O', ioWrite: '写入 I/O', diskUsed: '网盘占用', networkRead: '接收流量' };
const size = (value: number | null | undefined) => value == null ? '暂无归属数据' : new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(value / 1024 ** 2) + ' MiB';
const top = computed(() => (snapshot.value?.users ?? []).filter((row: any) => row[column.value] != null)
  .sort((a: any, b: any) => b[column.value] - a[column.value]).slice(0, 10));
const cpu = computed(() => {
  const a = snapshot.value?.overview.cpu, b = previous.value?.overview.cpu, total = a && b && a.total - b.total;
  return total > 0 ? Math.max(0, Math.min(100, 100 * (1 - (a.idle - b.idle) / total))).toFixed(1) + '%' : '等候下次采样';
});
let timer: ReturnType<typeof setInterval> | undefined;
async function refresh() {
  if (pending.value || document.hidden) return;
  pending.value = true;
  try {
    const next = await props.request('/admin/system');
    if (snapshot.value?.time !== next.time) { previous.value = snapshot.value; snapshot.value = next; }
    error.value = '';
  } catch { error.value = '无法刷新系统概况。'; }
  finally { pending.value = false; }
}
onMounted(() => { void refresh(); timer = setInterval(refresh, 5000); });
onUnmounted(() => clearInterval(timer));
</script>

<template>
  <section class="admin-panel">
    <div class="panel-heading"><h2>系统概况</h2><el-button text :loading="pending" @click="refresh">刷新</el-button></div>
    <el-alert v-if="error" :title="error" type="error" />
    <template v-if="snapshot">
      <p>最新采样 {{ displayTime(snapshot.time) }} · I/O 和网络显示累计计数</p>
      <div class="system-metrics">
        <div><b>CPU</b><span>{{ cpu }}</span></div>
        <div><b>内存</b><span>{{ size(snapshot.overview.memoryTotal - snapshot.overview.memoryAvailable) }} / {{ size(snapshot.overview.memoryTotal) }}</span></div>
        <div><b>状态目录所在磁盘</b><span>可用 {{ size(snapshot.overview.diskAvailable) }} / {{ size(snapshot.overview.diskTotal) }}</span></div>
      </div>
      <details><summary>网络与设备 I/O</summary>
        <p v-for="row in snapshot.overview.interfaces" :key="row.name">{{ row.name }} · 接收 {{ size(row.rx) }} · 发送 {{ size(row.tx) }}</p>
        <p v-for="row in snapshot.overview.disks" :key="row.name">{{ row.name }} · 读取 {{ size(row.read) }} · 写入 {{ size(row.write) }}</p>
      </details>
      <h3>本系统占用</h3>
      <div class="system-metrics">
        <div><b>CPU 累计</b><span>{{ snapshot.system.cpuMicros == null ? '暂无数据' : (snapshot.system.cpuMicros / 1e6).toFixed(1) + ' CPU 秒' }}</span></div>
        <div><b>内存</b><span>{{ size(snapshot.system.memory) }}</span></div>
        <div><b>读取 / 写入 I/O</b><span>{{ size(snapshot.system.ioRead) }} / {{ size(snapshot.system.ioWrite) }}</span></div>
        <div><b>网盘占用</b><span>{{ size(snapshot.system.diskUsed) }} · {{ snapshot.system.diskCoverage }}/{{ snapshot.users.length }} 环境</span></div>
        <div><b>网络</b><span>{{ size(snapshot.system.networkRead) }}</span></div>
      </div>
      <div class="panel-heading"><h3>客户资源 TOP 10</h3>
        <select v-model="column" aria-label="资源排序"><option v-for="(label, key) in columns" :key="key" :value="key">{{ label }}</option></select>
      </div>
      <el-table :data="top" row-key="uid" empty-text="此维度暂无线上的客户归属数据">
        <el-table-column prop="username" label="客户用户" /><el-table-column prop="uid" label="UID" width="100" />
        <el-table-column :label="columns[column]"><template #default="{ row }">{{ column === 'cpuMicros' ? (row.cpuMicros / 1e6).toFixed(1) + ' CPU 秒' : size(row[column]) }}</template></el-table-column>
      </el-table>
      <h3>资产</h3>
      <details open><summary>服务与进程</summary><p v-for="service in snapshot.assets.services" :key="service.name">{{ service.name }} · PID {{ service.processes.join(', ') || '—' }}</p></details>
      <details v-for="(label, key) in { directories: '目录', files: '重要文件', sockets: 'Socket' }" :key="key">
        <summary>{{ label }}</summary><p v-for="item in snapshot.assets[key]" :key="item"><code>{{ item }}</code></p>
      </details>
      <details><summary>Linux 客户用户</summary><p v-for="user in snapshot.users" :key="user.uid">{{ user.username }} · UID {{ user.uid }}</p></details>
    </template>
  </section>
</template>

<style scoped>
.system-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(155px, 1fr)); gap: 8px; margin: 12px 0; }
.system-metrics > div { display: grid; gap: 5px; padding: 9px 12px; background: var(--app-subtle); border-radius: 7px; }
summary { cursor: pointer; padding: 6px 0; }
code { overflow-wrap: anywhere; }
</style>
