import { readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { FileGuard } from './guard.js';
import { requireValue } from './common.js';
const maxRecord = 16 * 1024 ** 2;
const pageBytes = 4 * 1024 ** 2;
// 适配器尚须目标CLI真实样本G0确认；只导出公开user/agent文本，绝不返回分析/认证事件。
export class Rollouts {
  private guard?: FileGuard;
  private files = new Map<string, string>();
  constructor(public root: string) {}
  async ready() {
    if (!this.guard) this.guard = await new FileGuard(this.root).init();
    return this.guard;
  }
  async list() {
    try { await this.ready(); } catch (error: any) { if (error.code === 'ENOENT') return []; throw error; }
    const found: { id: string; file: string; modified: string; size: number }[] = [];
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
            found.push({ id, file: child, modified: s.mtime.toISOString(), size: s.size });
          }
          if (found.length >= 2000) break;
        }
      }, true);
    };
    await walk('', 0);
    found.sort((a, b) => b.modified.localeCompare(a.modified));
    this.files = new Map(found.map(s => [s.id, s.file]));
    return Promise.all(found.slice(0, 500).map(async ({ id, modified, size, file }) => {
      let nativeId: string | undefined;
      const handle = await this.guard!.read(file);
      try {
        const buffer = Buffer.alloc(32 * 1024), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        for (const line of buffer.subarray(0, bytesRead).toString('utf8').split('\n').slice(0, 4)) {
          try { const meta = JSON.parse(line); if (meta.type === 'session_meta' && typeof meta.payload?.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(meta.payload.id)) nativeId = meta.payload.id; } catch { /* no raw metadata leaves the adapter */ }
        }
      } finally { await handle.close(); }
      return { id, modified, size, title: path.basename(file), nativeId };
    }));
  }
  async events(id: string, cursor = 0) {
    requireValue(/^[a-f0-9]{64}$/.test(id) && Number.isSafeInteger(cursor) && cursor >= 0, '会话或游标无效');
    if (!this.files.has(id)) await this.list();
    const relative = this.files.get(id); requireValue(relative, '会话不存在', 404);
    const handle = await (await this.ready()).read(relative);
    try {
      const stat = await handle.stat();
      const generation = stat.dev + ':' + stat.ino;
      if (cursor > stat.size) cursor = 0;
      const events: { id: string; role: string; text: string; time?: string }[] = [];
      let offset = cursor, consumed = cursor, skipped = 0;
      let fragments: Buffer[] = [], length = 0, discarding = false;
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
              if (row.type === 'event_msg' && p && ['user_message', 'agent_message'].includes(p.type) && typeof p.message === 'string') {
                events.push({ id: id + ':' + generation + ':' + at, role: p.type === 'user_message' ? 'user' : 'assistant', text: p.message, time: typeof row.timestamp === 'string' ? row.timestamp : undefined });
              }
            } catch { /* 忽略无效记录，不返回原始 JSON。 */ }
          }
          discarding = false;
          if (consumed - cursor >= pageBytes) return { events, cursor: consumed, generation, more: consumed < stat.size, skipped };
        }
        offset += bytesRead;
      }
      return { events, cursor: consumed, generation, more: offset < stat.size, skipped };
    } finally { await handle.close(); }
  }
  async close() { await this.guard?.close(); }
}
