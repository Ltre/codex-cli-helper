<script setup lang="ts">
import { ref } from 'vue';
import QRCode from 'qrcode';
const props = defineProps<{ request: (url: string, method?: string, body?: any) => Promise<any>; enabled?: boolean }>();
const emit = defineEmits<{ bound: [result: any] }>();
const open = ref(false), qr = ref(''), code = ref(''), error = ref(''), pending = ref(false);
const unbinding = ref(false);
let revision = 0;
async function start() {
  unbinding.value = false;
  open.value = true;
  pending.value = true;
  qr.value = code.value = error.value = '';
  const id = ++revision;
  try {
    const { uri } = await props.request('/account/totp/start', 'POST', {});
    const image = await QRCode.toDataURL(uri, { width: 240, margin: 4, errorCorrectionLevel: 'M' });
    if (revision === id) qr.value = image;
  } catch (reason: any) { if (revision === id) error.value = reason.message; }
  finally { if (revision === id) pending.value = false; }
}
function startUnbinding() { closed(); unbinding.value = true; open.value = true; }
async function confirm() {
  if (pending.value || (!unbinding.value && !qr.value) || !/^\d{6}$/.test(code.value)) return;
  pending.value = true; error.value = '';
  try { emit('bound', await props.request('/account/totp/' + (unbinding.value ? 'unbind' : 'confirm'), 'POST', { totp: code.value })); open.value = false; }
  catch (reason: any) { error.value = reason.message; }
  finally { pending.value = false; }
}
function closed() { revision++; qr.value = code.value = error.value = ''; pending.value = false; }
defineExpose({ start });
</script>

<template>
  <el-button v-if="!enabled" @click="start">TOTP 两步验证码绑定</el-button>
  <el-button v-else type="danger" plain @click="startUnbinding">解绑TOTP</el-button>
  <el-dialog v-model="open" append-to-body :title="unbinding ? '解绑 TOTP' : 'TOTP 两步验证码绑定'" align-center width="min(560px, 94vw)" @closed="closed">
    <p v-if="unbinding">填写当前身份验证器的动态验证码。解绑后，其他设备的登录和免验凭据会失效。</p>
    <template v-else><p>扫描二维码并保存到身份验证器后，填写当前动态验证码。</p>
      <img v-if="qr" :src="qr" alt="TOTP 绑定二维码" width="240" height="240" class="totp-qr">
      <p v-else-if="pending" role="status">正在生成二维码…</p>
    </template>
    <el-alert v-if="error" :title="error" type="error" />
    <el-form @submit.prevent="confirm">
      <el-form-item label="动态验证码"><el-input v-model="code" maxlength="6" inputmode="numeric" autocomplete="one-time-code" /></el-form-item>
      <el-button :type="unbinding ? 'danger' : 'primary'" native-type="submit" :disabled="!unbinding && !qr || !/^\d{6}$/.test(code)" :loading="pending">{{ unbinding ? '确认解绑' : '绑定此TOTP密钥' }}</el-button>
    </el-form>
    <template v-if="!unbinding">
    <p>可使用 Google Authenticator、Microsoft Authenticator、1Password 或 LastPass。</p>
    <p>iOS 18 起可使用 Apple 的「密码」App，旧版可在「设置 → 密码」中管理。开启 iCloud 密码与钥匙串后，可在同一 Apple 账号的设备间同步。</p>
    <p><a href="https://support.apple.com/en-ca/guide/iphone/ipha6173c19f/27/ios/27" target="_blank" rel="noopener noreferrer">Apple 设置验证码</a> ·
      <a href="https://support.apple.com/my-mm/guide/ipod-touch/ipha6173c19f/15.0/ios/15.0" target="_blank" rel="noopener noreferrer">旧版 iOS</a> ·
      <a href="https://support.apple.com/en-us/109016" target="_blank" rel="noopener noreferrer">iCloud 钥匙串</a></p>
    <p>也可在微信搜索「腾讯身份验证器」小程序，点击「+」后选择「扫描二维码激活令牌」。</p>
    </template>
  </el-dialog>
</template>

<style scoped>
.totp-qr { display: block; margin: 10px auto 20px; max-width: 100%; height: auto; }
</style>
