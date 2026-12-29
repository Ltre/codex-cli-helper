export class WorkflowError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}
export function need(value: unknown, message: string, status = 400): asserts value {
  if (!value) throw new WorkflowError(status, message);
}

export const labelPattern = /^[a-zA-Z0-9_-]{1,32}$/;
export type SlotMode = 'own' | 'reserve' | 'immediate' | 'automatic';
export type GateAction = 'stop' | 'continue' | 'process';
export type Gate = { mode: 'auto' | 'manual'; timeoutMinutes: number; rejected: GateAction; expired: GateAction };
export type Message = { text: string; gate?: Gate };
export type Step = {
  id: string; inputs: string[]; trigger: 'each' | 'count' | 'complete' | 'match'; every?: number;
  extension?: string; approval?: 'approve' | 'reject' | 'expired' | 'auto'; action: 'verify' | 'deliver';
};
export type Template = {
  sessionCount: number; images: number; quality: number; background: string; retentionDays: number; slot: SlotMode;
  zip: boolean; messages: Message[]; steps: Step[];
};
export type Settings = {
  enabled: boolean; customers: number[]; concurrency: number; credit: number;
  finishReserve: number | null; overrides: (keyof Template)[]; defaults: Template;
};
export const defaultGate: Gate = { mode: 'manual', timeoutMinutes: 0, rejected: 'stop', expired: 'stop' };
export const defaultTemplate: Template = {
  sessionCount: 1, images: 1, quality: 90, background: '#ffffff', retentionDays: 5,
  slot: 'own', zip: false, messages: [{ text: '', gate: defaultGate }, { text: '' }],
  steps: [{ id: 'deliver', inputs: ['images'], trigger: 'each', action: 'deliver' }],
};
export const defaultSettings: Settings = {
  enabled: true, customers: [], concurrency: 8, credit: 500, finishReserve: null,
  overrides: Object.keys(defaultTemplate) as (keyof Template)[], defaults: defaultTemplate,
};

function integer(value: unknown, min: number, max: number) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}
function gate(value: Gate | undefined) {
  return value && ['auto', 'manual'].includes(value.mode) && integer(value.timeoutMinutes, 0, 44_640) &&
    ['stop', 'continue', 'process'].includes(value.rejected) && ['stop', 'continue', 'process'].includes(value.expired);
}
export function template(value: Template, defaults = false): Template {
  need(value && integer(value.sessionCount, 1, 64) && integer(value.images, 1, 100_000) &&
    integer(value.quality, 1, 100) && typeof value.background === 'string' && /^#[a-f0-9]{6}$/i.test(value.background) &&
    integer(value.retentionDays, 1, 3650) && ['own', 'reserve', 'immediate', 'automatic'].includes(value.slot) && typeof value.zip === 'boolean',
  '工作流参数无效');
  need(Array.isArray(value.messages) && value.messages.length >= 2 && value.messages.length <= 32 && !!value.messages[0]?.gate &&
    value.messages.every(item => item && typeof item.text === 'string' && item.text.length <= 32_000 && (defaults || item.text.trim()) &&
      (item.gate === undefined || gate(item.gate))), '请填写消息，并为第一条消息配置审批');
  const first = value.messages[0].gate!;
  need(first.mode === 'auto' || first.rejected !== 'continue' && first.expired !== 'continue', '试生成未获批准时不能发送正式生产消息');
  need(Array.isArray(value.steps) && value.steps.length > 0 && value.steps.length <= 32, '请配置后处理和交付步骤');
  const sources = new Set(['images']);
  for (const step of value.steps) {
    need(step && typeof step.id === 'string' && labelPattern.test(step.id) && !sources.has(step.id) &&
      Array.isArray(step.inputs) && step.inputs.length > 0 && new Set(step.inputs).size === step.inputs.length &&
      step.inputs.every(input => sources.has(input)) && ['each', 'count', 'complete', 'match'].includes(step.trigger) &&
      (step.trigger !== 'count' || integer(step.every, 1, 100_000)) &&
      (!step.extension || typeof step.extension === 'string' && /^\.[a-z0-9]{1,8}$/i.test(step.extension)) &&
      (step.approval === undefined || ['approve', 'reject', 'expired', 'auto'].includes(step.approval)) &&
      (step.trigger !== 'match' || !!step.extension || !!step.approval) &&
      ['verify', 'deliver'].includes(step.action), '步骤必须使用已定义的上游来源和有效触发条件');
    sources.add(step.id);
  }
  need(value.steps.some(step => step.action === 'deliver'), '请配置至少一个交付步骤');
  return value;
}
export function settings(value: Settings): Settings {
  need(value && typeof value.enabled === 'boolean' && Array.isArray(value.customers) &&
    value.customers.every(customer => integer(customer, 1, Number.MAX_SAFE_INTEGER)) &&
    integer(value.concurrency, 1, 64) && integer(value.credit, 0, 1_000_000) &&
    (value.finishReserve === null || integer(value.finishReserve, 1, value.credit)) &&
    Array.isArray(value.overrides) && value.overrides.every(key => Object.hasOwn(defaultTemplate, key)), '工作流中心配置无效');
  template(value.defaults, true);
  return value;
}
export function enabledFor(config: Settings, account: number) {
  return config.enabled && (!config.customers.length || config.customers.includes(account));
}
