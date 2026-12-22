<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import CachedImage from './CachedImage.vue';

const props = defineProps<{ sources: string[]; account: number; failed: Set<string> }>();
const emit = defineEmits<{ enlarge: [source: string]; failed: [source: string]; retry: [source: string] }>();
const active = ref(0);
const source = computed(() => props.sources[active.value] ?? props.sources[0]);
const columns = computed(() => props.sources.length >= 5 && props.sources.length <= 8 ? 2 : 1);
watch(() => props.sources.length, count => { if (active.value >= count) active.value = 0; });
function choose(index: number) {
  active.value = (index + props.sources.length) % props.sources.length;
}
</script>

<template>
  <section class="reply-gallery" aria-label="会话图片">
    <header>生成图片 {{ sources.length }} 张</header>
    <div class="gallery-layout">
      <div class="gallery-stage">
        <button v-if="!failed.has(source)" type="button" class="gallery-image" :aria-label="'放大图片 ' + (active + 1)" @click="emit('enlarge', source)">
          <CachedImage :key="source" :source="source" :account="account" alt="会话图片" @error="emit('failed', source)" />
        </button>
        <button v-else type="button" class="image-retry" @click="emit('retry', source)">图片暂不可读取，重试</button>
        <button type="button" class="gallery-arrow previous" aria-label="上一张" @click="choose(active - 1)">‹</button>
        <button type="button" class="gallery-arrow next" aria-label="下一张" @click="choose(active + 1)">›</button>
        <output class="gallery-index">{{ active + 1 }} / {{ sources.length }}</output>
      </div>
      <div class="gallery-thumbnails" :style="{ '--gallery-columns': columns }" aria-label="切换图片">
        <button v-for="(thumbnail, index) in sources" :key="thumbnail" type="button" :aria-pressed="active === index"
          :aria-label="'查看第 ' + (index + 1) + ' 张图片'" @click="choose(index)">
          <CachedImage v-if="!failed.has(thumbnail)" :source="thumbnail" :account="account" alt="" loading="lazy" @error="emit('failed', thumbnail)" />
          <span v-else>{{ index + 1 }}</span>
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.reply-gallery { container-type: inline-size; margin-top: 12px; padding: 10px; border: 1px solid var(--app-line); border-radius: 12px; }
.reply-gallery header { margin-bottom: 8px; font-size: 13px; font-weight: 600; }
.gallery-layout { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
.gallery-stage { position: relative; display: grid; place-items: center; min-width: 0; height: clamp(150px, 56cqw, 320px); border-radius: 8px; overflow: hidden; background: var(--app-subtle); }
.gallery-image { width: 100%; height: 100%; border: 0; padding: 0; background: transparent; cursor: zoom-in; min-height: 0; }
.gallery-image :deep(img) { display: block; width: 100%; height: 100%; object-fit: contain; }
.gallery-arrow, .gallery-index { position: absolute; background: #162238cc; color: #fff; border-radius: 16px; }
.gallery-arrow { top: 50%; transform: translateY(-50%); border: 0; width: 28px; height: 28px; cursor: pointer; font-size: 20px; }
.gallery-arrow.previous { left: 6px; }
.gallery-arrow.next { right: 6px; }
.gallery-index { bottom: 6px; padding: 2px 9px; pointer-events: none; font-size: 12px; }
.gallery-thumbnails { display: grid; grid-template-columns: repeat(var(--gallery-columns), clamp(30px, 12cqw, 66px)); gap: 5px; align-content: start; overflow: auto; max-height: clamp(150px, 56cqw, 320px); padding: 2px; }
.gallery-thumbnails button { overflow: hidden; aspect-ratio: 1; border: 1px solid var(--app-line); border-radius: 7px; background: var(--app-surface); color: inherit; padding: 0; cursor: pointer; }
.gallery-thumbnails button[aria-pressed="true"] { outline: 2px solid var(--el-color-primary); outline-offset: -2px; }
.gallery-thumbnails :deep(img) { display: block; width: 100%; height: 100%; object-fit: cover; }
</style>
