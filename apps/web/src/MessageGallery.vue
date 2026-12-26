<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { PreviewAttempt } from './conversation-content';

type Item = { url: string; alternatives: string[]; bytes?: number };
type ImageLoad = { objectUrl?: string; source?: string; percent?: number; state: 'queued' | 'loading' | 'done' | 'failed' };
const props = defineProps<{ items: Item[]; account: number; context: string }>();
const emit = defineEmits<{ enlarge: [source: string]; diagnostic: [attempt: PreviewAttempt] }>();
const active = ref(0);
const retry = ref(0);
const loaded = ref<ImageLoad[]>([]);
const source = computed(() => loaded.value[active.value]);
const columns = computed(() => props.items.length >= 5 && props.items.length <= 8 ? 2 : 1);
const status = (value?: ImageLoad) => value?.state === 'failed' ? '图片加载失败'
  : value?.state === 'loading' ? (value.percent === undefined ? '正在加载' : '正在加载 ' + value.percent + '%') : '排队中';
let requestQueue = Promise.resolve();
async function readImage(attempt: PreviewAttempt, bytes: number | undefined, state: ImageLoad, signal: AbortSignal) {
  const response = await fetch(attempt.url, { credentials: 'same-origin', signal });
  attempt.status = response.status;
  attempt.history = response.headers.get('x-codex-preview-source') === 'history';
  if (!response.ok) {
    attempt.phase = 'http';
    const size = Number(response.headers.get('content-length'));
    if (size > 0 && size <= 4096 && response.headers.get('content-type')?.startsWith('application/json')) {
      const body = await response.json().catch(() => undefined);
      if (typeof body?.code === 'string' && /^[A-Z0-9_]{1,48}$/.test(body.code)) attempt.code = body.code;
    }
    throw Error('图片加载失败');
  }
  const mime = response.headers.get('content-type');
  attempt.phase = 'response';
  if (!response.body || !mime?.startsWith('image/')) throw Error('图片加载失败');
  attempt.phase = 'transfer';
  const length = Number(response.headers.get('content-length')) || bytes;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let received = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    state.percent = length ? Math.min(99, Math.floor(100 * received / length)) : undefined;
  }
  attempt.phase = 'decode';
  const blob = new Blob(chunks, { type: mime });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    signal.throwIfAborted();
    attempt.phase = 'ready';
    return objectUrl;
  } catch (error) { URL.revokeObjectURL(objectUrl); throw error; }
}
watch([() => JSON.stringify(props.items), () => props.account, () => props.context, retry], (_target, _previous, cleanup) => {
  const controller = new AbortController();
  const items = props.items.slice(), context = props.context, objectUrls: string[] = [];
  cleanup(() => {
    controller.abort();
    for (const url of objectUrls) URL.revokeObjectURL(url);
  });
  loaded.value = items.map(() => ({ state: 'queued' }));
  if (active.value >= items.length) active.value = 0;
  const states = loaded.value;
  requestQueue = requestQueue.then(async () => {
    for (const [index, item] of items.entries()) {
      if (controller.signal.aborted) return;
      const state = states[index];
      state.state = 'loading';
      for (const [sourceIndex, candidate] of [item.url, ...item.alternatives].entries()) {
        if (controller.signal.aborted) return;
        const attempt: PreviewAttempt = { context, url: candidate, index, fallback: sourceIndex > 0, phase: 'request' };
        try {
          state.percent = 0;
          const url = await readImage(attempt, item.bytes, state, controller.signal);
          objectUrls.push(url);
          Object.assign(state, { source: candidate, objectUrl: url, percent: 100, state: 'done' });
          break;
        } catch { /* Try a confirmed copy before reporting failure. */ }
        finally { if (!controller.signal.aborted) emit('diagnostic', attempt); }
      }
      if (state.state === 'loading') state.state = 'failed';
    }
  });
}, { immediate: true });
function choose(index: number) {
  active.value = (index + props.items.length) % props.items.length;
}
</script>

<template>
  <section class="reply-gallery" aria-label="会话图片">
    <header>生成图片 {{ items.length }} 张</header>
    <div class="gallery-layout">
      <div class="gallery-stage">
        <button v-if="source?.state === 'done' && source.source" type="button" class="gallery-image" :aria-label="'放大图片 ' + (active + 1)" @click="emit('enlarge', source.source)">
          <img :src="source.objectUrl" alt="会话图片">
        </button>
        <button v-else-if="source?.state === 'failed'" type="button" class="image-retry" @click="retry++">图片加载失败，重试</button>
        <span v-else role="status">{{ status(source) }}</span>
        <button v-if="items.length > 1" type="button" class="gallery-arrow previous" aria-label="上一张" @click="choose(active - 1)">‹</button>
        <button v-if="items.length > 1" type="button" class="gallery-arrow next" aria-label="下一张" @click="choose(active + 1)">›</button>
        <output class="gallery-index">{{ active + 1 }} / {{ items.length }}</output>
      </div>
      <div v-if="items.length > 1" class="gallery-thumbnails" :style="{ '--gallery-columns': columns }" aria-label="切换图片">
        <button v-for="(thumbnail, index) in items" :key="thumbnail.url" type="button" :aria-pressed="active === index"
          :aria-label="'查看第 ' + (index + 1) + ' 张图片'" @click="choose(index)">
          <img v-if="loaded[index]?.objectUrl" :src="loaded[index].objectUrl" alt="">
          <span v-else class="gallery-load-state">{{ status(loaded[index]) }}</span>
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
.gallery-thumbnails {
  --thumbnail: clamp(36px, 12cqw, 66px);
  display: grid;
  grid-template-columns: repeat(var(--gallery-columns), var(--thumbnail));
  grid-auto-rows: var(--thumbnail);
  gap: 5px;
  align-content: start;
  overflow-y: auto;
  max-height: clamp(150px, 56cqw, 320px);
  padding: 2px;
}
.gallery-thumbnails button { min-width: 0; min-height: 0; width: 100%; height: 100%; overflow: hidden; border: 1px solid var(--app-line); border-radius: 7px; background: var(--app-surface); color: inherit; padding: 0; cursor: pointer; }
.gallery-thumbnails button[aria-pressed="true"] { outline: 2px solid var(--el-color-primary); outline-offset: -2px; }
.gallery-thumbnails :deep(img) { display: block; width: 100%; height: 100%; object-fit: contain; }
.gallery-load-state { font-size: 11px; }
</style>
