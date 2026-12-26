<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { cancelled } from './browser-state';

const props = defineProps<{
  session: string;
  workspace: string;
  request: (url: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<any>;
}>();
const path = ref<string[]>([]);
const entries = ref<{ name: string; directory: boolean }[]>([]);
const pending = ref(false), error = ref('');
let current: AbortController | undefined;
function enter(event: MouseEvent, name: string) {
  // A fast response can replace the clicked row with a same-named child before the second click.
  if (pending.value || event.detail > 1) return;
  void browse([...path.value, name]);
}
async function browse(segments: string[]) {
  current?.abort();
  const attempt = current = new AbortController();
  pending.value = true;
  error.value = '';
  try {
    const url = '/sessions/' + props.session + '/workspace-files?' + new URLSearchParams({ path: segments.join('/') });
    const result = await props.request(url, 'GET', undefined, attempt.signal);
    if (attempt.signal.aborted) return;
    if (result.workspace !== props.workspace) throw Error('工作区已变化，请刷新会话列表。');
    path.value = segments;
    entries.value = result.files;
  } catch (reason: any) {
    if (!attempt.signal.aborted && !cancelled(reason)) error.value = reason.message;
  } finally {
    if (current === attempt) pending.value = false;
  }
}
onMounted(() => browse([]));
onUnmounted(() => current?.abort());
</script>

<template>
  <div class="toolbar">
    <el-button :disabled="!path.length || pending" @click="browse(path.slice(0, -1))">上级</el-button>
    <el-button :loading="pending" @click="browse(path)">刷新</el-button>
  </div>
  <nav class="breadcrumb" aria-label="工作区路径">
    <div class="breadcrumb-path">
      <span aria-hidden="true">/</span><button type="button" :aria-current="!path.length ? 'page' : undefined" @click="browse([])">工作区</button>
      <template v-for="(name, index) in path" :key="index">
        <span aria-hidden="true">/</span>
        <button type="button" :aria-current="index === path.length - 1 ? 'page' : undefined" @click="browse(path.slice(0, index + 1))">{{ name }}</button>
      </template>
    </div>
  </nav>
  <el-alert v-if="error" :title="error" type="error" :closable="false" />
  <div class="side-scroll workspace-entries" :aria-busy="pending">
    <p v-if="!pending && !error && !entries.length">此目录为空。</p>
    <div v-for="entry in entries" :key="path.join('/') + '/' + entry.name" class="workspace-entry">
      <button v-if="entry.directory" type="button" :disabled="pending" @click="enter($event, entry.name)">
        <span aria-hidden="true">📁</span>{{ entry.name }}
      </button>
      <span v-else><span aria-hidden="true">📄</span>{{ entry.name }}</span>
    </div>
  </div>
</template>

<style scoped>
.workspace-entry { border-bottom: 1px solid var(--app-line); overflow-wrap: anywhere; }
.workspace-entry > * { display: flex; align-items: center; gap: 9px; padding: 12px 6px; }
.workspace-entry button { text-align: start; border: 0; background: transparent; color: var(--app-ink); width: 100%; }
.workspace-entry button:hover { background: var(--app-accent-soft); }
</style>
