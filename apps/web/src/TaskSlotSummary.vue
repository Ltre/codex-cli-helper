<script setup lang="ts">
import { displayTime } from './display-time';
defineProps<{ value?: { environments: { id: string; label: string; slots: number }[];
  rentals: { slot: number; expires: number; environment: string | null }[]; total: number } }>();
</script>
<template>
  <div v-if="value" class="task-slot-summary">
    <h3>基础任务槽位（运行环境级）</h3>
    <p v-if="!value.environments.length">暂无运行环境</p>
    <article v-for="environment in value.environments" :key="environment.id" class="slot-summary-card">
      <header><strong>{{ environment.label }}</strong><span>{{ environment.slots }} 个</span></header>
      <div class="base-slot-grid"><span v-for="slot in environment.slots" :key="slot">基础槽位 {{ slot }}</span></div>
    </article>
    <hr>
    <header><h3>附加租用任务槽位（账号级）</h3><strong>{{ value.rentals.length }} 个</strong></header>
    <p class="slot-summary-muted">账号级资源，所有运行环境共享</p>
    <p v-if="!value.rentals.length">暂无附加租用任务槽位</p>
    <article v-for="slot in value.rentals" :key="slot.slot" class="slot-summary-card">
      <strong>租用槽位 {{ slot.slot }}</strong>
      <p>占用状态 {{ slot.environment ? '使用中（' + (value.environments.find(env => env.id === slot.environment)?.label || '原运行环境') + '）' : '空闲' }}</p>
      <p>{{ slot.expires > Date.now() ? '到期时间 ' + displayTime(slot.expires) : '已到期' }}</p>
    </article>
    <hr><header class="task-slot-total"><span>账号并行任务槽位总数</span><strong>{{ value.total }} 个</strong></header>
  </div>
</template>
<style scoped>
.task-slot-summary header { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.task-slot-summary hr { border: 0; border-top: 1px solid var(--el-border-color-light); margin-block: 18px; }
.slot-summary-card { padding: 12px; border: 1px solid var(--el-border-color-light); border-radius: 9px; margin-block: 10px; }
.base-slot-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(100px, 1fr)); gap: 8px; margin-top: 8px; }
.base-slot-grid span { padding: 7px; border-radius: 5px; background: var(--app-subtle); text-align: center; }
.slot-summary-card p, .slot-summary-muted { margin-block: 4px; color: var(--app-muted); }
.task-slot-total { padding-block: 2px 8px; }
</style>
