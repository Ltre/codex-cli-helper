<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { ElMessageBox } from 'element-plus';
import { cancelled } from './browser-state';
import { displayTime } from './display-time';

const props = defineProps<{ request: (url: string, method?: string, body?: any) => Promise<any>; environment: string }>();
const emit = defineEmits<{ close: []; identity: [result: any] }>();
type Card = { id: string | null; title: string | null; expiresAt: number | null };
const cards = ref<{ count: number; cards: Card[] | null }>();
const loading = ref(false), using = ref(false), quotaError = ref(''), quotaResult = ref('');
const saving = ref(false), passwordError = ref(''), passwordResult = ref('');
const oldPassword = ref(''), password = ref(''), repeat = ref('');
let epoch = 0;
const attempts = new Map<string, string>();

function scoped(url: string, environment: string) {
  return url + '?' + new URLSearchParams({ environment });
}
async function loadCards() {
  const environment = props.environment, operation = ++epoch;
  cards.value = undefined; quotaError.value = ''; loading.value = !!environment;
  if (!environment) return;
  try {
    const result = await props.request(scoped('/quota', environment));
    if (epoch === operation) cards.value = result.resetCredits ?? undefined;
  } catch (error: any) { if (epoch === operation && !cancelled(error)) quotaError.value = error.message; }
  finally { if (epoch === operation) loading.value = false; }
}
watch(() => props.environment, () => { quotaResult.value = ''; void loadCards(); }, { immediate: true });
onBeforeUnmount(() => { epoch++; });
async function consume(card: Card) {
  if (!card.id || using.value || loading.value) return;
  const environment = props.environment, operation = epoch;
  using.value = true; quotaError.value = ''; quotaResult.value = '';
  try {
    try {
      await ElMessageBox.confirm('是否使用「' + (card.title || '额度重置卡') + '」重置当前运行环境的额度？', '确认使用重置卡', { confirmButtonText: '继续', cancelButtonText: '取消' });
      if (operation !== epoch) return;
      await ElMessageBox.confirm('使用后将扣除这张重置卡。请再次确认。', '再次确认', { type: 'warning', confirmButtonText: '确认使用', cancelButtonText: '取消', distinguishCancelAndClose: true });
    } catch { return; }
    if (operation !== epoch) return;
    const key = environment + ':' + card.id;
    const idempotencyKey = attempts.get(key) ?? crypto.randomUUID();
    attempts.set(key, idempotencyKey);
    const result = await props.request(scoped('/quota/reset-card', environment), 'POST', { creditId: card.id, idempotencyKey });
    if (operation !== epoch) return;
    attempts.delete(key);
    await loadCards();
    if (props.environment === environment) quotaResult.value = ({
      reset: '重置成功，额度已刷新。', alreadyRedeemed: '此前的使用请求已成功，额度已刷新。',
      nothingToReset: '当前没有可重置的额度。', noCredit: '该账号没有可使用的重置卡。',
    } as Record<string, string>)[result.outcome] ?? '未能确认结果，请刷新核对。';
  } catch (error: any) { if (operation === epoch && !cancelled(error)) quotaError.value = error.message; }
  finally { using.value = false; }
}
async function submitPassword() {
  if (saving.value) return;
  passwordError.value = ''; passwordResult.value = '';
  if (password.value !== repeat.value) { passwordError.value = '两次新密码不一致。'; return; }
  saving.value = true;
  try {
    const result = await props.request('/account/password', 'POST', { oldPassword: oldPassword.value, password: password.value, repeat: repeat.value });
    emit('identity', result);
    oldPassword.value = password.value = repeat.value = '';
    passwordResult.value = '密码已修改。其他登录会话需要使用新密码重新登录。';
  } catch (error: any) { if (!cancelled(error)) passwordError.value = error.message; }
  finally { saving.value = false; }
}
</script>

<template>
  <main class="client-settings">
    <header class="panel-heading"><h1>设置</h1><el-button @click="emit('close')">返回工作台</el-button></header>
    <section class="settings-card">
      <div class="panel-heading"><h2>额度重置卡<span v-if="cards"> · {{ cards.count }} 张</span></h2><el-button v-if="environment" text :loading="loading" :disabled="using" @click="loadCards">刷新</el-button></div>
      <p v-if="!environment">绑定运行环境后可查看重置卡。</p>
      <p v-else-if="!loading && !cards && !quotaError">当前账号未返回重置卡信息。</p>
      <p v-else-if="cards?.count === 0">没有尚未使用的重置卡。</p>
      <div v-for="(card, i) in cards?.cards || []" :key="card.id ?? i" class="settings-row">
        <span><strong>{{ card.title || '额度重置卡' }}</strong><small>{{ card.expiresAt == null ? '无使用期限' : '最迟使用 ' + displayTime(card.expiresAt * 1000) }}</small></span>
        <el-button :disabled="!card.id || using || loading" @click="consume(card)">使用</el-button>
      </div>
      <p v-if="cards && cards.count > (cards.cards?.length || 0)">OpenAI 仅返回了部分卡片明细。</p>
      <el-alert v-if="quotaError || quotaResult" :title="quotaError || quotaResult" :type="quotaError ? 'error' : 'info'" :closable="false" show-icon />
    </section>
    <section class="settings-card">
      <h2>修改密码</h2>
      <el-form label-position="top" @submit.prevent="submitPassword">
        <el-form-item label="旧密码"><el-input v-model="oldPassword" type="password" autocomplete="current-password" required /></el-form-item>
        <el-form-item label="新密码"><el-input v-model="password" type="password" autocomplete="new-password" required placeholder="至少 9 个字符，包含字母和数字" /></el-form-item>
        <el-form-item label="重复新密码"><el-input v-model="repeat" type="password" autocomplete="new-password" required /></el-form-item>
        <el-alert v-if="passwordError || passwordResult" :title="passwordError || passwordResult" :type="passwordError ? 'error' : 'success'" :closable="false" show-icon />
        <el-button type="primary" native-type="submit" :loading="saving">提交</el-button>
      </el-form>
    </section>
    <section class="settings-card"><h2>桌面客户端下载</h2><a href="/api/desktop/download">Codex 托儿所</a></section>
  </main>
</template>

<style scoped>
.client-settings { max-width: 760px; margin: 24px auto; padding: 0 16px 32px; }
.client-settings h1 { font-size: 24px; margin: 0; }
.settings-card { margin: 12px 0; padding: 16px; border: 1px solid var(--app-line); border-radius: 8px; background: var(--app-surface); }
.settings-card h2 { font-size: 16px; margin: 0 0 10px; }
.settings-card .el-alert { margin: 8px 0; }
.settings-row { display: flex; align-items: center; justify-content: space-between; padding: 8px 0; border-top: 1px solid var(--app-line); }
.settings-row small { display: block; margin-top: 4px; }
</style>
