export type ApprovalPolicy = 'request' | 'auto' | 'readonly' | 'full';

export function isApprovalPolicy(value: unknown): value is ApprovalPolicy {
  return value === 'request' || value === 'auto' || value === 'readonly' || value === 'full';
}
