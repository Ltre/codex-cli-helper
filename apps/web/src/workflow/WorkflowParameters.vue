<script setup lang="ts">
import type { Template, Gate, Step } from '../../../workflow/config';

const props = defineProps<{ editable: (keyof Template)[] }>();
const value = defineModel<Template>({ required: true });
const allowed = (key: keyof Template) => props.editable.includes(key);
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
    <div class="parameters-grid">
      <label>会话数 <el-input-number v-model="value.sessionCount" :min="1" :max="64" :disabled="!allowed('sessionCount')" /></label>
      <label>预计图片总张数 <el-input-number v-model="value.images" :min="1" :max="100000" :disabled="!allowed('images')" /></label>
      <label>JPG 质量 <el-input-number v-model="value.quality" :min="1" :max="100" :disabled="!allowed('quality')" /></label>
      <label>透明区域背景 <input v-model="value.background" type="color" :disabled="!allowed('background')"></label>
      <label>服务器保留天数 <el-input-number v-model="value.retentionDays" :min="1" :max="3650" :disabled="!allowed('retentionDays')" /></label>
      <label>槽位策略
        <el-select v-model="value.slot" :disabled="!allowed('slot')">
          <el-option value="own" label="等待基础或租赁槽位" />
          <el-option value="immediate" label="购买一次性任务槽位" />
          <el-option value="reserve" label="预约公共备用槽位" />
          <el-option value="automatic" label="自有槽位不足时自动购买" />
        </el-select>
      </label>
    </div>
    <el-checkbox v-model="value.zip" :disabled="!allowed('zip')">预估中预留 ZIP 打包费用</el-checkbox>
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
    <details class="workflow-steps">
      <summary>后处理与交付</summary>
      <div v-for="(step, index) in value.steps" :key="index" class="workflow-message">
        <div class="parameters-grid">
          <label>步骤名称 <el-input :model-value="step.id" :disabled="!allowed('steps')" maxlength="32" @change="(name: string) => {
            const previous = step.id;
            step.id = name;
            for (const item of value.steps.slice(index + 1)) item.inputs = item.inputs.map(input => input === previous ? name : input);
          }" /></label>
          <label>上游产物
            <el-select v-model="step.inputs" multiple :disabled="!allowed('steps')">
              <el-option value="images" label="已验证的成品图片" />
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
            <el-option value="verify" label="复验成品" /><el-option value="deliver" label="加入交付队列" />
          </el-select></label>
        </div>
        <el-button v-if="allowed('steps') && value.steps.length > 1" text type="danger" @click="value.steps.splice(index, 1)">移除步骤</el-button>
      </div>
      <el-button v-if="allowed('steps') && value.steps.length < 32" @click="addStep">添加步骤</el-button>
    </details>
  </div>
</template>

<style scoped>
.parameters-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 178px), 1fr)); gap: 12px; }
label { display: grid; gap: 6px; align-content: start; min-width: 0; font-size: .9rem; }
input[type=color] { width: 56px; height: 32px; }
.workflow-message { padding-block: 12px; border-top: 1px solid var(--app-border, #d6dee9); }
.message-gate { display:flex; align-items:center; gap:8px; margin-block: 10px; flex-wrap:wrap; }
.message-gate .el-select { max-width: min(270px, 100%); }
.workflow-steps { margin-top: 14px; }
.workflow-steps summary { cursor: pointer; font-weight: 600; margin-bottom: 8px; }
</style>
