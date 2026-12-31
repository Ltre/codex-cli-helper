export type ConversationStep = { id: string; label: string; text?: string; output?: string; status?: string; done?: boolean; agent?: { id: string; name: string; state: string };
  agents?: { id: string; name: string; state: string }[];
  order?: number; image?: string; imageSource?: 'upload' | 'generated' | 'workspace'; imageState?: 'running' | 'completed' | 'failed'; imageHistory?: string };
export type MessageAttachment = { path: string; image: boolean };
export type RuleMessage = { messageId: string; originalPrompt: string; composedPrompt: string; changed: boolean;
  appliedRules: { filename: string; path: string; scope: 'user' | 'session' | 'both'; injectContent: boolean }[] };
export type ConversationMessage = { prompt?: InputPrompt; id: string; role: 'user' | 'assistant' | 'operation'; text: string;
  time?: string; turnId?: string; itemId?: string; phase?: 'final_answer'; step?: ConversationStep; attachments?: MessageAttachment[]; ruleMessage?: RuleMessage };
export type PreviewAttempt = { context: string; url: string; index: number; fallback: boolean;
  phase: 'request' | 'http' | 'response' | 'transfer' | 'decode' | 'ready'; status?: number; code?: string; history?: boolean };
export type InputPrompt = { id: string; blocking: boolean; native?: boolean; resolved?: boolean; questions: { id: string; header: string; question: string; isOther: boolean; isSecret: boolean;
  options: { label: string; description: string }[] }[] };

export type LiveTurn = {
  busy: boolean; userText: string; userItemId?: string; turnId?: string; status: string; revision: number; startedAt?: string;
  messages: { id: string; text: string; prompt?: InputPrompt; done: boolean; order?: number; phase?: 'final_answer' }[];
  progress: ConversationStep[];
  approvals: { id: string; title: string; details?: string; canAccept: boolean; canAcceptForSession?: boolean }[];
  questions?: InputPrompt[];
  error?: string;
  queued?: string[];
  queueEntries?: { id: string; text: string }[];
  attachments?: MessageAttachment[];
  ruleMessage?: RuleMessage;
  followups?: { id: string; text: string; order: number; attachments?: MessageAttachment[]; ruleMessage?: RuleMessage; awaitingNativeId?: true }[];
  nativeUserItems?: true;
  contextPercent?: number;
  contextCompacting?: boolean;
};

export function sessionTitlePreview(title: string) {
  const graphemes = Array.from(new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(title), entry => entry.segment);
  return graphemes.length > 17 ? graphemes.slice(0, 17).join('') + '...' : title;
}

function sameUserInput(display: Pick<ConversationMessage, 'text' | 'attachments'>, native: Pick<ConversationMessage, 'text' | 'attachments'>) {
  const images = (message: typeof display) => message.attachments?.filter(file => file.image).map(file => file.path) ?? [];
  const sent = images(display), saved = images(native);
  if (sent.length !== saved.length || sent.some((path, index) => path !== saved[index])) return false;
  if (display.text === native.text || !display.text && saved.length && native.text === '［图片］') return true;
  const header = display.text + '\n\n引用文件（按选择顺序）：\n';
  const files = display.attachments?.filter(file => !file.image) ?? [];
  if (!files.length || !native.text.startsWith(header)) return false;
  const lines = native.text.slice(header.length).split('\n');
  return lines.length === files.length && lines.every((line, index) => {
    try {
      const path: unknown = JSON.parse(line);
      return typeof path === 'string' && (path.endsWith('/' + files[index].path) || path.replaceAll('\\', '/').endsWith('/' + files[index].path));
    } catch { return false; }
  });
}

export function mergeTranscript(history: ConversationMessage[], turns: LiveTurn[]) {
  const rules = new Set<string>();
  const messages = history.filter(message => {
    if (!message.ruleMessage) return true;
    if (rules.has(message.ruleMessage.messageId)) return false;
    rules.add(message.ruleMessage.messageId);
    return true;
  });
  let position = 0;
  for (const [turnIndex, turn] of turns.entries()) {
    const followingTurns = new Set(turns.slice(turnIndex + 1).map(next => next.turnId).filter(Boolean));
    const turnKey = turn.turnId ?? turn.startedAt ?? 'pending';
    const first: ConversationMessage = { id: 'live:' + turnKey + ':user', role: 'user', itemId: turn.userItemId, text: turn.userText,
      attachments: turn.attachments, ruleMessage: turn.ruleMessage };
    let followups = turn.followups ?? [];
    if (!turn.nativeUserItems && turn.turnId && first.itemId && followups.length) {
      // Old snapshots sometimes stored the starter twice, under the receipt ID and the first native user ID.
      const storedUsers = history.filter(row => row.role === 'user' && row.turnId === turn.turnId && row.itemId);
      const nativeStarter = storedUsers[0];
      if (nativeStarter?.itemId === followups[0].id && !storedUsers.some(row => row.itemId === first.itemId) &&
          sameUserInput(first, followups[0])) {
        first.itemId = nativeStarter.itemId;
        followups = followups.slice(1);
      }
    }
    const body: (ConversationMessage & { order?: number })[] = [
      ...followups.map(item => ({ id: 'live:' + turnKey + ':' + item.id, role: 'user' as const,
        itemId: item.awaitingNativeId ? undefined : item.id, text: item.text,
        order: item.order, attachments: item.attachments, ruleMessage: item.ruleMessage })),
      ...turn.messages.map(item => ({ id: 'live:' + turnKey + ':' + item.id, role: 'assistant' as const, itemId: item.id, text: item.text, order: item.order, phase: item.phase, prompt: item.prompt })),
      ...turn.progress.map(step => ({ id: 'live:' + turnKey + ':op:' + step.id, role: 'operation' as const, itemId: step.id, text: '', step, order: step.order })),
    ];
    const items: ConversationMessage[] = [
      first,
      ...body.sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity)),
    ].map(item => ({ ...item, turnId: turn.turnId }));
    for (const item of items.filter(item => item.text || item.step || item.prompt || item.attachments?.length)) {
      const index = messages.findIndex((message, index) => {
        if (message.role !== item.role) return false;
        if (message.ruleMessage && item.ruleMessage) return message.ruleMessage.messageId === item.ruleMessage.messageId;
        if (message.turnId && turn.turnId && message.turnId !== turn.turnId) return false;
        if (message.itemId && item.itemId) return message.itemId === item.itemId;
        const sameText = item.role === 'user' ? sameUserInput(item, message) : message.text === item.text;
        return index >= position && item.role !== 'operation' && sameText && (message.turnId ? message.turnId === turn.turnId :
          !!message.time && !!turn.startedAt && Date.parse(message.time) >= Date.parse(turn.startedAt));
      });
      if (index >= 0) {
        const message = messages[index];
        const earlierInTurn = messages.findIndex((row, at) => at >= position && at < index && !!turn.turnId && row.turnId === turn.turnId);
        const insertAt = earlierInTurn >= 0 ? earlierInTurn : Math.min(index, position);
        const destination = index < position || earlierInTurn >= 0 ? insertAt : index;
        messages.splice(index, 1);
        const step = item.step && message.step?.imageHistory && item.step.image === message.step.image && item.step.imageSource === message.step.imageSource
          ? { ...item.step, imageHistory: message.step.imageHistory } : item.step ?? message.step;
        messages.splice(destination, 0, { ...message, turnId: message.turnId ?? turn.turnId, step, phase: item.phase ?? message.phase, prompt: item.prompt ?? message.prompt,
          ...(item.ruleMessage ? { ruleMessage: item.ruleMessage, text: item.text } : {}),
          ...(item.attachments?.length ? { attachments: item.attachments, text: item.text } : {}) });
        position = destination + 1;
      }
      else {
        const nextIndex = messages.findIndex((message, index) => index >= position && !!message.turnId &&
          (message.turnId === turn.turnId || followingTurns.has(message.turnId)));
        const insertAt = nextIndex >= 0 ? nextIndex : messages.length;
        messages.splice(insertAt, 0, item);
        position = insertAt + 1;
      }
    }
  }
  // A child/tool completion may reach the rollout after the final message for its parent turn.
  // Keep the native phase, and place each final reply after the other output of that same turn.
  const tails = new Map<string, number>();
  for (const [index, row] of messages.entries()) if (row.turnId) tails.set(row.turnId, index);
  const finalReplies = new Map<string, ConversationMessage[]>();
  for (const row of messages) if (row.turnId && row.phase === 'final_answer') {
    const group = finalReplies.get(row.turnId) ?? [];
    group.push(row); finalReplies.set(row.turnId, group);
  }
  return messages.flatMap((row, index) => [
    ...(row.turnId && row.phase === 'final_answer' ? [] : [row]),
    ...(row.turnId && tails.get(row.turnId) === index ? finalReplies.get(row.turnId) ?? [] : []),
  ]);
}

export function imagePreviewLink(path: string, source: 'upload' | 'generated' | 'workspace', environment: string, imageHistory?: string) {
  return '/api/files/preview?' + new URLSearchParams({ path, source, environment, ...(imageHistory ? { imageHistory } : {}) });
}

export function replyImages(rows: ConversationMessage[], activeTurn?: string) {
  const images = new Map<string, ConversationStep[]>(), replies = new Map<string, string>();
  for (const row of rows) {
    if (!row.turnId || row.turnId === activeTurn) continue;
    if (row.role === 'assistant') replies.set(row.turnId, row.id);
    if (row.step?.imageState === 'completed' && row.step.image && row.step.imageSource) {
      const group = images.get(row.turnId) ?? [];
      if (!group.some(step => step.image === row.step!.image && step.imageSource === row.step!.imageSource)) group.push(row.step);
      images.set(row.turnId, group);
    }
  }
  return new Map([...images].flatMap(([turn, steps]) => {
    const reply = replies.get(turn);
    return reply ? [[reply, steps] as const] : [];
  }));
}

export function uploadDownloadLink(href: string, root: string, environment: string) {
  let candidate: string;
  const apiLink = href.startsWith('/api/files/download?') || href.startsWith('api/files/download?');
  try {
    candidate = apiLink
      ? new URLSearchParams(href.slice(href.indexOf('?') + 1).split('#')[0]).get('path') ?? ''
      : decodeURIComponent(href.replace(/^(?:sandbox:|file:\/\/)(?=\/)/, ''));
  } catch { return; }

  const homeAlias = '~/mydir/codex/upload/';
  if (root && candidate.startsWith(root + '/')) candidate = candidate.slice(root.length + 1);
  else if (candidate.startsWith(homeAlias)) candidate = candidate.slice(homeAlias.length);
  else if (!apiLink) return;
  if (candidate.length > 2048 || /[\\\x00-\x1f\x7f]/.test(candidate) ||
    candidate.split('/').some(part => !part || part === '.' || part === '..')) return;
  return '/api/files/download?' + new URLSearchParams({ path: candidate, environment });
}

export function localReferenceLink(href: string, uploadRoot: string, environment: string, origin: string) {
  let candidate: string;
  try {
    const url = /^https?:\/\//i.test(href) ? new URL(href) : undefined;
    if (url && url.origin !== origin) return;
    candidate = decodeURIComponent(url ? url.pathname + url.hash : href.replace(/^(?:sandbox:|file:\/\/)(?=\/)/, ''));
  } catch { return; }
  const match = /(?::([1-9]\d*)(?::\d+)?|#L([1-9]\d*))$/.exec(candidate);
  const line = match?.[1] || match?.[2];
  const target = match ? candidate.slice(0, match.index) : candidate;
  const home = uploadRoot.endsWith('/mydir/codex/upload') ? uploadRoot.slice(0, -'/mydir/codex/upload'.length) : '';
  const roots = { workspace: [home && home + '/mydir/codex/workspace/', '~/mydir/codex/workspace/'],
    upload: [uploadRoot && uploadRoot + '/', '~/mydir/codex/upload/'], home: ['~/'] };
  for (const [source, prefixes] of Object.entries(roots)) {
    const prefix = prefixes.find(prefix => prefix && target.startsWith(prefix));
    if (!prefix) continue;
    const path = target.slice(prefix.length);
    if (path.length > 2048 || /[\\\x00-\x1f\x7f]/.test(path) || path.split('/').some(name => !name || name.startsWith('.'))) return;
    if ((source === 'upload' || source === 'workspace') && !line && /\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(path))
      return imagePreviewLink(path, source, environment);
    return '/api/files/reference?' + new URLSearchParams({ source, path, environment, ...(line ? { line } : {}) });
  }
}
