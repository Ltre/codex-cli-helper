<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';

const props = withDefaults(defineProps<{ active: boolean; cycle?: number; fadeIn?: number; fadeOut?: number; trail?: number; halo?: number }>(), {
  cycle: 850, fadeIn: 100, fadeOut: 180, trail: 26, halo: .65,
});
const layer = ref<HTMLElement>();
let animation: Animation | undefined;
watch(() => props.active, active => {
  const element = layer.value;
  if (!element || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const opacity = Number(getComputedStyle(element).opacity);
  animation?.cancel();
  animation = element.animate([{ opacity }, { opacity: active ? 1 : 0 }], { duration: active ? props.fadeIn : props.fadeOut, fill: 'forwards' });
}, { flush: 'post' });
onBeforeUnmount(() => animation?.cancel());
</script>

<template>
  <span ref="layer" class="composer-glow" :class="{ tracing: active }" aria-hidden="true" :style="{ '--cycle': cycle + 'ms', '--trail': trail, '--halo': halo }">
    <svg><rect pathLength="100" /></svg>
  </span>
</template>

<style scoped>
.composer-glow { position: absolute; inset: -1px; border-radius: inherit; box-shadow: inset 0 0 12px rgb(146 156 167 / var(--halo)); opacity: 0; pointer-events: none; }
.composer-glow.tracing { opacity: 1; }
.composer-glow svg { width: 100%; height: 100%; overflow: visible; }
.composer-glow rect { x: 1px; y: 1px; width: calc(100% - 2px); height: calc(100% - 2px); rx: 10px; fill: none; stroke: #929ca7; stroke-width: 2; stroke-linecap: round; stroke-dasharray: var(--trail) calc(100 - var(--trail)); filter: drop-shadow(0 0 3px #929ca7); }
.tracing rect { animation: trace var(--cycle) linear infinite; }
@keyframes trace { to { stroke-dashoffset: -100; } }
@media (prefers-reduced-motion: reduce) { .composer-glow { display: none; } }
</style>
