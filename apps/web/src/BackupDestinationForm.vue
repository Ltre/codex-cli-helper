<script setup lang="ts">
defineProps<{
  title: string;
  form: { endpoint: string; bucket: string; accessKey: string; secretKey: string; region: string; configured: boolean; edited: boolean };
  busy: boolean;
  saving: boolean;
  starting: boolean;
  active: boolean;
}>();
defineEmits<{ save: []; start: [] }>();
</script>

<template>
  <el-form class="backup-destination" label-position="top" @submit.prevent="$emit('save')">
    <h2>{{ title }}备份</h2>
    <el-form-item label="S3 Endpoint"><el-input v-model="form.endpoint" placeholder="https://…/S3API" @input="form.edited = true" /></el-form-item>
    <el-form-item label="Access Key ID"><el-input v-model="form.accessKey" autocomplete="off" @input="form.edited = true" /></el-form-item>
    <el-form-item label="Secret Access Key"><el-input v-model="form.secretKey" type="password" show-password autocomplete="new-password"
      :placeholder="form.configured ? '留空保留已保存的密钥' : ''" @input="form.edited = true" /></el-form-item>
    <div class="backup-fields">
      <el-form-item label="Bucket"><el-input v-model="form.bucket" placeholder="单一存储桶可留空" @input="form.edited = true" /></el-form-item>
      <el-form-item label="Region"><el-input v-model="form.region" @input="form.edited = true" /></el-form-item>
    </div>
    <div class="backup-actions">
      <el-button native-type="submit" :loading="saving" :disabled="busy">验证并保存</el-button>
      <el-button type="primary" :loading="starting" :disabled="busy || active || !form.configured || form.edited" @click="$emit('start')">开始备份</el-button>
    </div>
  </el-form>
</template>

<style scoped>
.backup-destination { padding:16px; border:1px solid var(--el-border-color-light); border-radius:12px; background:var(--el-bg-color); }
h2 { margin:0 0 16px; font-size:17px; }
.backup-fields { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
.backup-actions { display:flex; align-items:center; justify-content:space-between; gap:8px; }
</style>
