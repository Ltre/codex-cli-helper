import { readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { FileGuard } from './guard.js';
import { asyncPrompt, type InputPrompt } from './user-input.js';
import { AppError, requireValue } from './common.js';
import { completedProgress, isNativeImageGeneration, type Progress } from './turn-progress.js';
const maxRecord = 16 * 1024 ** 2;
const pageBytes = 4 * 1024 ** 2;
type Message = { prompt?: InputPrompt; id: string; role: 'user' | 'assistant' | 'operation'; text: string; time?: string; turnId?: string; itemId?: string; step?: Progress; images?: string[]; phase?: 'final_answer' };
export function assistantMarker(events: Message[]) {
  const latest = events.findLast(event => event.role === 'assistant' && event.text.trim());
  if (!latest) return '';
  return 'answer:' + createHash('sha256').update(latest.turnId ?? '').update('\0').update(latest.text).digest('hex');
}
export function contextUsagePercent(used: unknown, budget: unknown) {
  return typeof used === 'number' && typeof budget === 'number' && Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(budget) && budget > 0
    ? Math.min(100, Math.round(100 * used / budget)) : undefined;
}

function publicMessage(payload: any): Omit<Message, 'id' | 'time'> | undefined {
  const turnId = typeof payload?.turn_id === 'string' ? payload.turn_id : undefined;
  if (['user_message', 'agent_message'].includes(payload?.type) && typeof payload.message === 'string') {
    const role = payload.type === 'user_message' ? 'user' : 'assistant';
    const text = payload.message || (role === 'user' && (payload.images?.length || payload.local_images?.length) ? '［图片］' : '');
    const images = role === 'user' && Array.isArray(payload.local_images) ? payload.local_images.filter((image: unknown) => typeof image === 'string').slice(0, 8) : [];
    return { role, text, turnId, itemId: typeof payload.item_id === 'string' ? payload.item_id : undefined,
      ...(role === 'assistant' && payload.phase === 'final_answer' ? { phase: 'final_answer' as const } : {}), ...(images.length ? { images } : {}) };
  }
  if (payload?.type !== 'item_completed') return;
  const item = payload.item;
  if (!['UserMessage', 'AgentMessage'].includes(item?.type)) return;
  const content = Array.isArray(item.content) ? item.content : [];
  const role = item.type === 'UserMessage' ? 'user' : 'assistant';
  const textType = role === 'user' ? 'text' : 'Text';
  const text = content.filter((part: any) => (part?.type === textType || part?.type === 'text') && typeof part.text === 'string')
    .map((part: any) => part.text).join('');
  const hasImage = role === 'user' && content.some((part: any) => ['image', 'local_image'].includes(part?.type));
  const images = role === 'user' ? content.filter((part: any) => ['local_image', 'localImage'].includes(part?.type) && typeof part.path === 'string').map((part: any) => part.path).slice(0, 8) : [];
  const prompt = asyncPrompt(item);
  if (text || hasImage || images.length || prompt) return { role, text: text || (prompt ? '' : '［图片］'), ...(prompt && { prompt }), turnId, itemId: typeof item.id === 'string' ? item.id : undefined,
    ...(role === 'assistant' && item.phase === 'final_answer' ? { phase: 'final_answer' as const } : {}), ...(images.length ? { images } : {}) };
}

function operationLog(payload: any) {
  const item = payload?.type === 'item_completed' ? payload.item : undefined;
  if (item?.type === 'FileChange' && item.changes && typeof item.changes === 'object' && !Array.isArray(item.changes)) {
    return '文件变更\n' + Object.keys(item.changes).slice(0, 40).join('\n').slice(0, 4096);
  }
  if (item?.type !== 'CommandExecution' && payload?.type !== 'exec_command_end') return;
  const command = item ?? payload;
  if (!Array.isArray(command.command)) return;
  const args = command.command.filter((arg: unknown) => typeof arg === 'string').map((arg: string) => JSON.stringify(arg)).join(' ');
  const output = typeof command.aggregated_output === 'string' ? command.aggregated_output.slice(0, 16_384) : '';
  return [args.slice(0, 4096), Number.isInteger(command.exit_code) ? '退出码 ' + command.exit_code : '', output].filter(Boolean).join('\n');
}

function historyEvent(row: any, id: string, includeOperations: boolean): Message | undefined {
  const time = typeof row.timestamp === 'string' ? row.timestamp : undefined, p = row.payload;
  if (includeOperations && row?.type === 'response_item' && p?.type === 'reasoning' && Array.isArray(p.summary)) {
    const text = p.summary.slice(0, 24).filter((part: any) => part?.type === 'summary_text' && typeof part.text === 'string')
      .map((part: any) => part.text).join('\n').slice(0, 16_384);
    if (text) {
      const itemId = typeof p.id === 'string' ? p.id + ':summary:0' : id;
      return { id, role: 'operation', text: '', time, itemId, step: { id: itemId, label: '思考摘要', text, done: true } };
    }
  }
  if (row?.type !== 'event_msg') return;
  const message = publicMessage(p);
  if (message) return { id, ...message, time };
  const step = includeOperations ? completedProgress(p) : undefined;
  if (step) return { id, role: 'operation', text: '', time,
    turnId: typeof p.turn_id === 'string' ? p.turn_id : undefined, itemId: step.id || undefined, step };
}

export class Rollouts {
  private context = new Map<string, { version: string; percent?: number }>();
  private guard?: FileGuard;
  private files = new Map<string, string>();
  private listing?: ReturnType<Rollouts['scan']>;
  private metadata = new Map<string, { generation: string; nativeId: string;
    child: boolean; parentNativeId?: string; agentName?: string; created?: string }>();
  private latest = new Map<string, { revision: string; marker: string }>();
  constructor(public root: string) {}
  async ready() {
    if (!this.guard) this.guard = await new FileGuard(this.root).init();
    return this.guard;
  }
  async list() {
    this.listing ??= this.scan().finally(() => { this.listing = undefined; });
    return this.listing;
  }
  async filesForNative(ids: ReadonlySet<string>) {
    return (await this.list()).flatMap(row => {
      const relative = this.files.get(row.id);
      return relative && row.nativeId && ids.has(row.nativeId.toLowerCase()) ? [relative] : [];
    });
  }
  private async scan() {
    try { await this.ready(); } catch (error: any) { if (error.code === 'ENOENT') return []; throw error; }
    const found: { id: string; file: string; modified: string; size: number; generation: string }[] = [];
    const walk = async (relative: string, depth: number) => {
      if (depth > 8 || found.length >= 2000) return;
      await this.guard!.parent(relative, async directory => {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          if (entry.isSymbolicLink()) continue;
          const child = [relative, entry.name].filter(Boolean).join('/');
          if (entry.isDirectory()) await walk(child, depth + 1);
          else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
            const s = await lstat(path.join(directory, entry.name));
            const id = createHash('sha256').update(child).digest('hex');
            found.push({ id, file: child, modified: s.mtime.toISOString(), size: s.size, generation: s.dev + ':' + s.ino + ':' + s.birthtimeMs });
          }
          if (found.length >= 2000) break;
        }
      }, true);
    };
    await walk('', 0);
    found.sort((a, b) => b.modified.localeCompare(a.modified));
    this.files = new Map(found.map(s => [s.id, s.file]));
    for (const id of this.metadata.keys()) if (!this.files.has(id)) this.metadata.delete(id);
    for (const id of this.latest.keys()) if (!this.files.has(id)) this.latest.delete(id);
    return Promise.all(found.slice(0, 500).map(async ({ id, modified, size, file, generation }) => {
      const current = this.metadata.get(id);
      const base = { id, modified, size, generation, title: path.basename(file) };
      if (current?.generation === generation) return { ...base, ...current };
      let nativeId: string | undefined, parentNativeId: string | undefined, agentName: string | undefined, created: string | undefined, child = false;
      const handle = await this.guard!.read(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (!handle) return { ...base, nativeId, child, parentNativeId, agentName };
      try {
        const buffer = Buffer.alloc(32 * 1024), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        for (const line of buffer.subarray(0, bytesRead).toString('utf8').split('\n').slice(0, 4)) {
          try {
            const meta = JSON.parse(line);
            if (meta.type !== 'session_meta' || typeof meta.payload?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(meta.payload.id)) continue;
            nativeId = meta.payload.id;
            const time = Date.parse(meta.payload.timestamp ?? meta.timestamp);
            if (Number.isFinite(time)) created = new Date(time).toISOString();
            const source = meta.payload.source?.subagent ?? meta.payload.source?.subAgent;
            const spawn = source?.thread_spawn ?? source?.threadSpawn;
            const parent = spawn?.parent_thread_id ?? spawn?.parentThreadId;
            child = source !== undefined;
            if (typeof parent === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(parent) && parent !== nativeId) parentNativeId = parent;
            const name = spawn?.agent_nickname || meta.payload.agent_nickname || spawn?.agent_role || meta.payload.agent_role;
            if (typeof name === 'string') agentName = name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 96) || undefined;
            break;
          } catch { /* no raw metadata leaves the adapter */ }
        }
      } finally { await handle.close(); }
      const parsed = { generation, nativeId, child, parentNativeId, agentName, created };
      if (nativeId) this.metadata.set(id, { ...parsed, nativeId });
      return { ...base, ...parsed };
    }));
  }
  async latestPublic(id: string, revision: string) {
    const saved = this.latest.get(id);
    if (saved?.revision === revision) return saved.marker;
    const page = await this.recent(id, 25);
    const marker = assistantMarker(page.events);
    this.latest.set(id, { revision, marker });
    return marker;
  }
  async contextPercent(id: string) {
    if (!this.files.has(id)) await this.list();
    const relative = this.files.get(id);
    if (!relative) return undefined;
    const handle = await (await this.ready()).read(relative);
    try {
      const { size, ino, mtimeMs } = await handle.stat(), length = Math.min(size, pageBytes);
      const version = `${ino}:${size}:${mtimeMs}`, cached = this.context.get(id);
      if (cached?.version === version) return cached.percent;
      if (!length) return undefined;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, size - length);
      const rows = buffer.toString('utf8', 0, bytesRead).split('\n');
      if (size > length) rows.shift();
      let percent: number | undefined;
      for (const line of rows.reverse()) {
        if (!line.includes('token_count') && !line.includes('compacted')) continue;
        try {
          const row = JSON.parse(line);
          if (row.type === 'compacted' || row.type === 'event_msg' && row.payload?.type === 'context_compacted') break;
          const info = row.type === 'event_msg' && row.payload?.type === 'token_count' ? row.payload.info : undefined;
          const usage = contextUsagePercent(info?.last_token_usage?.total_tokens, info?.model_context_window);
          if (usage !== undefined) { percent = usage; break; }
        } catch { /* A trailing or partial record is not an estimate. */ }
      }
      if (this.context.size >= 256) this.context.delete(this.context.keys().next().value!);
      this.context.set(id, { version, percent });
      return percent;
    } finally { await handle.close(); }
  }
  async events(id: string, cursor = 0, expectedGeneration?: string, includeOperations = false) {
    const { log: _log, ...page } = await this.read(id, cursor, expectedGeneration, false, includeOperations);
    return page;
  }
  async turnOutcome(nativeId: string, turnId: string, rolloutId?: string) {
    const known = rolloutId && this.metadata.get(rolloutId)?.nativeId === nativeId ? rolloutId :
      [...this.metadata].find(([, meta]) => meta.nativeId === nativeId)?.[0];
    const id = known ?? (await this.list()).find(row => row.nativeId === nativeId)?.id;
    const relative = id && this.files.get(id);
    if (!relative) return;
    const handle = await (await this.ready()).read(relative);
    try {
      const { size, dev, ino, birthtimeMs } = await handle.stat();
      if (this.metadata.get(id)?.generation !== `${dev}:${ino}:${birthtimeMs}`) return;
      const tail = Buffer.alloc(Math.min(128 * 1024, size));
      const offset = size - tail.length;
      const { bytesRead } = await handle.read(tail, 0, tail.length, offset);
      const lines = tail.subarray(0, bytesRead).toString('utf8').split('\n');
      // Skip a partial line at either end of the snapshot.
      for (let i = lines.length - 2; i >= (offset ? 1 : 0); i--) {
        if (!lines[i].includes(turnId) || !/"(?:task_complete|turn_aborted)"/.test(lines[i])) continue;
        try {
          const row = JSON.parse(lines[i]);
          if (row.type !== 'event_msg' || row.payload?.turn_id !== turnId) continue;
          if (row.payload.type === 'task_complete') return 'completed';
          if (row.payload.type === 'turn_aborted') return 'interrupted';
        } catch { /* A damaged line does not establish a terminal state. */ }
      }
    } finally { await handle.close(); }
  }
  async recent(id: string, count: number, before?: number, expectedGeneration?: string, includeOperations = false, stopAtOperation = false) {
    requireValue(/^[a-f0-9]{64}$/.test(id) && Number.isInteger(count) && count >= 1 && count <= 25 &&
      (before === undefined || Number.isSafeInteger(before) && before >= 0), '历史分页位置无效');
    if (!this.files.has(id)) await this.list();
    const relative = this.files.get(id);
    requireValue(relative, '会话不存在', 404);
    const handle = await (await this.ready()).read(relative);
    try {
      const info = await handle.stat(), generation = info.dev + ':' + info.ino;
      if (before !== undefined && (expectedGeneration !== generation || before > info.size)) throw new AppError(409, '历史已更新，请重新打开会话', 'HISTORY_CHANGED');
      const end = before ?? info.size;
      let offset = end, cursor = 0, boundary = end, lineEnd = end, length = 0, messages = 0, firstLine = true, skipped = 0, resultBytes = 0;
      let fragments: Buffer[] = [];
      const events: Message[] = [], buffer = Buffer.alloc(64 * 1024);
      const addPart = (part: Buffer) => {
        length += part.length;
        if (length <= maxRecord) fragments.push(Buffer.from(part));
      };
      const line = (start: number) => {
        if (firstLine) { cursor = start; firstLine = false; }
        else if (length <= maxRecord) {
          try {
            const event = historyEvent(JSON.parse(Buffer.concat(fragments.reverse(), length).toString('utf8')),
              id + ':' + generation + ':' + start, includeOperations);
            if (event) {
              if (stopAtOperation || event.role !== 'operation') messages++;
              resultBytes += Buffer.byteLength(JSON.stringify(event));
              events.push(event);
            }
          } catch { /* Ignore invalid or incomplete JSONL records. */ }
        } else skipped++;
        fragments = []; length = 0;
        boundary = start;
      };
      blocks: while (offset > 0 && end - offset < maxRecord + pageBytes) {
        const size = Math.min(buffer.length, offset);
        offset -= size;
        const result = await handle.read(buffer, 0, size, offset);
        if (result.bytesRead !== size) throw new AppError(409, '历史已更新，请重新打开会话', 'HISTORY_CHANGED');
        let right = size;
        for (let i = size - 1; i >= 0; i--) {
          if (buffer[i] !== 10) continue;
          addPart(buffer.subarray(i + 1, right));
          line(offset + i + 1);
          lineEnd = offset + i;
          right = i;
          if (messages >= count || events.length >= 200 || resultBytes >= pageBytes || end - lineEnd >= maxRecord + pageBytes) break blocks;
        }
        addPart(buffer.subarray(0, right));
        if (offset === 0) line(0);
      }
      if (boundary === end && offset > 0) boundary = offset;
      return { events: events.reverse(), cursor, generation, reset: false, more: false, older: boundary > 0 ? boundary : null, skipped };
    } finally { await handle.close(); }
  }
  async log(id: string) {
    const page = await this.read(id, 0, undefined, true);
    return { text: page.log.join('\n\n'), truncated: page.truncated || !!page.skipped };
  }
  async generatedImage(reference: string, savedPath: string) {
    const match = /^([a-f0-9]{64}):(\d+):(\d+):(\d+)$/.exec(reference);
    if (!match) return;
    const [, id, device, inode, number] = match, start = Number(number);
    if (!Number.isSafeInteger(start) || !this.files.has(id)) return;
    const guard = await this.ready();
    const handle = await guard.read(this.files.get(id)!).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!handle) return;
    try {
      const info = await handle.stat();
      if (String(info.dev) !== device || String(info.ino) !== inode || start >= info.size) return;
      const block = Buffer.alloc(64 * 1024), fragments: Buffer[] = [];
      if (start && ((await handle.read(block, 0, 1, start - 1)).bytesRead !== 1 || block[0] !== 10)) return;
      for (let size = 0; size < maxRecord && start + size < info.size;) {
        const { bytesRead } = await handle.read(block, 0, Math.min(block.length, maxRecord - size), start + size);
        if (!bytesRead) return;
        const data = block.subarray(0, bytesRead), end = data.indexOf(10);
        fragments.push(Buffer.from(end < 0 ? data : data.subarray(0, end)));
        if (end >= 0) {
          let row;
          try { row = JSON.parse(Buffer.concat(fragments).toString('utf8')); } catch { return; }
          const event = row?.payload, item = event?.item;
          if (row?.type !== 'event_msg' || event?.type !== 'item_completed' || item?.status !== 'completed' || item.failure ||
              !isNativeImageGeneration(item) ||
              (item.savedPath ?? item.saved_path) !== savedPath || typeof item.result !== 'string') return;
          const value = item.result.replace(/^data:image\/(?:png|jpeg|webp|gif|avif|bmp);base64,/, '');
          if (!value || value.length % 4 || /[^a-zA-Z0-9+/=]/.test(value)) return;
          const image = Buffer.from(value, 'base64');
          if (image.toString('base64') === value) return image;
          return;
        }
        size += bytesRead;
      }
    } finally { await handle.close(); }
  }
  private async read(id: string, cursor: number, expectedGeneration?: string, forLog = false, includeOperations = false) {
    requireValue(/^[a-f0-9]{64}$/.test(id) && Number.isSafeInteger(cursor) && cursor >= 0, '会话或游标无效');
    if (!this.files.has(id)) await this.list();
    const relative = this.files.get(id); requireValue(relative, '会话不存在', 404);
    const handle = await (await this.ready()).read(relative);
    try {
      const stat = await handle.stat();
      const generation = stat.dev + ':' + stat.ino;
      const reset = cursor > stat.size || !!expectedGeneration && expectedGeneration !== generation;
      if (reset) cursor = 0;
      if (forLog) cursor = Math.max(0, stat.size - pageBytes);
      const truncated = forLog && cursor > 0;
      const events: Message[] = [], log: string[] = [];
      let offset = cursor, consumed = cursor, skipped = 0;
      let fragments: Buffer[] = [], length = 0, discarding = false;
      let omittedLog = false;
      if (cursor > 0) {
        const previous = Buffer.alloc(1);
        await handle.read(previous, 0, 1, cursor - 1);
        discarding = previous[0] !== 10;
      }
      const chunk = Buffer.alloc(64 * 1024);
      while (offset < stat.size && (offset - cursor < pageBytes || (length && !discarding))) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, stat.size - offset), offset);
        if (!bytesRead) break;
        for (let start = 0; start < bytesRead;) {
          const newline = chunk.subarray(start, bytesRead).indexOf(10);
          const end = newline === -1 ? bytesRead : start + newline;
          if (!discarding) {
            length += end - start;
            if (length > maxRecord) { fragments = []; length = 0; discarding = true; skipped++; }
            else fragments.push(Buffer.from(chunk.subarray(start, end)));
          }
          start = end + 1;
          if (newline === -1) {
            if (discarding) consumed = offset + end;
            break;
          }
          const at = consumed;
          consumed = offset + end + 1;
          if (!discarding) {
            const line = Buffer.concat(fragments, length);
            fragments = []; length = 0;
            try {
              const row = JSON.parse(line.toString('utf8')), p = row.payload;
              if (forLog && row.type === 'event_msg') {
                const time = typeof row.timestamp === 'string' ? row.timestamp : undefined;
                const operation = operationLog(p);
                if (operation) log.push([time, operation].filter(Boolean).join('\n'));
                if (log.length > 64) { log.shift(); omittedLog = true; }
              } else if (!forLog) {
                const event = historyEvent(row, id + ':' + generation + ':' + at, includeOperations);
                if (event) events.push(event);
              }
            } catch { /* 忽略无效记录，不返回原始 JSON。 */ }
          }
          discarding = false;
          if (consumed - cursor >= pageBytes) return { events, log, cursor: consumed, generation, reset, more: consumed < stat.size, skipped, truncated: truncated || omittedLog };
        }
        offset += bytesRead;
      }
      return { events, log, cursor: consumed, generation, reset, more: offset < stat.size, skipped, truncated: truncated || omittedLog };
    } finally { await handle.close(); }
  }
  async close() { await this.guard?.close(); }
}
