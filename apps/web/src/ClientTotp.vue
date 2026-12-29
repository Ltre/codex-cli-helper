<script setup lang="ts">
import { ref } from 'vue';
import QRCode from 'qrcode';
const props = defineProps<{ request: (url: string, method?: string, body?: any) => Promise<any>; enabled?: boolean; count?: number }>();
const emit = defineEmits<{ bound: [result: any] }>();
const open = ref(false), qr = ref(''), code = ref(''), error = ref(''), pending = ref(false);
const unbinding = ref(false);
const additional = ref(false), existingCode = ref('');
const endpoint = '/account/totp/';
let revision = 0;
async function start() {
  unbinding.value = false;
  open.value = true;
  pending.value = true;
  additional.value = Boolean(props.enabled);
  qr.value = code.value = existingCode.value = error.value = '';
  const id = ++revision;
  try {
    const { uri } = await props.request(endpoint + 'start', 'POST', additional.value ? { additional: true } : {});
    const image = await QRCode.toDataURL(uri, { width: 240, margin: 4, errorCorrectionLevel: 'M' });
    if (revision === id) qr.value = image;
  } catch (reason: any) { if (revision === id) error.value = reason.message; }
  finally { if (revision === id) pending.value = false; }
}
function startUnbinding() {
  closed();
  unbinding.value = true;
  open.value = true;
}
async function confirm() {
  if (pending.value || (!unbinding.value && !qr.value) || !/^\d{6}$/.test(code.value) ||
    (additional.value && !unbinding.value && !/^\d{6}$/.test(existingCode.value))) return;
  pending.value = true; error.value = '';
  try { emit('bound', await props.request(endpoint + (unbinding.value ? 'unbind' : 'confirm'), 'POST', {
    totp: code.value,
    ...(additional.value && !unbinding.value && { additional: true, existingTotp: existingCode.value }),
  })); open.value = false; }
  catch (reason: any) { error.value = reason.message; }
  finally { pending.value = false; }
}
function closed() {
  revision++;
  qr.value = code.value = existingCode.value = error.value = '';
  pending.value = false;
}
defineExpose({ start });
</script>

<template>
  <el-button v-if="!enabled" @click="start">TOTP 两步验证码绑定</el-button>
  <template v-else>
    <el-button @click="start">添加 TOTP 密钥{{ count ? '（已绑定 ' + count + ' 个）' : '' }}</el-button>
    <el-button type="danger" plain @click="startUnbinding">解绑 TOTP 密钥</el-button>
  </template>
  <el-dialog v-model="open" append-to-body :title="unbinding ? '解绑 TOTP 密钥' : additional ? '添加 TOTP 密钥' : 'TOTP 两步验证码绑定'" align-center width="min(560px, 94vw)" @closed="closed">
    <p v-if="unbinding">填写要解绑的那把密钥的动态验证码。解绑后，已记住设备的免验凭据会失效。</p>
    <template v-else><p>扫描二维码并保存到身份验证器后，填写当前动态验证码。</p>
      <img v-if="qr" :src="qr" alt="TOTP 绑定二维码" width="240" height="240" class="totp-qr">
      <p v-else-if="pending" role="status">正在生成二维码…</p>
    </template>
    <el-alert v-if="error" :title="error" type="error" />
    <el-form @submit.prevent="confirm">
      <el-form-item v-if="additional && !unbinding" label="已有密钥动态验证码"><el-input v-model="existingCode" maxlength="6" inputmode="numeric" autocomplete="one-time-code" /></el-form-item>
      <el-form-item :label="additional && !unbinding ? '新密钥动态验证码' : '动态验证码'"><el-input v-model="code" maxlength="6" inputmode="numeric" autocomplete="one-time-code" /></el-form-item>
      <el-button :type="unbinding ? 'danger' : 'primary'" native-type="submit" :disabled="!unbinding && !qr || !/^\d{6}$/.test(code) || additional && !unbinding && !/^\d{6}$/.test(existingCode)" :loading="pending">{{ unbinding ? '确认解绑' : '绑定此TOTP密钥' }}</el-button>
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
