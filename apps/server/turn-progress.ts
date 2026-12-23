export type AgentProgress = { id: string; name: string; state: string };
export type Progress = { id: string; label: string; text?: string; output?: string; done?: boolean; status?: string; agent?: AgentProgress; agents?: AgentProgress[];
  order?: number; image?: string; imageSource?: 'upload' | 'generated' | 'workspace'; imageState?: 'running' | 'completed' | 'failed' };
const collaboration: Record<string, string> = { spawnAgent: '委派子代理', sendInput: '发送输入', resumeAgent: '恢复代理', wait: '等待代理',
  closeAgent: '结束代理', sendMessage: '通知其他代理', followupTask: '追问代理', interruptAgent: '中断代理', listAgents: '查看代理' };
const agentStatus: Record<string, string> = { pendingInit: '等待启动', started: '开始执行', running: '执行中', interacted: '已互动',
  completed: '结束执行', interrupted: '执行中断', errored: '运行失败', shutdown: '已退出', notFound: '未找到' };

const labels: Record<string, string> = {
  commandExecution: '终端命令', fileChange: '文件变更', mcpToolCall: '工具调用', dynamicToolCall: '工具调用',
  collabAgentToolCall: '协作操作', subAgentActivity: '子代理', webSearch: '网页搜索',
  imageGeneration: '生成图片', imageView: '查看图片', contextCompaction: '整理会话上下文',
  plan: '执行计划', sleep: '等待', enteredReviewMode: '开始审查', exitedReviewMode: '审查结果',
  hookPrompt: '处理会话钩子', functionCallOutput: '收到工具结果', reasoning: '正在处理',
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

function displayTitle(item: any, done: boolean) {
  if (item.type === 'fileChange' && done && item.status === 'completed') {
    const kinds = new Set<string>((Array.isArray(item.changes) ? item.changes : []).map((change: any) => change?.kind?.type));
    if (kinds.size === 1 && kinds.has('add')) return '已创建';
    if (kinds.size === 1 && kinds.has('update')) return '已编辑';
    if (kinds.size === 1 && kinds.has('delete')) return '已删除';
  }
  if (item.type === 'collabAgentToolCall') return '协作操作' + (collaboration[item.tool] ? ' · ' + collaboration[item.tool] : '');
  if (item.type === 'subAgentActivity') return '子代理 · ' + (agentStatus[item.kind] || '状态更新');
  const title = item.title ?? item.mcpAppUi?.title ??
    (item.type === 'dynamicToolCall' ? item.tool : item.type === 'functionCallOutput' ? item.name : undefined);
  if (typeof title === 'string' && title.trim()) return title.trim().slice(0, 160);
  if (item.type === 'commandExecution' && Array.isArray(item.commandActions) && item.commandActions.length === 1) {
    const action = item.commandActions[0];
    if (action?.type === 'read') return action.name ? '读取 ' + strings(action.name).slice(0, 120) : '读取文件';
    if (action?.type === 'listFiles') return '列出文件';
    if (action?.type === 'search') return '搜索内容';
  }
  return labels[item.type];
}

function collaborationDetails(item: any) {
  if (item.type === 'subAgentActivity') return strings(
    typeof item.agentPath === 'string' ? '代理 ' + item.agentPath : '', agentStatus[item.kind], item.model, item.reasoningEffort);
  if (item.type !== 'collabAgentToolCall') return '';
  const recipients = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.slice(0, 32) : [];
  const statuses = recipients.map((id: string) => {
    const state = item.agentsStates?.[id];
    return strings(id, agentStatus[state?.status], state?.message);
  });
  return strings(collaboration[item.tool], item.prompt, item.model, item.reasoningEffort, ...statuses);
}

export function isNativeImageGeneration(item: any) {
  return Boolean(item && (item.type === 'ImageGeneration' || item.type === 'imageGeneration' ||
    (item.type === 'Extension' || item.type === 'extension') && item.kind === 'image_gen.generation'));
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
  const rawItem = params.item;
  const item = isNativeImageGeneration(rawItem)
    ? { ...rawItem, type: 'imageGeneration', savedPath: rawItem.savedPath ?? rawItem.saved_path } : rawItem;
  function removeEmptyReasoning(id: string) {
    const index = progress.findIndex(row => row.id === id && row.label === '正在处理' && !row.text);
    if (index >= 0) progress.splice(index, 1);
  }
  if (method === 'item/completed' && item?.type === 'reasoning' && typeof item.id === 'string' && Array.isArray(item.summary)) {
    const text = strings(...item.summary.slice(0, 24));
    if (text) {
      removeEmptyReasoning(item.id);
      const summary = step(item.id + ':summary:0', '思考摘要');
      summary.text = text;
      summary.done = true;
      for (const row of progress) if (row.id.startsWith(item.id + ':summary:')) row.done = true;
      return { label: '思考摘要', running: false };
    }
  }
  if ((method === 'item/started' || method === 'item/completed') &&
    typeof item?.id === 'string' && Object.hasOwn(labels, item.type)) {
    const done = method === 'item/completed';
    const title = displayTitle(item, done);
    const row = step(item.id, title);
    row.label = title;
    row.done = done;
    if (item.type === 'subAgentActivity' && typeof item.agentThreadId === 'string') {
      row.agent = { id: item.agentThreadId, name: strings(item.agentPath), state: agentStatus[item.kind] || '状态更新' };
    }
    if (item.type === 'collabAgentToolCall' && Array.isArray(item.receiverThreadIds)) {
      row.agents = item.receiverThreadIds.filter((id: unknown) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)).slice(0, 32)
        .map((id: string) => ({ id, name: '', state: agentStatus[item.agentsStates?.[id]?.status] || collaboration[item.tool] || '协作操作' }));
    }
    if (item.type === 'imageGeneration') {
      row.imageState = !row.done ? 'running' : item.failure || item.status === 'failed' ? 'failed' : 'completed';
      if (row.imageState === 'completed' && typeof item.savedPath === 'string') row.image = item.savedPath;
      if (row.imageState === 'failed') row.text = strings(item.failure?.message, item.error?.message);
      return { label: row.label, running: !row.done };
    }
    row.status = strings(item.status, item.success === false ? '运行失败' : '',
      Number.isInteger(item.exitCode) ? '退出码 ' + item.exitCode : '');
    const text = strings(item.command, item.cwd, item.query, item.text, item.review,
      item.type === 'imageView' ? item.path : undefined, collaborationDetails(item),
      [item.server, item.namespace, item.tool].filter(part => typeof part === 'string').join('/'), fileChanges(item.changes),
      ...(item.type === 'hookPrompt' && Array.isArray(item.fragments) ? item.fragments.slice(0, 24).map((fragment: any) => fragment?.text) : []));
    if (text) row.text = text;
    if (item.type === 'imageView' && typeof item.path === 'string') row.image = item.path;
    const output = strings(item.aggregatedOutput, outputText(item.result?.content, 'text'),
      outputText(item.contentItems, 'inputText'), item.output, outputText(item.output, 'input_text'), item.error?.message);
    if (output) row.output = output;
    return { label: row.label, running: !row.done };
  }
  const { itemId, delta } = params;
  const textDelta = method === 'item/mcpToolCall/progress' ? params.message : delta;
  if (typeof itemId === 'string' && typeof textDelta === 'string' && Object.hasOwn(deltaLabels, method)) {
    const isSummary = method === 'item/reasoning/summaryTextDelta';
    const isOutput = method.endsWith('/outputDelta') || method === 'item/mcpToolCall/progress';
    if (isSummary) removeEmptyReasoning(itemId);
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
    row.text = strings(params.run.eventName, params.run.handlerType, params.run.statusMessage);
    if (Array.isArray(params.run.entries)) row.output = strings(...params.run.entries.slice(0, 24).map((entry: any) => entry?.text));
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
    tool: type === 'collabAgentToolCall' && typeof raw.tool === 'string' ? raw.tool.replace(/_([a-z])/g, (_: string, letter: string) => letter.toUpperCase()) : raw.tool,
    agentThreadId: raw.agentThreadId ?? raw.agent_thread_id, agentPath: raw.agentPath ?? raw.agent_path,
    receiverThreadIds: raw.receiverThreadIds ?? raw.receiver_thread_ids, agentsStates: raw.agentsStates ?? raw.agents_states,
    contentItems: raw.contentItems ?? raw.content_items, reasoningEffort: raw.reasoningEffort ?? raw.reasoning_effort,
    commandActions: raw.commandActions ?? raw.command_actions,
    exitCode: raw.exitCode ?? raw.exit_code, command: Array.isArray(raw.command) ? raw.command.map((arg: unknown) => JSON.stringify(arg)).join(' ') : raw.command,
    changes: raw.changes && !Array.isArray(raw.changes) ? Object.entries(raw.changes).map(([file, value]) => {
      const change = value as any;
      return { path: file, kind: { type: change?.type }, diff: change?.unified_diff ?? change?.diff ?? change?.content };
    }) : raw.changes };
  const progress: Progress[] = [];
  applyProgress(progress, 'item/completed', { item });
  return progress[0];
}
