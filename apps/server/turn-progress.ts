export type Progress = { id: string; label: string; text?: string; output?: string; done?: boolean; status?: string;
  order?: number; image?: string; imageSource?: 'upload' | 'generated'; imageState?: 'running' | 'completed' | 'failed' };

const labels: Record<string, string> = {
  commandExecution: '终端命令', fileChange: '文件变更', mcpToolCall: '工具调用', dynamicToolCall: '工具调用',
  collabAgentToolCall: '协作操作', subAgentActivity: '子代理', webSearch: '网页搜索',
  imageGeneration: '生成图片', imageView: '查看图片', contextCompaction: '整理会话上下文',
  plan: '执行计划', sleep: '等待', enteredReviewMode: '开始审查', exitedReviewMode: '审查结果',
  hookPrompt: '处理会话钩子', functionCallOutput: '收到工具结果',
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

export function applyProgress(progress: Progress[], method: string, params: any, order?: number) {
  function step(id: string, label: string) {
    let row = progress.find(row => row.id === id);
    if (!row) {
      row = { id, label, order };
      progress.push(row);
      if (progress.length > 64) progress.shift();
    }
    return row;
  }
  const item = params.item;
  if (method === 'item/completed' && item?.type === 'reasoning' && typeof item.id === 'string' && Array.isArray(item.summary)) {
    const text = strings(...item.summary.slice(0, 24));
    if (text) {
      const summary = step(item.id + ':summary:0', '思考摘要');
      summary.text = text;
      summary.done = true;
      for (const row of progress) if (row.id.startsWith(item.id + ':summary:')) row.done = true;
      return { label: '思考摘要', running: false };
    }
  }
  if ((method === 'item/started' || method === 'item/completed') &&
    typeof item?.id === 'string' && Object.hasOwn(labels, item.type)) {
    const row = step(item.id, labels[item.type]);
    row.done = method === 'item/completed';
    if (item.type === 'imageGeneration') {
      row.imageState = !row.done ? 'running' : item.failure || item.status === 'failed' ? 'failed' : 'completed';
      if (row.imageState === 'completed' && typeof item.savedPath === 'string') row.image = item.savedPath;
      if (row.imageState === 'failed') row.text = strings(item.failure?.message, item.error?.message);
      return { label: row.label, running: !row.done };
    }
    row.status = strings(item.status, Number.isInteger(item.exitCode) ? '退出码 ' + item.exitCode : '');
    const text = strings(item.command, item.cwd, item.query, item.text, item.review,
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
  if ((method === 'hook/started' || method === 'hook/completed') && typeof params.run?.id === 'string') {
    const row = step('hook:' + params.run.id, '会话钩子');
    row.done = method === 'hook/completed';
    row.status = strings(params.run.status);
    row.text = strings(params.run.eventName, params.run.handlerType);
    return { label: row.label, running: !row.done };
  }
  if (method === 'model/rerouted' && typeof params.toModel === 'string') {
    const row = step('model-rerouted', '切换模型');
    row.done = true;
    row.text = strings([params.fromModel, params.toModel].filter(value => typeof value === 'string').join(' → '));
    return {};
  }
  if (method === 'thread/compacted' && typeof params.turnId === 'string') {
    const row = step('context-compacted', '整理会话上下文');
    row.done = true;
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

export function completedProgress(payload: any): Progress | undefined {
  if (payload?.type === 'exec_command_end' && Array.isArray(payload.command)) {
    return { id: payload.call_id || '', label: '终端命令', done: true,
      text: strings(payload.command.map((arg: unknown) => JSON.stringify(arg)).join(' ')),
      output: strings(payload.aggregated_output), status: Number.isInteger(payload.exit_code) ? '退出码 ' + payload.exit_code : '' };
  }
  const raw = payload?.type === 'item_completed' ? payload.item : undefined;
  if (typeof raw?.type !== 'string' || !raw.type || typeof raw.id !== 'string') return;
  const type = raw.type[0].toLowerCase() + raw.type.slice(1);
  const item = { ...raw, type, savedPath: raw.savedPath ?? raw.saved_path, aggregatedOutput: raw.aggregatedOutput ?? raw.aggregated_output,
    exitCode: raw.exitCode ?? raw.exit_code, command: Array.isArray(raw.command) ? raw.command.map((arg: unknown) => JSON.stringify(arg)).join(' ') : raw.command,
    changes: raw.changes && !Array.isArray(raw.changes) ? Object.entries(raw.changes).map(([file, value]) => ({ ...(value as object), path: file })) : raw.changes };
  const progress: Progress[] = [];
  applyProgress(progress, 'item/completed', { item });
  return progress[0];
}
