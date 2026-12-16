<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { displayTime } from './display-time';
import QuotaWindows from './QuotaWindows.vue';
const props = defineProps<{ value?: any; error?: string; identity?: { type: string; name?: string; email?: string } }>();
const emit = defineEmits<{ refresh: [] }>();
const expanded = ref(false);
function toggle() {
  expanded.value = !expanded.value;
  if (expanded.value) emit('refresh');
}
const badge = ref<HTMLElement>(), panel = ref<HTMLElement>();
function closeOutside(event: PointerEvent) {
  if (expanded.value && event.target instanceof Node && !badge.value?.contains(event.target) && !panel.value?.contains(event.target)) expanded.value = false;
}
onMounted(() => document.addEventListener('pointerdown', closeOutside, true));
onUnmounted(() => document.removeEventListener('pointerdown', closeOutside, true));
const windows = computed(() => [300, 10080].map(minutes => props.value?.windows?.find((w: any) => w.minutes === minutes)));
</script>
<template>
  <div class="quota-widget">
    <el-popover :visible="expanded" placement="top-start" width="min(290px, calc(100vw - 24px))" popper-class="quota-floating-panel" :show-arrow="false" :popper-options="{ strategy: 'fixed' }">
    <template #reference>
    <button ref="badge" class="quota-badge" aria-label="查看Codex 5小时及每周剩余额度" :aria-expanded="expanded" @click="toggle" @keydown.esc.stop="expanded = false">
      <svg viewBox="0 0 44 44" aria-hidden="true"><path d="M 5 21 A 17 17 0 0 1 39 21" class="quota-track" /><path d="M 39 25 A 17 17 0 0 1 5 25" class="quota-track" /><path v-if="windows[0]" d="M 5 21 A 17 17 0 0 1 39 21" class="quota-fill" pathLength="100" :stroke-dasharray="windows[0].remaining + ' 100'" /><path v-if="windows[1]" d="M 39 25 A 17 17 0 0 1 5 25" class="quota-fill quota-week" pathLength="100" :stroke-dasharray="windows[1].remaining + ' 100'" /><text x="22" y="26" text-anchor="middle">{{ value?.available ? '%' : '?' }}</text></svg>
      <span>Codex 额度</span><small class="quota-identity" :title="[identity?.name, identity?.email].filter(Boolean).join(' · ')">
        <span v-if="identity?.name">{{ identity.name }}</span>
        <span v-if="identity?.email">{{ identity.email }}</span>
        <span v-else-if="identity?.type === 'apiKey'">API Key</span>
      </small>
    </button>
    </template>
    <div v-if="expanded" ref="panel" class="quota-detail" @keydown.esc.stop="expanded = false">
      <p v-if="error" role="alert">{{ error }}</p><p v-else-if="!value?.available">当前账号暂未返回额度数据。</p>
      <QuotaWindows :windows="value?.windows" />
      <template v-if="value?.resetCredits">
        <p><strong>未使用重置卡 · {{ value.resetCredits.count }}</strong></p>
        <p v-for="(card, index) in value.resetCredits.cards || []" :key="index">{{ card.title || '额度重置卡' }}<small>{{ card.expiresAt == null ? '无使用期限' : '最迟使用 ' + displayTime(card.expiresAt * 1000) }}</small></p>
        <small v-if="value.resetCredits.count > (value.resetCredits.cards?.length || 0)">OpenAI 未返回全部卡片明细。</small>
      </template>
      <el-button text @click="$emit('refresh')">刷新额度</el-button>
    </div>
    </el-popover>
  </div>
</template>
