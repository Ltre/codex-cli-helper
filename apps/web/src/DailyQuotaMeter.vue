<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue';

const props = defineProps<{ dailyQuota: { limit: number; available: number | null; verified: boolean; confirmedAt?: number }; active: boolean }>();
const descriptionId = useId();
const available = computed(() => {
  const { verified, available } = props.dailyQuota;
  return verified && typeof available === 'number' && Number.isFinite(available) && available >= 0 && available <= 100
    ? available : null;
});
const remaining = computed(() => {
  if (available.value === null) return null;
  const { limit } = props.dailyQuota;
  if (!Number.isFinite(limit) || limit < 0) return null;
  return limit === 0 ? 0 : Math.min(100, available.value / limit * 100);
});
const formattedRemaining = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const visible = ref(false);
let hideTimer: ReturnType<typeof setTimeout> | undefined;
let holdTimer: ReturnType<typeof setTimeout> | undefined;
function cancelHold() { clearTimeout(holdTimer); }
function reset() {
  cancelHold();
  clearTimeout(hideTimer);
  visible.value = false;
}
function describe() {
  clearTimeout(hideTimer);
  visible.value = true;
  hideTimer = setTimeout(() => { visible.value = false; }, 2000);
}
function startHold(event: PointerEvent) {
  if (event.pointerType !== 'touch') return;
  cancelHold();
  holdTimer = setTimeout(describe, 450);
}
watch([() => props.active, () => props.dailyQuota], reset);
onBeforeUnmount(reset);
</script>

<template>
  <div class="daily-quota">
    <div class="daily-quota-heading">
      <strong>日额度</strong>
      <button type="button" class="daily-quota-info" aria-label="了解日额度"
        :aria-describedby="visible ? descriptionId : undefined"
        @pointerenter="event => { if (event.pointerType === 'mouse') describe(); }"
        @pointerdown="startHold" @pointerup="cancelHold" @pointercancel="cancelHold" @pointerleave="cancelHold"
        @contextmenu.prevent @keydown.enter.prevent="describe" @keydown.space.prevent="describe">
        i
      </button>
      <span v-if="visible" :id="descriptionId" class="daily-quota-tooltip" role="tooltip">
        {{ available === null ? '日额度暂无法核对，由后台调控' : `日额度：当前Codex账号在今日可用的周额度剩余 ${available}%，由后台调控` }}
      </span>
      <span class="daily-quota-value">{{ remaining === null ? '暂无法核对' : `${formattedRemaining.format(remaining)}% 剩余` }}</span>
    </div>
    <div v-if="remaining !== null" class="daily-quota-track" role="progressbar" aria-label="日额度剩余"
      :aria-valuenow="remaining" :aria-valuemin="0" :aria-valuemax="100">
      <span :style="{ width: remaining + '%' }"></span>
    </div>
    <small v-if="dailyQuota.confirmedAt && remaining !== null" class="daily-quota-confirmed">暂显示 {{ clock.format(dailyQuota.confirmedAt) }} 核对的额度。</small>
  </div>
</template>

<style scoped>
.daily-quota { margin: 14px 0; padding: 12px 0 10px; border-top: 1px solid var(--app-border); }
.daily-quota-heading { position: relative; display: flex; align-items: center; gap: 7px; }
.daily-quota-value { margin-inline-start: auto; color: var(--app-muted); font-variant-numeric: tabular-nums; }
.daily-quota-confirmed { display: block; margin-top: 6px; color: var(--app-muted); }
.daily-quota-info {
  display: inline-grid; place-items: center; width: 22px; height: 22px; border: 1px solid currentColor;
  border-radius: 50%; background: transparent; color: inherit; font: 600 13px/1 system-ui;
  cursor: pointer; user-select: none; -webkit-touch-callout: none; touch-action: manipulation;
}
.daily-quota-tooltip {
  position: absolute; z-index: 2; inset-block-end: calc(100% + 6px); inset-inline-start: 0;
  width: max-content; max-width: 100%; padding: 5px 9px; border-radius: 6px;
  color: #fff; background: #163664; font-size: .82rem; pointer-events: none;
}
.daily-quota-track { height: 12px; margin-top: 8px; background: color-mix(in srgb, #2381d4 18%, transparent); border-radius: 8px; overflow: hidden; }
.daily-quota-track > span { display: block; height: 100%; border-radius: inherit; background: repeating-linear-gradient(125deg, #136cd1 0 7px, #2e95f4 7px 14px); }
</style>
