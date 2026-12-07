export type ConversationMessage = { id: string; role: 'user' | 'assistant'; text: string; time?: string; turnId?: string; itemId?: string };

export type LiveTurn = {
  busy: boolean; userText: string; userItemId?: string; turnId?: string; status: string; revision: number; startedAt?: string;
  messages: { id: string; text: string; done: boolean }[];
  progress: { id: string; label: string; text?: string; output?: string; status?: string; done?: boolean }[];
  approvals: { id: string; title: string; details?: string; canAccept: boolean }[];
  error?: string;
};

export function mergeTranscript(history: ConversationMessage[], turns: LiveTurn[]) {
  const messages = [...history];
  let position = 0;
  for (const [turnIndex, turn] of turns.entries()) {
    const followingTurns = new Set(turns.slice(turnIndex + 1).map(next => next.turnId).filter(Boolean));
    const items: ConversationMessage[] = [
      { id: 'live:' + turn.turnId + ':user', role: 'user', itemId: turn.userItemId, text: turn.userText },
      ...turn.messages.map(item => ({ id: 'live:' + turn.turnId + ':' + item.id, role: 'assistant' as const, itemId: item.id, text: item.text })),
    ];
    for (const item of items.filter(item => item.text)) {
      const index = messages.findIndex((message, index) => {
        if (index < position || message.role !== item.role) return false;
        if (message.turnId && turn.turnId && message.turnId !== turn.turnId) return false;
        if (message.itemId && item.itemId) return message.itemId === item.itemId;
        return message.text === item.text && (message.turnId ? message.turnId === turn.turnId :
          !!message.time && !!turn.startedAt && Date.parse(message.time) >= Date.parse(turn.startedAt));
      });
      if (index >= 0) position = index + 1;
      else {
        const nextIndex = messages.findIndex((message, index) => index >= position && !!message.turnId &&
          (message.turnId === turn.turnId || followingTurns.has(message.turnId)));
        const insertAt = nextIndex >= 0 ? nextIndex : messages.length;
        messages.splice(insertAt, 0, item);
        position = insertAt + 1;
      }
    }
  }
  return messages;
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
