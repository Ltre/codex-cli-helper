import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdir, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { Codex, CodexRpcError, cliError, quotaView, type ServerRequest } from './codex.js';
import { AppError, requireValue, type WorkerConfig } from './common.js';
import { Rollouts } from './rollouts.js';
import { Approvals } from './approvals.js';
type Thread = { id: string; nativeId: string; title: string; modified: string; pinned: boolean; pendingFirstTurn?: number | null };
type Progress = { id: string; label: string; text?: string; done?: boolean };
type Live = { busy: boolean; text: string; userText: string; status: string; revision: number; progress: Progress[]; error?: string; turnId?: string };
const itemLabels: Record<string, string> = {
  commandExecution: '终端命令', fileChange: '文件变更', mcpToolCall: '工具调用',
  webSearch: '网页搜索', imageGeneration: '生成图片', contextCompaction: '整理会话上下文',
};
export class Conversations {
  private db: DatabaseSync;
  private jobs = new Map<string, { owner: string; live: Live; cli: Codex; timer: NodeJS.Timeout; approvals: Approvals; listeners: Set<() => void> }>();
  private index = new Map<string, Thread>();
  private deleting = new Set<string>();
  private revision = 0;
  constructor(private config: WorkerConfig, private rollouts: Rollouts, private open = (cwd: string) => new Codex(config.homeDir, cwd)) {
    this.db = new DatabaseSync(path.join(config.stateDir, 'conversations.sqlite'));
    this.db.exec('CREATE TABLE IF NOT EXISTS web_threads(id TEXT PRIMARY KEY,native_id TEXT UNIQUE NOT NULL,title TEXT NOT NULL,modified TEXT NOT NULL,pinned INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS pins(id TEXT PRIMARY KEY,pinned INTEGER NOT NULL);');
    const columns = this.db.prepare('PRAGMA table_info(web_threads)').all();
    if (!columns.some(column => column.name === 'pending_first_turn')) this.db.exec('ALTER TABLE web_threads ADD COLUMN pending_first_turn INTEGER');
    this.db.exec('CREATE TABLE IF NOT EXISTS web_model_preferences(id TEXT PRIMARY KEY, model TEXT NOT NULL, effort TEXT)');
    this.db.exec('CREATE TABLE IF NOT EXISTS hidden_threads(id TEXT PRIMARY KEY, native_id TEXT)');
  }
  async list() {
    const rows: any[] = await this.rollouts.list(), saved = this.db.prepare('SELECT * FROM web_threads').all() as any[];
    for (const row of rows) {
      const stored = saved.find(s => s.native_id === row.nativeId);
      if (stored) Object.assign(row, { id: stored.id, title: stored.title, rolloutId: row.id });
    }
    for (const s of saved) if (!rows.some(r => r.nativeId === s.native_id)) rows.push({ id: s.id, nativeId: s.native_id, title: s.title, modified: s.modified, webOnly: true, pendingFirstTurn: s.pending_first_turn });
    const hidden = this.db.prepare('SELECT id,native_id FROM hidden_threads').all();
    const hiddenIds = new Set(hidden.map(row => row.id)), hiddenNative = new Set(hidden.map(row => row.native_id).filter(Boolean));
    const visible = rows.filter(row => !hiddenIds.has(row.id) && !hiddenNative.has(row.nativeId));
    for (const r of visible) r.pinned = !!(this.db.prepare('SELECT pinned FROM pins WHERE id=?').get(r.id) as any)?.pinned;
    this.index = new Map(visible.map(r => [r.id, r]));
    return visible.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.modified.localeCompare(a.modified));
  }
  private async thread(id: string) { await this.list(); const t = this.index.get(id); requireValue(t, '会话不存在', 404); return t as Thread & { rolloutId?: string; webOnly?: boolean }; }
  private async cwd() {
    const dir = path.join(this.config.homeDir, 'mydir/codex/workspace'); await mkdir(dir, { recursive: true, mode: 0o700 });
    const s = await lstat(dir), real = await realpath(dir);
    requireValue(s.isDirectory() && !s.isSymbolicLink() && real.startsWith(await realpath(this.config.homeDir) + path.sep), '客户工作目录越界', 403); return real;
  }
  async events(id: string, cursor: number) { const t = await this.thread(id); return t.webOnly ? { events: [], cursor: 0, generation: 'pending' } : this.rollouts.events(t.rolloutId || id, cursor); }
  async pin(id: string, pinned: boolean) { await this.thread(id); this.db.prepare('INSERT INTO pins VALUES(?,?) ON CONFLICT(id) DO UPDATE SET pinned=excluded.pinned').run(id, pinned ? 1 : 0); return { ok: true }; }
  private modelPreference(id: string) {
    return this.db.prepare('SELECT model,effort FROM web_model_preferences WHERE id=?').get(id) as { model: string; effort: string | null } | undefined;
  }
  async getPreferences(id: string) { await this.thread(id); return this.modelPreference(id) ?? {}; }
  async savePreferences(id: string, body: any) {
    await this.thread(id);
    requireValue(typeof body?.model === 'string' && /^[a-zA-Z0-9_.:/-]{1,128}$/.test(body.model), '模型标识无效');
    requireValue(body.effort === undefined || typeof body.effort === 'string' && /^[a-z]{1,20}$/.test(body.effort), '推理强度无效');
    this.db.prepare('INSERT INTO web_model_preferences(id,model,effort) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET model=excluded.model,effort=excluded.effort').run(id, body.model, body.effort ?? null);
    return this.modelPreference(id);
  }
  private async startThread(cli: Codex, cwd: string) {
    const r = await cli.request('thread/start', { cwd, approvalPolicy: 'on-request', sandbox: 'danger-full-access' });
    const nativeId = r.thread?.id;
    requireValue(typeof nativeId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(nativeId), 'CLI返回无效会话ID', 502);
    return nativeId as string;
  }
  async create() {
    const cwd = await this.cwd(), cli = this.open(cwd);
    try {
      await cli.ready;
      const nativeId = await this.startThread(cli, cwd);
      const id = createHash('sha256').update('web:' + nativeId).digest('hex');
      this.db.prepare('INSERT INTO web_threads(id,native_id,title,modified,pending_first_turn) VALUES(?,?,?,?,1)').run(id, nativeId, '新会话', new Date().toISOString());
      return { id };
    } catch (error) { throw cliError(error); } finally { cli.close(); }
  }
  private removeIndex(id: string) {
    for (const table of ['web_threads', 'pins', 'web_model_preferences']) this.db.prepare(`DELETE FROM ${table} WHERE id=?`).run(id);
    const job = this.jobs.get(id);
    if (job) { clearTimeout(job.timer); this.jobs.delete(id); }
    this.index.delete(id);
  }
  async hide(id: string) {
    const t = await this.thread(id);
    requireValue(!this.deleting.has(id), '会话正在删除', 409);
    requireValue(!this.jobs.get(id)?.live.busy, '会话仍在处理中，请先停止', 409);
    this.db.prepare('INSERT OR IGNORE INTO hidden_threads(id,native_id) VALUES(?,?)').run(t.id, t.nativeId || null);
    return { ok: true };
  }
  async remove(id: string) {
    const t = await this.thread(id);
    requireValue(!this.deleting.has(id), '会话正在删除', 409);
    requireValue(!this.jobs.get(id)?.live.busy, '会话仍在处理中，请先停止', 409);
    requireValue(t.nativeId, '旧会话缺少原生 ID。可以从 Web 列表移除，原始记录会保留。', 409);
    this.deleting.add(id);
    let cli: Codex | undefined;
    try {
      cli = this.open(await this.cwd());
      await cli.ready;
      try { await cli.request('thread/delete', { threadId: t.nativeId }); }
      catch (error) {
        const missing = error instanceof Error && [
          'no rollout found for thread id ' + t.nativeId,
          'thread not found: ' + t.nativeId,
        ].includes(error.message);
        if (!missing) throw error;
        requireValue(t.webOnly, '当前 Codex 找不到这条历史会话的原始记录，可以从 Web 列表移除。', 409);
      }
      this.removeIndex(id);
      return { ok: true };
    } catch (error) {
      const translated = cliError(error);
      if (error instanceof CodexRpcError && error.code === -32601 || translated.statusCode === 501) {
        throw new AppError(501, '当前 Codex 版本不支持永久删除。可以从 Web 列表移除，原始记录会保留。');
      }
      if (translated.statusCode === 502) throw new AppError(502, 'Codex 没有确认永久删除，会话已保留。可以重试或从 Web 列表移除。');
      throw translated;
    } finally { cli?.close(); this.deleting.delete(id); }
  }
  async models() {
    const cli = this.open(await this.cwd());
    try {
      await cli.ready; const result = [], cursors = new Set<string>(); let cursor: string | undefined;
      do {
        const page = await cli.request('model/list', { includeHidden: false, limit: 50, ...(cursor ? { cursor } : {}) }); requireValue(Array.isArray(page.data), '模型列表无效', 502);
        for (const m of page.data) if (!m.hidden && typeof m.model === 'string') result.push({ model: m.model, label: m.displayName || m.model, efforts: (m.supportedReasoningEfforts || []).map((e: any) => e.reasoningEffort), defaultEffort: m.defaultReasoningEffort });
        cursor = page.nextCursor; requireValue(!cursor || typeof cursor === 'string' && !cursors.has(cursor) && cursors.size < 20, '模型分页无效', 502); if (cursor) cursors.add(cursor);
      } while (cursor); return { models: result };
    } catch (error) { throw cliError(error); } finally { cli.close(); }
  }
  async quota() { const cli = this.open(await this.cwd()); try { await cli.ready; return quotaView(await cli.request('account/rateLimits/read')); } catch (error) { throw cliError(error); } finally { cli.close(); } }
  live(id: string, owner = '') {
    const job = this.jobs.get(id);
    return job?.owner === owner ? { ...job.live, approvals: job.live.busy ? job.approvals.views() : [] }
      : { busy: false, text: '', userText: '', status: '', approvals: [], progress: [], revision: 0 };
  }
  async waitLive(id: string, owner: string, revision: number, signal: AbortSignal) {
    const job = this.jobs.get(id);
    if (job?.owner === owner && job.live.busy && job.live.revision === revision && !signal.aborted && job.listeners.size < 16) {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); job.listeners.delete(done); resolve(); };
        const timer = setTimeout(done, 3000);
        signal.addEventListener('abort', done, { once: true });
        job.listeners.add(done);
      });
    }
    return this.live(id, owner);
  }
  private update(job: { live: Live; listeners: Set<() => void> }) {
    job.live.revision = ++this.revision;
    for (const wake of job.listeners) wake();
  }
  answerApproval(id: string, body: any, owner = '') {
    const job = this.jobs.get(id);
    requireValue(job?.live.busy && job.owner === owner, '审批已处理或已过期', 409);
    const answer = job.approvals.answer(body?.id, body?.decision);
    job.cli.resolveServerRequest(answer.id, answer.result);
    this.update(job);
    return { ok: true };
  }
  async send(id: string, body: any, images: string[], owner = '') {
    const t = await this.thread(id); requireValue(t.nativeId, '此会话尚未识别原生ID，不能发送', 409);
    requireValue(typeof body?.text === 'string' && body.text.length <= 32_000 && (body.text.trim() || images.length), '请输入消息或选择图片');
    requireValue(!this.jobs.get(id)?.live.busy, '该会话正在回复，请稍后或停止后再发送', 409);
    const preference = this.modelPreference(id), modelId = preference?.model ?? body.model;
    const effort = preference ? preference.effort ?? undefined : body.effort;
    const catalog = await this.models(), model = catalog.models.find(m => m.model === modelId);
    requireValue(modelId === undefined || model, '所选模型不可用，请重新选择模型');
    requireValue(effort === undefined || model?.efforts.includes(effort), '所选模型不支持该推理强度');
    const cwd = await this.cwd();
    requireValue(!this.deleting.has(id) && this.index.has(id) &&
      !this.db.prepare('SELECT id FROM hidden_threads WHERE id=?').get(id), '会话已移除或正在删除', 409);
    requireValue(!this.jobs.get(id)?.live.busy, '该会话正在回复，请稍后或停止后再发送', 409);
    const cli = this.open(cwd);
    let nativeId = t.nativeId;
    const live: Live = { busy: true, text: '', userText: body.text, status: '正在连接Codex', revision: ++this.revision, progress: [] };
    const previous = this.jobs.get(id); if (previous) clearTimeout(previous.timer);
    const finish = (error?: string) => { if (!live.busy) return; live.busy = false; live.status = error ? '未完成' : '已完成'; live.error = error; clearTimeout(job.timer); this.update(job); cli.close(); };
    const job = { owner, live, cli, approvals: new Approvals(), listeners: new Set<() => void>(), timer: setTimeout(() => finish('本次处理超过30分钟，已关闭交互进程，请核对会话后继续'), 30 * 60_000) };
    this.jobs.set(id, job);
    cli.on('notification', ({ method, params: p }) => {
      if (!live.busy || p?.threadId !== nativeId || (live.turnId && p.turnId && p.turnId !== live.turnId)) return;
      if (method === 'serverRequest/resolved') job.approvals.resolved(p.requestId);
      else if (method === 'turn/started') { live.status = '正在处理'; live.turnId = p.turn?.id; }
      else if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
        live.status = '正在回复';
        live.text = (live.text + p.delta).slice(0, 512 * 1024);
      } else if (method === 'item/reasoning/summaryTextDelta' && typeof p.delta === 'string' && typeof p.itemId === 'string') {
        const id = p.itemId + ':' + (p.summaryIndex ?? 0);
        let step = live.progress.find(s => s.id === id);
        if (!step) { step = { id, label: '思考摘要', text: '' }; live.progress.push(step); }
        step.text = ((step.text || '') + p.delta).slice(0, 16 * 1024);
      } else if ((method === 'item/started' || method === 'item/completed') && typeof p.item?.id === 'string' && Object.hasOwn(itemLabels, p.item?.type)) {
        const done = method === 'item/completed';
        const step = live.progress.find(s => s.id === p.item.id);
        if (step) step.done = done;
        else live.progress.push({ id: p.item.id, label: itemLabels[p.item.type], done });
        live.status = done ? '正在处理' : '正在' + itemLabels[p.item.type];
      } else if (method === 'turn/completed') { finish(p.turn?.status === 'completed' ? undefined : 'Codex处理未完成，请检查客户会话或稍后重试'); return; }
      else return;
      if (live.progress.length > 64) live.progress.shift();
      this.update(job);
    });
    cli.on('serverRequest', (request: ServerRequest) => {
      const p = request.params;
      if (!live.busy || p?.threadId !== nativeId || (live.turnId && p.turnId !== live.turnId) || !job.approvals.add(request)) {
        cli.rejectServerRequest(request.id);
      } else this.update(job);
    });
    cli.once('disconnect', () => { if (live.busy) finish('Codex连接中断，请核对会话后重试'); });
    try {
      await cli.ready;
      const identity = await cli.request('account/read', { refreshToken: false });
      requireValue(identity.account || identity.requiresOpenaiAuth === false, '该运行环境没有可用的 Codex 登录状态，请在工作台登录', 409);
      try {
        await cli.request('thread/resume', { threadId: nativeId, cwd, excludeTurns: true, approvalPolicy: 'on-request', sandbox: 'danger-full-access' });
      } catch (error) {
        // The native rollout may not exist until the first turn. Only recover a Web draft with that exact response.
        const isDraft = t.webOnly && (t.pendingFirstTurn === 1 || (t.pendingFirstTurn == null && t.title === '新会话'));
        if (!isDraft || !(error instanceof Error) || error.message !== 'no rollout found for thread id ' + nativeId) throw error;
        nativeId = await this.startThread(cli, cwd);
        this.db.prepare('UPDATE web_threads SET native_id=?,pending_first_turn=1 WHERE id=?').run(nativeId, id);
      }
      const input: any[] = []; if (body.text) input.push({ type: 'text', text: body.text }); for (const image of images) input.push({ type: 'localImage', path: image });
      const result = await cli.request('turn/start', { threadId: nativeId, input, approvalPolicy: 'on-request', sandboxPolicy: { type: 'externalSandbox', networkAccess: 'enabled' }, ...(modelId ? { model: modelId } : {}), ...(effort ? { effort } : {}) });
      live.turnId = result.turn?.id || live.turnId;
      this.db.prepare('UPDATE web_threads SET title=CASE WHEN title=? THEN ? ELSE title END,modified=?,pending_first_turn=0 WHERE id=?').run('新会话', body.text.trim().slice(0, 70) || '图片会话', new Date().toISOString(), id);
      return { accepted: true };
    } catch (error) { finish(cliError(error).message); throw cliError(error); }
  }
  async stop(id: string, owner = '') { const job = this.jobs.get(id); if (job?.owner === owner && job.live.busy && job.live.turnId) await job.cli.request('turn/interrupt', { threadId: (await this.thread(id)).nativeId, turnId: job.live.turnId }); return { ok: true }; }
  close() { for (const { cli, timer } of this.jobs.values()) { clearTimeout(timer); cli.close(); } this.jobs.clear(); this.db.close(); }
}
