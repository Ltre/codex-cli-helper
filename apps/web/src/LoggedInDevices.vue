<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ElMessageBox } from 'element-plus';
import { displayTime } from './display-time';

type Device = { id: string; kind: string; agent: string; ip: string; firstSeen: number | null; lastSeen: number | null; current: number };
const props = defineProps<{ username: string; request: (url: string, method?: string, body?: unknown) => Promise<any>; adminAccount?: number; totpEnabled?: boolean }>();
const emit = defineEmits<{ close: []; currentEnded: [] }>();
const route = props.adminAccount === undefined ? '/account/devices' : '/admin/accounts/' + props.adminAccount + '/devices';
const devices = ref<Device[]>(), code = ref(''), busy = ref(false), error = ref('');
async function load() {
  busy.value = true;
  error.value = '';
  try {
    const data = props.adminAccount === undefined
      ? await props.request('/account/totp/device-access', 'POST', { totp: code.value })
      : await props.request(route);
    devices.value = data.devices;
  } catch (reason: any) { error.value = reason.message; }
  finally { busy.value = false; code.value = ''; }
}
async function kick(device: Device) {
  try { await ElMessageBox.confirm('退出这台设备的登录？', '已登录设备', { confirmButtonText: '退出设备', cancelButtonText: '取消' }); }
  catch { return; }
  busy.value = true;
  error.value = '';
  try {
    await props.request(route + '/' + device.id, 'DELETE');
    devices.value = devices.value?.filter(row => row.id !== device.id);
    if (device.current) emit('currentEnded');
  } catch (reason: any) {
    error.value = reason.message;
    if (props.adminAccount === undefined && reason.status === 403) devices.value = undefined;
  } finally { busy.value = false; }
}
onMounted(() => { if (props.adminAccount !== undefined) void load(); });
</script>

<template>
  <el-dialog :model-value="true" :title="username + ' · 已登录设备'" append-to-body align-center width="min(740px, 94vw)" @close="emit('close')">
    <p v-if="adminAccount === undefined">Web 账号 {{ username }}</p>
    <p v-if="adminAccount === undefined && !totpEnabled">绑定 TOTP 后即可查看已登录设备。</p>
    <el-form v-else-if="!devices && adminAccount === undefined" @submit.prevent="load">
      <el-form-item label="TOTP 动态码"><el-input v-model="code" maxlength="6" inputmode="numeric" autocomplete="one-time-code" /></el-form-item>
      <el-button native-type="submit" type="primary" :disabled="!/^[0-9]{6}$/.test(code)" :loading="busy">验证并查看</el-button>
    </el-form>
    <p v-else-if="!devices" role="status">正在读取设备…</p>
    <p v-else-if="!devices.length">暂无已登录设备。</p>
    <dl v-for="device in devices" :key="device.id" class="login-device">
      <dt>{{ device.kind === 'unknown' ? '历史登录' : device.kind }}{{ device.current ? ' · 当前设备' : '' }}</dt>
      <dd>{{ device.agent || '设备信息暂不可用' }}</dd>
      <dd>虚拟设备 ID {{ device.id }}</dd>
      <dd>IP {{ device.ip || '未知' }}</dd>
      <dd>首次活动 {{ device.firstSeen ? displayTime(device.firstSeen) : '无历史记录' }}</dd>
      <dd>最近活动 {{ device.lastSeen ? displayTime(device.lastSeen) : '无历史记录' }}</dd>
      <dd><el-button type="danger" text :disabled="busy" @click="kick(device)">退出此设备</el-button></dd>
    </dl>
    <el-alert v-if="error" :title="error" type="error" :closable="false" />
  </el-dialog>
</template>

<style scoped>
.login-device { margin: 8px 0; padding: 12px; border: 1px solid var(--app-line); border-radius: 8px; overflow-wrap: anywhere; }
.login-device dt { font-weight: 650; }
.login-device dd { margin: 5px 0 0; }
</style>
