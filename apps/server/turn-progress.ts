export type Progress = { id: string; label: string; text?: string; output?: string; done?: boolean; status?: string };

const labels: Record<string, string> = {
  commandExecution: '终端命令', fileChange: '文件变更', mcpToolCall: '工具调用', dynamicToolCall: '工具调用',
  collabAgentToolCall: '协作操作', subAgentActivity: '子代理', webSearch: '网页搜索',
  imageGeneration: '生成图片', imageView: '查看图片', contextCompaction: '整理会话上下文',
  plan: '执行计划', sleep: '等待', enteredReviewMode: '开始审查', exitedReviewMode: '审查结果',
};
const deltaLabels: Record<string, string> = {
  'item/commandExecution/outputDelta': '终端命令', 'item/fileChange/outputDelta': '文件变更',
  'item/plan/delta': '执行计划', 'item/reasoning/summaryTextDelta': '思考摘要',
  'item/mcpToolCall/progress': '工具调用',
};
const detailLimit = 16_384;
const strings = (...values: unknown[]) => values.filter(value => typeof value === 'string' && value).join('\n').slice(0, detailLimit);

function fileChanges(changes: unknown) {
  return Array.isArray(changes) ? strings(...changes.slice(0, 40).map(change =>
    strings(strings(change?.kind?.type, change?.path), change?.diff))) : '';
}

function outputText(items: unknown, type: string) {
  return Array.isArray(items) ? strings(...items.slice(0, 16).map(item => item?.type === type ? item.text : undefined)) : '';
}

export function applyProgress(progress: Progress[], method: string, params: any) {
  function step(id: string, label: string) {
    let row = progress.find(row => row.id === id);
    if (!row) {
      row = { id, label };
      progress.push(row);
      if (progress.length > 64) progress.shift();
    }
    return row;
  }
  const item = params.item;
  if ((method === 'item/started' || method === 'item/completed') &&
    typeof item?.id === 'string' && Object.hasOwn(labels, item.type)) {
    const row = step(item.id, labels[item.type]);
    row.done = method === 'item/completed';
    row.status = strings(item.status, Number.isInteger(item.exitCode) ? '退出码 ' + item.exitCode : '');
    const text = strings(item.command, item.cwd, item.query, item.savedPath, item.path, item.text, item.review,
      [item.server, item.tool].filter(part => typeof part === 'string').join('/'), fileChanges(item.changes));
    if (text) row.text = text;
    const output = strings(item.aggregatedOutput, outputText(item.result?.content, 'text'),
      outputText(item.contentItems, 'inputText'), item.error?.message);
    if (output) row.output = output;
    return { label: row.label, running: !row.done };
  }
  const { itemId, delta } = params;
  const textDelta = method === 'item/mcpToolCall/progress' ? params.message : delta;
  if (typeof itemId === 'string' && typeof textDelta === 'string' && Object.hasOwn(deltaLabels, method)) {
    const isSummary = method === 'item/reasoning/summaryTextDelta';
    const isOutput = method.endsWith('/outputDelta') || method === 'item/mcpToolCall/progress';
    const row = step(isSummary ? itemId + ':summary:' + (params.summaryIndex ?? 0) : itemId, deltaLabels[method]);
    const key = isOutput ? 'output' : 'text';
    row[key] = ((row[key] || '') + (method === 'item/mcpToolCall/progress' && row[key] ? '\n' : '') + textDelta).slice(0, detailLimit);
    return {};
  }
  if (method === 'item/fileChange/patchUpdated' && typeof itemId === 'string') {
    step(itemId, '文件变更').text = fileChanges(params.changes);
    return {};
  }
  if (method === 'turn/diff/updated' && typeof params.diff === 'string' && params.diff) {
    step('turn-diff', '回合文件差异').text = strings(params.diff);
    return {};
  }
  if (method === 'turn/plan/updated' && Array.isArray(params.plan)) {
    step('turn-plan', '回合计划').text = strings(params.explanation, ...params.plan.slice(0, 40).map((entry: any) =>
      [entry?.step, entry?.status].filter(part => typeof part === 'string').join(' · ')));
    return {};
  }
}
