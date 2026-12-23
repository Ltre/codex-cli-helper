<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue';

const props = defineProps<{ request: (url: string) => Promise<any> }>();
type FilePage = { name: string; line: number; first: number; lines: string[] } |
  { name: string; unsupported: true } | { name: string; media: 'image' | 'video' | 'audio' };
const file = ref<FilePage>(), error = ref('');
const download = ref('');
const media = ref('');
const target = ref<HTMLElement[]>();
onMounted(async () => {
  try {
    const inputs = new URLSearchParams(location.search), query = new URLSearchParams();
    for (const key of ['source', 'path', 'line', 'environment']) {
      const value = inputs.get(key);
      if (value !== null) query.set(key, value);
    }
    file.value = await props.request('/files/reference?' + query);
    if (query.get('source') === 'upload' && query.has('path')) {
      query.delete('source');
      query.delete('line');
      download.value = '/api/files/download?' + query;
      media.value = '/api/files/media?' + query;
    }
    await nextTick();
    target.value?.[0]?.scrollIntoView({ block: 'center' });
  } catch (reason: any) { error.value = reason.message || '文件未能预览'; }
});
</script>

<template>
  <main class="reference-page">
    <h1>{{ file?.name || '文件预览' }}</h1>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="!file" role="status">正在读取文件…</p>
    <div v-else-if="'unsupported' in file">
      <p>该文件无法在线预览，请下载到本地电脑查看。</p>
      <a v-if="download" :href="download">下载文件</a>
    </div>
    <div v-else-if="'media' in file" class="reference-media">
      <img v-if="file.media === 'image'" :src="media" :alt="file.name">
      <video v-else-if="file.media === 'video'" :src="media" controls preload="metadata" />
      <audio v-else :src="media" controls preload="metadata" />
      <a :href="download">下载文件</a>
    </div>
    <div v-else class="reference-code">
      <div v-for="(line, offset) in file.lines" :key="offset" :ref="file.first + offset === file.line ? 'target' : undefined"
        :class="{ 'reference-target': file.first + offset === file.line }">
        <span aria-hidden="true">{{ file.first + offset }}</span><code>{{ line }}</code>
      </div>
    </div>
  </main>
</template>

<style scoped>
.reference-page { max-width: 1100px; margin: 24px auto; padding: 0 20px; }
.reference-page h1 { overflow-wrap: anywhere; font-size: 21px; }
.reference-page .reference-code { max-height: calc(100dvh - 180px); }
.reference-media > :is(img, video, audio) { display: block; max-width: 100%; max-height: 72dvh; margin-bottom: 12px; }
</style>
