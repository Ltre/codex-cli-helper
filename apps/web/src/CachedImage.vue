<script setup lang="ts">
import { ref, watch } from 'vue';
import { cachedImage } from './media-cache';

const props = defineProps<{ source: string; account: number; version?: string }>();
const resolved = ref('');
watch(() => [props.source, props.account, props.version] as const, ([source, account, version], _, cleanup) => {
  const abort = new AbortController();
  let objectUrl = '';
  resolved.value = '';
  cleanup(() => { abort.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); });
  void cachedImage(source, account, version, abort.signal).catch(() => undefined).then(body => {
    if (abort.signal.aborted) return;
    if (body) objectUrl = URL.createObjectURL(body);
    resolved.value = objectUrl || source;
  });
}, { immediate: true });
</script>

<template><img v-if="resolved" :src="resolved"></template>
