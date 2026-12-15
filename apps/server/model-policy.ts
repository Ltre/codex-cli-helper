import { AppError, requireValue } from './common.js';

export type ModelPolicy = { disabled: { model: string; effort: string }[]; fastDisabled: boolean };
export const openModelPolicy: ModelPolicy = { disabled: [], fastDisabled: false };
const identifier = /^[a-zA-Z0-9_.:/-]{1,100}$/;

export function readModelPolicy(value: unknown): ModelPolicy {
  const body = value as Partial<ModelPolicy> | undefined;
  requireValue(body && typeof body.fastDisabled === 'boolean' && Array.isArray(body.disabled) && body.disabled.length <= 32,
    '请输入有效的模型禁用设置，最多 32 组');
  const disabled = body.disabled.map(pair => {
    requireValue(pair && typeof pair.model === 'string' && identifier.test(pair.model) &&
      typeof pair.effort === 'string' && (pair.effort === '*' || identifier.test(pair.effort)), '请输入有效的模型名称与推理强度');
    return { model: pair.model, effort: pair.effort };
  });
  return { disabled, fastDisabled: body.fastDisabled };
}

export function checkModelPolicy(policy: ModelPolicy, model?: string, effort?: string, fast?: boolean) {
  if (policy.fastDisabled && fast) throw new AppError(403, '这个 Web 账号已禁用闪电加速', 'MODEL_POLICY');
  if (policy.disabled.some(pair => pair.model === model && (pair.effort === '*' || pair.effort === effort)))
    throw new AppError(403, '这个 Web 账号已禁用所选模型与推理强度组合', 'MODEL_POLICY');
}
