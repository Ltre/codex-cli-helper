<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { ElMessageBox } from 'element-plus';
import '@xterm/xterm/css/xterm.css';

const props = defineProps<{ uid: number; request: (url: string, method?: string, body?: any) => Promise<any> }>();
const container = ref<HTMLDivElement>(), notice = ref('正在连接终端…'), failed = ref(false);
let id = '', alive = true, cursor = 0, timer: ReturnType<typeof setTimeout> | undefined;
let observer: ResizeObserver | undefined, terminal: Terminal | undefined;
let writes = Promise.resolve();

function send(body: unknown) {
  writes = writes.then(async () => { if (id && alive) await props.request('/admin/terminals/' + id, 'POST', body); })
    .catch(e => { if (alive) { failed.value = true; notice.value = e.message; } });
}
async function poll() {
  if (!id || !alive) return;
  try {
    const value = await props.request('/admin/terminals/' + id + '?cursor=' + cursor);
    if (!alive) return;
    if (value.missed) terminal?.writeln('\r\n[部分终端输出已滚动移除]');
    for (const chunk of value.output) terminal?.write(Uint8Array.from(atob(chunk), char => char.charCodeAt(0)));
    cursor = value.cursor;
    if (value.closed) { notice.value = '终端已结束'; return; }
    timer = setTimeout(poll, 140);
  } catch (e: any) { if (alive) { failed.value = true; notice.value = e.message; } }
}
onMounted(async () => {
  if (!container.value) return;
  const tty = terminal = new Terminal({ cursorBlink: true, scrollback: 2000, theme: { background: '#171b22', foreground: '#e8edf2' } });
  const fit = new FitAddon();
  tty.loadAddon(fit); tty.open(container.value);
  try {
    const endpoint = '/admin/linux-users/' + props.uid + '/terminal';
    let result;
    try { result = await props.request(endpoint, 'POST', {}); }
    catch (e: any) {
      if (e.status !== 409 || !e.message?.includes('已有打开的管理终端')) throw e;
      try { await ElMessageBox.confirm('关闭旧终端并重新打开？旧终端里运行的任务可能会中止。', '重新打开 Linux 终端', { confirmButtonText: '关闭旧终端并重开', cancelButtonText: '取消' }); }
      catch { notice.value = '保留了原终端。关闭此窗口后可以再次尝试。'; return; }
      if (!alive) return;
      result = await props.request(endpoint, 'POST', { replace: true });
    }
    if (!alive) { await props.request('/admin/terminals/' + result.id, 'DELETE'); return; }
    id = result.id; notice.value = '';
    observer = new ResizeObserver(() => fit.fit()); observer.observe(container.value);
    tty.onResize(({ rows, cols }) => send({ rows, cols }));
    fit.fit(); send({ rows: tty.rows, cols: tty.cols });
    tty.onData(input => {
      const chars = Array.from(input);
      for (let start = 0; start < chars.length; start += 1024) send({ input: chars.slice(start, start + 1024).join('') });
    });
    tty.focus(); void poll();
  } catch (e: any) { if (alive) { failed.value = true; notice.value = e.message; } }
});
onBeforeUnmount(() => {
  alive = false; clearTimeout(timer); observer?.disconnect(); terminal?.dispose();
  if (id) void props.request('/admin/terminals/' + id, 'DELETE').catch(() => {});
});
</script>

<template>
  <p v-if="notice" :role="failed ? 'alert' : 'status'" class="row-result" :class="{ error: failed }">{{ notice }}</p>
  <div ref="container" class="admin-terminal" aria-label="客户 Linux 终端"></div>
</template>

<style scoped>
.admin-terminal { height: min(60vh, 540px); min-height: 230px; padding: 8px; background: #171b22; border-radius: 6px; }
.admin-terminal :deep(.xterm-viewport) { scrollbar-width: thin; scrollbar-color: #657184 #171b22; }
.admin-terminal :deep(.xterm-viewport::-webkit-scrollbar) { width: 6px; }
.admin-terminal :deep(.xterm-viewport::-webkit-scrollbar-thumb) { background: #657184; border-radius: 8px; }
:global(.el-dialog.is-fullscreen .admin-terminal) { height: calc(100dvh - 106px); }
</style>
