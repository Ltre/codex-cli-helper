<script setup lang="ts">
import { computed, ref } from 'vue';
import type { InputPrompt } from './conversation-content';

const props = defineProps<{ prompt: InputPrompt; answer: (values: Record<string, string>) => Promise<unknown> }>();
const choices = ref<Record<string, number>>(Object.create(null)), text = ref<Record<string, string>>(Object.create(null));
const pending = ref(false), sent = ref(false), error = ref('');
const values = computed(() => Object.fromEntries(props.prompt.questions.map(question => [question.id,
  question.options.length && choices.value[question.id] !== -1
    ? question.options[choices.value[question.id]]?.label ?? ''
    : text.value[question.id] ?? ''])));
const valid = computed(() => props.prompt.questions.every(question => values.value[question.id]?.trim()));
async function submit() {
  if (!valid.value || pending.value || sent.value) return;
  pending.value = true; error.value = '';
  try { await props.answer(values.value); sent.value = true; }
  catch (reason: any) { error.value = reason.message || '回答未提交'; }
  finally { pending.value = false; }
}
</script>

<template>
  <form class="approval-card codex-question" @submit.prevent="submit">
    <strong>{{ prompt.blocking ? 'Codex 正在等待你的回答' : 'Codex 有个问题' }}</strong>
    <fieldset v-for="question in prompt.questions" :key="question.id" :disabled="pending || sent">
      <legend>{{ question.header || question.question }}</legend>
      <p v-if="question.header && question.header !== question.question">{{ question.question }}</p>
      <label v-for="(option, index) in question.options" :key="index">
        <input v-model="choices[question.id]" type="radio" :name="prompt.id + question.id" :value="index">
        <span>{{ option.label }}<small v-if="option.description">{{ option.description }}</small></span>
      </label>
      <label v-if="question.isOther && question.options.length">
        <input v-model="choices[question.id]" type="radio" :value="-1" :name="prompt.id + question.id">其他
      </label>
      <el-input v-if="!question.options.length || choices[question.id] === -1" v-model="text[question.id]" :type="question.isSecret ? 'password' : 'text'" aria-label="填写回答" maxlength="4000" autocomplete="off" />
    </fieldset>
    <p v-if="error" role="alert">{{ error }}</p>
    <el-button type="primary" native-type="submit" size="small" :loading="pending" :disabled="!valid || sent">{{ sent ? '已提交' : '提交回答' }}</el-button>
  </form>
</template>

<style scoped>
.codex-question { display: grid; gap: 12px; margin-top: 10px; }
.codex-question legend { padding: 0 6px; font-weight: 600; }
.codex-question label:has(input:checked) { border-color: var(--el-color-primary); color: var(--el-color-primary); }
fieldset { min-width: 0; border: 1px solid var(--app-line); border-radius: 6px; }
.codex-question label {
  display: flex;
  align-items: center;
  padding: 8px 12px;
  border: 1px solid var(--app-line);
  border-radius: 8px;
  background: var(--app-surface);
  cursor: pointer;
  gap: 10px;
  margin-block: 6px;
}
.codex-question input[type="radio"] { accent-color: var(--el-color-primary); }
small { display: block; color: var(--app-muted); }
.el-button { justify-self: start; }
</style>
