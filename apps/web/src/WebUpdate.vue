<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';

const current = document.querySelector<HTMLMetaElement>('meta[name="codex-web-build"]')?.content;
const detected = ref(''), installed = ref(''), confirmed = ref(''), switching = ref(false);
const available = computed(() => !!detected.value && detected.value !== current && installed.value === detected.value);
let registration: ServiceWorkerRegistration | undefined, checking = false, closed = false;
let timer: ReturnType<typeof setInterval> | undefined;
const workers = new Set<ServiceWorker>();
let manifest: HTMLLinkElement | undefined;
const nativeRefresh = performance.getEntriesByType('navigation').some(entry =>
  (entry as PerformanceNavigationTiming).type === 'reload');

function version(worker?: ServiceWorker | null) {
  if (!worker) return Promise.resolve('');
  return new Promise<string>(resolve => {
    const channel = new MessageChannel();
    function finish(value: string) { clearTimeout(timeout); channel.port1.close(); resolve(value); }
    const timeout = setTimeout(() => finish(''), 1500);
    channel.port1.onmessage = event => finish(typeof event.data === 'string' ? event.data : '');
    worker.postMessage('version', [channel.port2]);
  });
}
async function checkController() {
  const active = await version(navigator.serviceWorker.controller);
  if (active && active === current) confirmed.value = active;
  if (active && switching.value && active === installed.value) location.reload();
}
async function inspect() {
  const waiting = await version(registration?.waiting);
  installed.value = waiting || await version(registration?.active);
  if (nativeRefresh && performance.now() < 15_000 && waiting && waiting === detected.value) {
    if (waiting !== current) await refresh();
    else registration?.waiting?.postMessage({ activate: waiting });
  }
}
function onUpdateFound() {
  const worker = registration?.installing;
  if (worker && !workers.has(worker)) {
    workers.add(worker);
    worker.addEventListener('statechange', inspect);
  }
}
async function check() {
  if (checking || document.hidden || !registration) return;
  checking = true;
  try {
    const response = await fetch('/api/web/build-version', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!response.ok) return;
    const { web_build_id: id } = await response.json();
    if (typeof id !== 'string' || closed) return;
    detected.value = id;
    if (id !== confirmed.value && id !== installed.value) await registration.update();
    await inspect();
  } catch { /* Keep the installed release and retry on the next foreground check. */ }
  finally { checking = false; }
}
async function refresh() {
  if (!available.value || switching.value) return;
  const waiting = registration?.waiting, id = installed.value;
  if (waiting && await version(waiting) === id) {
    switching.value = true;
    waiting.postMessage({ activate: id });
    setTimeout(() => { switching.value = false; }, 5000);
  } else if (await version(registration?.active) === id) location.reload();
}
onMounted(async () => {
  if (!current || !('serviceWorker' in navigator)) return;
  manifest = document.createElement('link');
  manifest.rel = 'manifest'; manifest.href = '/manifest.webmanifest';
  document.head.append(manifest);
  try {
    registration = await navigator.serviceWorker.register('/service-worker.js', { updateViaCache: 'none' });
    if (closed) return;
    navigator.serviceWorker.addEventListener('controllerchange', checkController);
    registration.addEventListener('updatefound', onUpdateFound);
    onUpdateFound();
    document.addEventListener('visibilitychange', check);
    timer = setInterval(check, 240_000);
    await Promise.all([checkController(), check()]);
  } catch { /* The foreground Web app can run without a Service Worker. */ }
});
onUnmounted(() => {
  closed = true;
  manifest?.remove();
  clearInterval(timer);
  document.removeEventListener('visibilitychange', check);
  navigator.serviceWorker?.removeEventListener('controllerchange', checkController);
  registration?.removeEventListener('updatefound', onUpdateFound);
  for (const worker of workers) worker.removeEventListener('statechange', inspect);
});
</script>

<template>
  <el-button v-if="available" class="web-update" :loading="switching" type="primary" @click="refresh">刷新到新版</el-button>
</template>

<style scoped>
.web-update { position: fixed; z-index: 60; inset: calc(var(--app-header-height) + 8px) 12px auto auto; }
</style>
