<script setup lang="ts">
import { onMounted, ref } from 'vue';
import WorkflowParameters from './WorkflowParameters.vue';
import { overrideKeys, type Override, type Settings } from '../../../workflow/config';

const props = defineProps<{ request: (path: string, method?: string, body?: unknown) => Promise<any>; customers: { id: number; username: string; admin: number }[] }>();
const config = ref<Settings>(), active = ref(0), error = ref(''), saving = ref(false), saved = ref(false);
const directoryPolicy = ref('');
const overrideLabels: Record<Override, string> = {
  sessionCount: '会话数', images: '预计图片数', quality: '目标JPG画质', background: 'PNG转JPG透明区域填充色',
  retentionDays: '成品在服务器保留天数', slotPriority: '槽位使用优先级', zip: 'ZIP费用预留', messages: '消息与审批', steps: '后处理与交付',
};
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
      <fieldset>
        <legend>启用与客户范围</legend>
        <label class="workflow-admin-check"><input v-model="config.enabled" type="checkbox"> <span>启用工作流</span></label>
        <label>允许使用的 Web 客户
          <el-select v-model="config.customers" multiple filterable placeholder="未指定时允许所有客户">
            <el-option v-for="customer in customers.filter(item => !item.admin)" :key="customer.id" :label="customer.username" :value="customer.id" />
          </el-select>
        </label>
      </fieldset>
      <fieldset>
        <legend>运行限制</legend>
        <div class="workflow-admin-limits">
          <label>最大并行会话数 <el-input-number v-model="config.concurrency" :min="1" :max="64" /></label>
          <label>客户账号可欠费额度（g） <el-input-number v-model="config.credit" :min="0" :max="1000000" /></label>
          <label>收尾安全余量（g） <el-input-number :model-value="config.finishReserve ?? undefined" :min="1" :max="Math.max(1, config.credit)"
            :disabled="config.credit === 0" @update:model-value="config.finishReserve = $event ?? null" /></label>
        </div>
        <p v-if="directoryPolicy" class="workflow-output-policy">产物目录策略 <code>{{ directoryPolicy }}</code></p>
      </fieldset>
      <fieldset>
        <legend>客户可调整的参数</legend>
        <div class="workflow-overrides">
          <label v-for="key in overrideKeys" :key="key" class="workflow-admin-check">
            <input v-model="config.overrides" type="checkbox" :value="key"> <span>{{ overrideLabels[key] }}</span>
          </label>
        </div>
      </fieldset>
      <section class="workflow-defaults">
        <h3>新实例默认参数</h3>
        <WorkflowParameters v-model="config.defaults" :editable="overrideKeys" admin />
      </section>
      <footer><span v-if="saved" role="status">已保存</span><el-button type="primary" native-type="submit" :loading="saving">保存配置</el-button></footer>
    </form>
  </section>
</template>

<style scoped>
.workflow-admin { padding: 18px; max-width: 960px; }
header, footer { display:flex; justify-content:space-between; align-items:center; gap:10px; }
h2, h3, p { margin:0 0 8px; }
form, label { display:grid; gap: 9px; }
form { gap: 16px; }
fieldset { display:grid; gap:10px; min-width:0; margin:0; padding:12px; border:1px solid var(--el-border-color); border-radius:8px; }
legend { padding-inline:4px; font-weight:600; }
.workflow-admin-limits, .workflow-overrides { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 190px), 1fr)); gap:10px 14px; }
.workflow-admin-check { display:flex; align-items:center; gap:8px; line-height:1.4; min-width:0; justify-self:start; }
.workflow-admin-check input { flex:none; width:15px; height:15px; margin:0; accent-color:var(--el-color-primary); }
.workflow-output-policy { margin:0; overflow-wrap:anywhere; }
footer { justify-content:flex-end; }
</style>
