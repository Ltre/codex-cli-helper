<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { cancelled } from './browser-state';

type Mode = 'device' | 'browser' | 'apiKey';
type Identity = { type: string; name?: string; email?: string };
type State = { status: 'ready' | 'required' | 'pending' | 'failed'; mode?: Mode; url?: string; code?: string; message?: string; account?: Identity };
const props = defineProps<{ request: (url: string, method?: string, body?: any) => Promise<any>; active: boolean; manage?: boolean }>();
const emit = defineEmits<{ ready: [value: boolean]; identity: [value?: Identity] }>();
const state = ref<State | undefined>(props.manage ? { status: 'required' } : undefined), busy = ref(false), error = ref(''), choice = ref<Mode>('device');
const apiKey = ref(''), callback = ref('');
let timer: ReturnType<typeof setTimeout> | undefined, epoch = 0;

function apply(value: State) {
  state.value = value;
  emit('ready', value.status === 'ready');
  emit('identity', value.account);
  clearTimeout(timer);
  if (value.status === 'pending' && props.active) timer = setTimeout(retry, 1400);
}
async function retry() {
  if (busy.value || !props.active) return;
  const generation = ++epoch;
  try {
    const value = await props.request('/codex/account');
    if (generation === epoch) { error.value = ''; apply(value); }
  } catch (e: any) {
    if (generation === epoch && !cancelled(e)) { state.value = undefined; error.value = e.message; emit('ready', false); }
  }
}
async function mutate(work: () => Promise<State>) {
  if (busy.value) return;
  clearTimeout(timer); ++epoch;
  busy.value = true; error.value = '';
  try { apply(await work()); }
  catch (e: any) { error.value = e.message; }
  finally { busy.value = false; apiKey.value = ''; callback.value = ''; }
}
const start = () => mutate(() => props.request('/codex/login', 'POST', { mode: choice.value, ...(choice.value === 'apiKey' ? { apiKey: apiKey.value.trim() } : {}) }));
const finishInBrowser = () => mutate(() => props.request('/codex/callback', 'POST', { url: callback.value.trim() }));
const cancel = () => mutate(() => props.request('/codex/login', 'DELETE'));

watch(() => props.active, active => {
  if (active) void retry();
  else {
    ++epoch;
    clearTimeout(timer);
    state.value = undefined;
    error.value = '';
    apiKey.value = ''; callback.value = '';
  }
});
onBeforeUnmount(() => { ++epoch; clearTimeout(timer); });
defineExpose({ retry });
</script>

<template>
  <div v-if="!state && !error" class="runtime-check" role="status">
    <img src="/favicon.png" alt=""><strong>正在检查此运行环境的登录状态…</strong>
    <span aria-hidden="true" class="runtime-spinner"></span>
  </div>
  <section v-else-if="state?.status !== 'ready'" class="codex-signin" aria-label="登录 Codex">
    <h2>{{ manage ? '绑定 OpenAI 账号' : '登录 Codex' }}</h2>
    <el-alert v-if="error || state?.message" :title="error || state?.message" type="error" :closable="false" show-icon />
    <el-button v-if="!state && error" text @click="retry">重试</el-button>
    <template v-else-if="state?.status === 'pending'">
      <div class="authorization-loading" aria-hidden="true"><span class="runtime-spinner"></span></div>
      <p v-if="state.code" class="device-code"><strong>{{ state.code }}</strong></p>
      <a v-if="state.url" :href="state.url" target="_blank" rel="noopener noreferrer">打开 OpenAI 授权页面 ↗</a>
      <p role="status">等待完成 OpenAI 授权…</p>
      <el-form v-if="state.mode === 'browser' && state.url" label-position="top" @submit.prevent="finishInBrowser">
        <el-form-item label="浏览器回跳地址">
          <el-input v-model="callback" maxlength="8192" autocomplete="off" placeholder="如浏览器回到本机且未完成，请粘贴地址栏中的完整地址" />
        </el-form-item>
        <el-button native-type="submit" :disabled="!callback.trim()" :loading="busy">完成浏览器登录</el-button>
      </el-form>
      <el-button text :disabled="busy" @click="cancel">取消登录</el-button>
    </template>
    <template v-else-if="state">
      <el-radio-group v-model="choice" aria-label="Codex 登录方式">
        <el-radio value="device">一次性设备码（推荐）</el-radio>
        <el-radio value="browser">在浏览器登录 ChatGPT</el-radio>
        <el-radio value="apiKey">使用 OpenAI API Key</el-radio>
      </el-radio-group>
      <p v-if="choice === 'device'">先在网页版 ChatGPT 的「设置 → 安全」中开启设备码登录。</p>
      <el-form @submit.prevent="start">
        <el-form-item v-if="choice === 'apiKey'" label="OpenAI API Key">
          <el-input v-model="apiKey" type="password" maxlength="2048" autocomplete="off" aria-label="OpenAI API Key" />
        </el-form-item>
        <el-button native-type="submit" type="primary" :loading="busy" :disabled="choice === 'apiKey' && !apiKey.trim()">{{ choice === 'device' ? '获取设备码' : '登录 Codex' }}</el-button>
      </el-form>
    </template>
  </section>
</template>

<style scoped>
.runtime-check { display: flex; align-items: center; justify-content: center; width: min(100%, 650px); gap: clamp(12px, 3vw, 26px); margin: 10vh 0 0; padding: clamp(10px, 3vw, 18px) clamp(12px, 4vw, 30px); border: 2px solid #d6e0ff; border-radius: clamp(15px, 3vw, 24px); color: #101828; background: #fcfdff; box-shadow: 0 8px 28px #3b68e765; }
.runtime-check img { width: clamp(44px, 10vw, 92px); height: auto; object-fit: contain; }
.runtime-check strong { border-left: 1px solid #a9bbed; padding: 8px 0 8px clamp(12px, 3vw, 26px); font-size: clamp(13px, 2.8vw, 23px); }
.authorization-loading { display: grid; place-items: center; padding: 18px 0; }
.runtime-spinner { display: inline-block; flex: none; width: clamp(50px, 12vw, 82px); aspect-ratio: 1; border: 5px solid #8eb9ee45; border-top-color: #1666cf; border-right-color: #78a9ec; border-radius: 50%; animation: runtime-spin .85s linear infinite; }
@keyframes runtime-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .runtime-spinner { animation: none; } }
</style>
