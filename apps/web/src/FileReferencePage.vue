<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue';

const props = defineProps<{ request: (url: string) => Promise<any> }>();
type FilePage = { name: string; line: number; first: number; lines: string[] };
const file = ref<FilePage>(), error = ref('');
const target = ref<HTMLElement[]>();
onMounted(async () => {
  try {
    const inputs = new URLSearchParams(location.search), query = new URLSearchParams();
    for (const key of ['source', 'path', 'line', 'environment']) {
      const value = inputs.get(key);
      if (value !== null) query.set(key, value);
    }
    file.value = await props.request('/files/reference?' + query);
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
</style>
