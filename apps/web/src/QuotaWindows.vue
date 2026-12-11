<script setup lang="ts">
import { computed } from 'vue';
import { displayTime } from './display-time';
type Window = { minutes: number; remaining: number; resetsAt?: number };
const props = defineProps<{ windows?: Window[] }>();
const rows = computed(() => [{ minutes: 300, label: '5 小时' }, { minutes: 10080, label: '每周' }].map(({ minutes, label }) =>
  ({ label, window: props.windows?.find(window => window.minutes === minutes) })));
</script>

<template>
  <div v-for="row in rows" :key="row.label" class="quota-window">
    <div><strong>{{ row.label }}</strong><span>{{ row.window ? row.window.remaining.toFixed(0) + '% 剩余' : '暂无数据' }}</span></div>
    <progress v-if="row.window" :aria-label="row.label + '剩余额度'" :value="row.window.remaining" max="100" />
    <small v-if="row.window?.resetsAt">重置 {{ displayTime(row.window.resetsAt * 1000) }}</small>
  </div>
</template>

<style scoped>
.quota-window { padding-block: 5px; }
.quota-window > div { display: flex; justify-content: space-between; gap: 8px; }
progress { width: 100%; height: 7px; margin-block: 5px; border: 0; border-radius: 8px; accent-color: #245fcc; }
small { color: var(--app-muted); }
</style>
