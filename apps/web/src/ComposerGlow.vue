<script setup lang="ts">
import { onMounted, ref } from 'vue';

const props = withDefaults(defineProps<{ cycle?: number; duration?: number; fadeIn?: number; fadeOut?: number; trail?: number; halo?: number }>(), {
  cycle: 850, duration: 1250, fadeIn: 120, fadeOut: 320, trail: 26, halo: .65,
});
const layer = ref<HTMLElement>();
const emit = defineEmits<{ finished: [] }>();
onMounted(() => {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { emit('finished'); return; }
  const total = props.fadeIn + props.duration + props.fadeOut;
  if (total <= 0) { emit('finished'); return; }
  const animation = layer.value?.animate([
    { opacity: 0, offset: 0 }, { opacity: 1, offset: props.fadeIn / total },
    { opacity: 1, offset: (props.fadeIn + props.duration) / total }, { opacity: 0, offset: 1 },
  ], { duration: total, fill: 'forwards' });
  if (animation) animation.onfinish = () => { if (layer.value?.isConnected) emit('finished'); };
});
</script>

<template>
  <span ref="layer" class="composer-glow" aria-hidden="true" :style="{ '--cycle': cycle + 'ms', '--trail': trail, '--halo': halo }">
    <svg><rect pathLength="100" /></svg>
  </span>
</template>

<style scoped>
.composer-glow { position: absolute; inset: -1px; border-radius: inherit; box-shadow: inset 0 0 12px rgb(146 156 167 / var(--halo)); opacity: 0; pointer-events: none; }
.composer-glow svg { width: 100%; height: 100%; overflow: visible; }
.composer-glow rect { x: 1px; y: 1px; width: calc(100% - 2px); height: calc(100% - 2px); rx: 10px; fill: none; stroke: #929ca7; stroke-width: 2; stroke-linecap: round; stroke-dasharray: var(--trail) calc(100 - var(--trail)); filter: drop-shadow(0 0 3px #929ca7); animation: trace var(--cycle) linear infinite; }
@keyframes trace { to { stroke-dashoffset: -100; } }
@media (prefers-reduced-motion: reduce) { .composer-glow { display: none; } }
</style>
