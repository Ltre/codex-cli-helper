<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
const props = defineProps<{ value?: any; error?: string }>();
defineEmits<{ refresh: [] }>();
const expanded = ref(false);
const widget = ref<HTMLElement>();
function outside(event: PointerEvent) {
  if (expanded.value && event.target instanceof Node && !widget.value?.contains(event.target)) expanded.value = false;
}
onMounted(() => document.addEventListener('pointerdown', outside, true));
onUnmounted(() => document.removeEventListener('pointerdown', outside, true));
const windows = computed(() => [300, 10080].map(minutes => props.value?.windows?.find((w: any) => w.minutes === minutes)));
</script>
<template>
  <div ref="widget" class="quota-widget" @keydown.esc.stop="expanded = false">
    <button class="quota-badge" aria-label="查看Codex 5小时及每周剩余额度" :aria-expanded="expanded" @click="expanded = !expanded">
      <svg viewBox="0 0 44 44" aria-hidden="true"><path d="M 5 21 A 17 17 0 0 1 39 21" class="quota-track" /><path d="M 39 25 A 17 17 0 0 1 5 25" class="quota-track" /><path v-if="windows[0]" d="M 5 21 A 17 17 0 0 1 39 21" class="quota-fill" pathLength="100" :stroke-dasharray="windows[0].remaining + ' 100'" /><path v-if="windows[1]" d="M 39 25 A 17 17 0 0 1 5 25" class="quota-fill quota-week" pathLength="100" :stroke-dasharray="windows[1].remaining + ' 100'" /><text x="22" y="26" text-anchor="middle">{{ value?.available ? '%' : '?' }}</text></svg>
      <span>Codex 额度</span><small>{{ expanded ? '收起' : '展开' }}</small>
    </button>
    <div v-if="expanded" class="quota-detail"><p v-if="error" role="alert">{{ error }}</p><p v-else-if="!value?.available">当前账号暂未返回额度数据。</p><p v-for="(w, i) in windows" :key="i"><strong>{{ i === 0 ? '5 小时' : '每周' }}</strong> {{ w ? w.remaining.toFixed(0) + '% 剩余' : '暂无数据' }}<small v-if="w?.resetsAt">重置 {{ new Date(w.resetsAt * 1000).toLocaleString('zh-CN') }}</small></p><el-button text @click="$emit('refresh')">刷新额度</el-button></div>
  </div>
</template>
