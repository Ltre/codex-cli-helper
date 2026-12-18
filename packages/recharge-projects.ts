const requestedProjects = [
  { field: 'monthly', receipt: 'monthly', label: '基础月费' },
  { field: 'exchange', receipt: 'exchange', label: '奶粉兑换' },
  { field: 'slots', receipt: 'runtime', label: '运行环境槽位租用' },
  { field: 'taskSlots', receipt: 'parallel', label: '并行任务槽位租用' },
] as const;

export function pendingRechargeProjects(items: Record<string, unknown>, receipts: Record<string, unknown>) {
  return requestedProjects.filter(project => items[project.field] && !receipts[project.receipt]).map(project => project.label);
}
