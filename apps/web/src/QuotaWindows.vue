<script setup lang="ts">
import { displayTime } from './display-time';
type Window = { key: string; minutes: number; remaining: number; resetsAt?: number | null };
defineProps<{ windows?: Window[] }>();
function durationLabel(minutes: number) {
  if (minutes % 1440 === 0) return `${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时`;
  return `${minutes} 分钟`;
}
</script>

<template>
  <p v-if="!windows?.length">当前账号暂未返回额度数据。</p>
  <div v-for="window in windows" :key="window.key" class="quota-window">
    <div><strong>{{ durationLabel(window.minutes) }}</strong><span>{{ window.remaining.toFixed(0) }}% 剩余</span></div>
    <progress :aria-label="durationLabel(window.minutes) + '剩余额度'" :value="window.remaining" max="100" />
    <small v-if="window.resetsAt">重置 {{ displayTime(window.resetsAt * 1000) }}</small>
  </div>
</template>

<style scoped>
.quota-window { padding-block: 5px; }
.quota-window > div { display: flex; justify-content: space-between; gap: 8px; }
progress { width: 100%; height: 7px; margin-block: 5px; border: 0; border-radius: 8px; accent-color: #245fcc; }
small { color: var(--app-muted); }
</style>
