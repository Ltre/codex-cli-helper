<script setup lang="ts">
import { computed } from 'vue';
import type { Template, Gate, Step, ModelOption, Override } from '../../../workflow/config';

const props = defineProps<{ editable: Override[]; admin?: boolean; models?: ModelOption[]; loadingModels?: boolean;
  readOnly?: boolean; generationUnknown?: boolean }>();
const value = defineModel<Template>({ required: true });
const allowed = (key: Override) => !props.readOnly && props.editable.includes(key);
const selectedModel = computed(() => props.models?.find(model => model.model === value.value.generation.model));
const efforts = computed(() => props.admin ? ['minimal', 'low', 'medium', 'high', 'xhigh'] : selectedModel.value?.efforts ?? []);
function selectModel(id: string) {
  const model = props.models?.find(item => item.model === id);
  if (!model) return;
  const { generation } = value.value;
  generation.model = id;
  if (!model.efforts.includes(generation.effort)) generation.effort = model.defaultEffort || model.efforts[0] || '';
}
function addGate(index: number) {
  value.value.messages[index].gate = { mode: 'manual', timeoutMinutes: 0, rejected: 'stop', expired: 'stop' };
}
const changeGate = (index: number, mode: Gate['mode'] | '') => {
  if (!mode) { delete value.value.messages[index].gate; return; }
  if (!value.value.messages[index].gate) addGate(index);
  value.value.messages[index].gate!.mode = mode;
};
function addStep() {
  const keys = new Set(value.value.steps.map(step => step.id));
  let number = 1;
  while (keys.has('step-' + number)) number++;
  const step: Step = { id: 'step-' + number, inputs: ['images'], trigger: 'complete', action: 'verify' };
  value.value.steps.splice(value.value.steps.length - 1, 0, step);
}
</script>

<template>
  <div class="workflow-parameters">
    <div v-if="!admin" class="parameters-grid">
      <label>会话数 <el-input-number v-model="value.sessionCount" :min="1" :max="64" :disabled="!allowed('sessionCount')" /></label>
      <label>预计图片总张数 <el-input-number v-model="value.images" :min="1" :max="100000" :disabled="!allowed('images')" /></label>
    </div>
    <fieldset class="parameter-section">
      <legend>会话模型</legend>
      <p v-if="generationUnknown" class="parameter-note">创建时沿用会话默认模型，实例未保存单独的模型参数。</p>
      <div v-else class="parameters-grid">
        <label>模型
          <el-input v-if="admin || readOnly" v-model="value.generation.model" :disabled="readOnly" maxlength="128" aria-label="模型" />
          <el-select v-else :model-value="value.generation.model" :loading="loadingModels" :disabled="!models?.length"
            aria-label="模型" @update:model-value="selectModel">
            <el-option v-if="!selectedModel" :value="value.generation.model" :label="value.generation.model" disabled />
            <el-option v-for="model in models" :key="model.model" :value="model.model" :label="model.label" />
          </el-select>
        </label>
        <label>推理强度
          <el-input v-if="readOnly" :model-value="value.generation.effort" disabled aria-label="推理强度" />
          <el-select v-else v-model="value.generation.effort" :disabled="!efforts.length" aria-label="推理强度">
            <el-option v-if="value.generation.effort && !efforts.includes(value.generation.effort)" :value="value.generation.effort"
              :label="value.generation.effort" disabled />
            <el-option v-for="effort in efforts" :key="effort" :value="effort" :label="effort" />
          </el-select>
        </label>
        <label>闪电加速 <el-switch v-model="value.generation.fast" :disabled="readOnly" aria-label="闪电加速" /></label>
      </div>
      <p v-if="!admin && !readOnly && models && (!selectedModel || !efforts.includes(value.generation.effort))" class="parameter-note" role="status">
        {{ selectedModel ? '所选模型不支持当前推理强度，请重新选择。' : '当前运行环境未提供此模型，请选择可用模型。' }}
      </p>
    </fieldset>
    <fieldset class="parameter-section slot-priority">
      <legend>槽位使用优先级</legend>
      <label class="workflow-choice"><input type="checkbox" checked disabled> <span>使用基础/租赁任务槽位</span></label>
      <label class="workflow-choice"><input v-model="value.slotPriority.reserve" type="checkbox" :disabled="!allowed('slotPriority')"> <span>预约公共备用任务槽位</span></label>
      <label class="workflow-choice"><input v-model="value.slotPriority.immediate" type="checkbox" :disabled="!allowed('slotPriority')"> <span>购买一次性任务槽位</span></label>
      <p v-if="value.slotPriority.reserve && value.slotPriority.immediate" class="parameter-note">公共备用任务槽位等待 30 秒仍未分配时，转为购买一次性任务槽位。</p>
    </fieldset>
    <label v-if="!admin" class="workflow-choice zip-reserve"><input v-model="value.zip" type="checkbox" :disabled="!allowed('zip')"> <span>预留 ZIP 打包费用</span></label>
    <fieldset class="parameter-section">
      <legend>消息与审批</legend>
    <div v-for="(message, index) in value.messages" :key="index" class="workflow-message">
      <label>{{ index === 0 ? '第一条消息 · 试生成' : index === 1 ? '第二条消息 · 正式生成' : '消息 ' + (index + 1) }}
        <el-input v-model="message.text" type="textarea" :autosize="{minRows: 2, maxRows: 8}" :disabled="!allowed('messages')" maxlength="32000" />
      </label>
      <div class="message-gate">
        <el-select :model-value="message.gate?.mode || ''" aria-label="消息执行结束后的审批" :disabled="!allowed('messages')"
          @update:model-value="(mode: Gate['mode'] | '') => changeGate(index, mode)">
          <el-option v-if="index > 0" value="" label="执行结束后直接继续" />
          <el-option value="manual" label="执行结束后请求批准" />
          <el-option value="auto" label="执行结束后自动通过" />
        </el-select>
        <el-button v-if="index > 1 && allowed('messages')" text type="danger" @click="value.messages.splice(index, 1)">移除消息</el-button>
      </div>
      <div v-if="message.gate?.mode === 'manual'" class="parameters-grid">
        <label>拒绝后
          <el-select v-model="message.gate.rejected" :disabled="!allowed('messages')">
            <el-option value="stop" label="终止此会话分支" /><el-option value="process" label="转入现有产物处理" />
            <el-option v-if="index > 0" value="continue" label="继续下一条消息" />
          </el-select>
        </label>
        <label>审批超时（分钟，0 为一直等待）
          <el-input-number v-model="message.gate.timeoutMinutes" :min="0" :max="44640" :disabled="!allowed('messages')" />
        </label>
        <label v-if="message.gate.timeoutMinutes">超时后
          <el-select v-model="message.gate.expired" :disabled="!allowed('messages')">
            <el-option value="stop" label="终止此会话分支" /><el-option value="process" label="转入现有产物处理" />
            <el-option v-if="index > 0" value="continue" label="继续下一条消息" />
          </el-select>
        </label>
      </div>
    </div>
    <el-button v-if="allowed('messages') && value.messages.length < 32" @click="value.messages.push({ text: '' })">添加消息</el-button>
    </fieldset>
    <details class="workflow-steps" open>
      <summary>后处理与交付</summary>
      <section class="workflow-stages">
        <h3>图片处理</h3>
        <p class="parameter-note">图片写入稳定后，服务器识别实际编码，将 PNG 转为同尺寸 JPG。转码失败时保留原图。</p>
        <div class="parameters-grid">
          <label>目标JPG画质 <el-input-number v-model="value.quality" :min="1" :max="100" :disabled="!allowed('quality')" /></label>
          <label>PNG转JPG透明区域填充色 <input v-model="value.background" type="color" :disabled="!allowed('background')"></label>
        </div>
        <h3>成品检查</h3>
        <p class="parameter-note">检查 JPG 的编码和尺寸，并对待交付文件核对版本、长度及摘要。</p>
        <h3>成品交付</h3>
        <p class="parameter-note">将核对通过的 JPG 或原图加入队列，由 Windows 生图接收器下载到本地。</p>
        <div class="parameters-grid">
          <label>成品在服务器保留天数 <el-input-number v-model="value.retentionDays" :min="1" :max="3650" :disabled="!allowed('retentionDays')" /></label>
        </div>
      </section>
      <div v-for="(step, index) in value.steps" :key="index" class="workflow-message">
        <div class="parameters-grid">
          <label>步骤名称 <el-input :model-value="step.id" :disabled="!allowed('steps')" maxlength="32" @change="(name: string) => {
            const previous = step.id;
            step.id = name;
            for (const item of value.steps.slice(index + 1)) item.inputs = item.inputs.map(input => input === previous ? name : input);
          }" /></label>
          <label>上游产物
            <el-select v-model="step.inputs" multiple :disabled="!allowed('steps')">
              <el-option value="images" label="处理完成的图片" />
              <el-option v-for="upstream in value.steps.slice(0, index)" :key="upstream.id" :value="upstream.id" :label="upstream.id" />
            </el-select>
          </label>
          <label>执行条件 <el-select v-model="step.trigger" :disabled="!allowed('steps')">
            <el-option value="each" label="每个产物就绪即执行" />
            <el-option value="count" label="累计指定数量后执行" />
            <el-option value="complete" label="所有会话结束后执行" />
            <el-option value="match" label="符合条件时执行" />
          </el-select></label>
          <label v-if="step.trigger === 'count'">每组数量 <el-input-number v-model="step.every" :min="1" :max="100000" :disabled="!allowed('steps')" /></label>
          <label v-if="step.trigger === 'match'">来源扩展名 <el-input v-model="step.extension" placeholder=".png" :disabled="!allowed('steps')" /></label>
          <label v-if="step.trigger === 'match'">审批结果 <el-select v-model="step.approval" clearable :disabled="!allowed('steps')" @clear="delete step.approval">
            <el-option value="approve" label="人工批准" /><el-option value="auto" label="自动通过" />
            <el-option value="reject" label="拒绝" /><el-option value="expired" label="超时" />
          </el-select></label>
          <label>动作 <el-select v-model="step.action" :disabled="!allowed('steps')">
            <el-option value="verify" label="成品检查" /><el-option value="deliver" label="成品交付" />
          </el-select></label>
        </div>
        <el-button v-if="allowed('steps') && value.steps.length > 1" text type="danger" @click="value.steps.splice(index, 1)">移除步骤</el-button>
      </div>
      <el-button v-if="allowed('steps') && value.steps.length < 32" @click="addStep">添加步骤</el-button>
    </details>
  </div>
</template>

<style scoped>
.workflow-parameters { display:grid; gap:14px; min-width:0; }
.parameters-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 178px), 1fr)); gap: 12px; }
label { display: grid; gap: 6px; align-content: start; min-width: 0; font-size: .9rem; }
.parameter-section, .workflow-steps { min-width:0; margin:0; padding:12px; border:1px solid var(--app-border, var(--el-border-color)); border-radius:8px; }
legend { padding-inline:4px; font-weight:600; }
.slot-priority { display:grid; gap:8px; }
.workflow-choice { display:flex; align-items:center; gap:8px; justify-self:start; min-width:0; line-height:1.4; }
.workflow-choice input { flex:none; width:15px; height:15px; margin:0; accent-color:var(--el-color-primary); }
.parameter-note { color:var(--app-muted, var(--el-text-color-secondary)); font-size:.86rem; margin:8px 0 0; }
input[type=color] { width: 56px; height: 32px; }
.workflow-message { padding-block: 12px; border-top: 1px solid var(--app-border, #d6dee9); }
.message-gate { display:flex; align-items:center; gap:8px; margin-block: 10px; flex-wrap:wrap; }
.message-gate .el-select { max-width: min(270px, 100%); }
.workflow-steps summary { cursor: pointer; font-weight: 600; margin-bottom: 8px; }
.workflow-stages { display:grid; gap:8px; margin:12px 0; }
.workflow-stages h3, .workflow-stages p { margin:0; }
.workflow-stages h3:not(:first-child) { margin-top:6px; }
</style>
