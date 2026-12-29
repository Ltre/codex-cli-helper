<script setup lang="ts">
import { onMounted, ref } from 'vue';
import WorkflowParameters from './WorkflowParameters.vue';
import type { Settings, Template } from '../../../workflow/config';

const props = defineProps<{ request: (path: string, method?: string, body?: unknown) => Promise<any>; customers: { id: number; username: string; admin: number }[] }>();
const config = ref<Settings>(), active = ref(0), error = ref(''), saving = ref(false), saved = ref(false);
const directoryPolicy = ref('');
const overrideLabels: Record<keyof Template, string> = {
  sessionCount: '会话数', images: '预计图片数', quality: 'JPG 质量', background: '透明区域背景',
  retentionDays: '服务器保留天数', slot: '槽位策略', zip: 'ZIP 费用预留', messages: '消息及审批', steps: '后处理与交付',
};
const keys = Object.keys(overrideLabels) as (keyof Template)[];
async function load() {
  error.value = '';
  try {
    const result = await props.request('/settings');
    config.value = result.config;
    active.value = result.active;
    directoryPolicy.value = result.module.directoryPolicy;
  } catch (reason: any) { error.value = reason.message; }
}
async function save() {
  if (!config.value || saving.value) return;
  saving.value = true;
  saved.value = false;
  error.value = '';
  try {
    config.value = (await props.request('/settings', 'PUT', config.value)).config;
    saved.value = true;
  } catch (reason: any) { error.value = reason.message; }
  finally { saving.value = false; }
}
onMounted(load);
</script>

<template>
  <section class="workflow-admin">
    <header><div><h2>生图专用工作流</h2><p>运行中的实例 {{ active }}</p></div><el-button @click="load">刷新</el-button></header>
    <el-alert v-if="error" :title="error" type="error" :closable="false" />
    <form v-if="config" @submit.prevent="save">
      <el-checkbox v-model="config.enabled">启用工作流</el-checkbox>
      <label>允许使用的 Web 客户
        <el-select v-model="config.customers" multiple filterable placeholder="未指定时允许所有客户">
          <el-option v-for="customer in customers.filter(item => !item.admin)" :key="customer.id" :label="customer.username" :value="customer.id" />
        </el-select>
      </label>
      <div class="workflow-admin-limits">
        <label>最大并行会话数 <el-input-number v-model="config.concurrency" :min="1" :max="64" /></label>
        <label>账号可欠费额度（g） <el-input-number v-model="config.credit" :min="0" :max="1000000" /></label>
        <label>收尾安全余量（g） <el-input-number :model-value="config.finishReserve ?? undefined" :min="1" :max="config.credit"
          @update:model-value="config.finishReserve = $event ?? null" /></label>
      </div>
      <p v-if="directoryPolicy">产物目录策略 <code>{{ directoryPolicy }}</code></p>
      <label>客户可调整的参数
        <el-checkbox-group v-model="config.overrides">
          <el-checkbox v-for="key in keys" :key="key" :value="key">{{ overrideLabels[key] }}</el-checkbox>
        </el-checkbox-group>
      </label>
      <WorkflowParameters v-model="config.defaults" :editable="keys" />
      <footer><span v-if="saved" role="status">已保存</span><el-button type="primary" native-type="submit" :loading="saving">保存配置</el-button></footer>
    </form>
  </section>
</template>

<style scoped>
.workflow-admin { padding: 18px; max-width: 960px; }
header, footer { display:flex; justify-content:space-between; align-items:center; gap:10px; }
h2, p { margin:0 0 8px; }
form, label { display:grid; gap: 9px; }
form { gap: 16px; }
.workflow-admin-limits { display:grid; grid-template-columns:repeat(auto-fit, minmax(160px, 1fr)); gap:12px; }
footer { justify-content:flex-end; }
</style>
