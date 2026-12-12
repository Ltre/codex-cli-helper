import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { Codex, CodexRpcError, cliError, quotaView, type ServerRequest } from './codex.js';
import { AppError, requireValue, type WorkerConfig } from './common.js';
import { Rollouts } from './rollouts.js';
import { Approvals } from './approvals.js';
import { UserInputs } from './user-input.js';
import { applyProgress, type Progress } from './turn-progress.js';
import { composeRules, Rules, type AppliedRule, type RuleMessage, type RuleSnapshot } from './rules.js';
type Thread = { id: string; nativeId: string; title: string; modified: string; pinned: boolean; pendingFirstTurn?: number | null };
type Followup = { id: string; text: string; order: number; attachments?: MessageAttachment[]; ruleMessage?: RuleMessage; awaitingNativeId?: true };
type SteerReceipt = { text: string; images: string[]; row: Followup };
type Live = {
  busy: boolean; userText: string; userItemId?: string; status: string; revision: number; progress: Progress[];
  messages: { id: string; text: string; done: boolean; order: number }[]; error?: string; turnId?: string; startedAt?: string;
  attachments?: MessageAttachment[];
  ruleMessage?: RuleMessage;
  followups?: Followup[];
  nativeUserItems?: true;
};
type MessageAttachment = { path: string; image: boolean };
type QueuedMessage = { id: string; owner: string; body: { text: string; model?: string; effort?: string; policy?: string; messageText?: string; references?: string[]; fast?: boolean }; images: string[]; rules?: RuleSnapshot };
export class Conversations {
  private db: DatabaseSync;
  private jobs = new Map<string, { owner: string; policy: string; live: Live; cli: Codex; timer: NodeJS.Timeout; approvals: Approvals; questions: UserInputs; listeners: Set<() => void>; nextOrder: () => number; steers: Map<string, SteerReceipt> }>();
  activeClient() { return [...this.jobs.values()].find(job => job.live.busy && !job.cli.closed)?.cli; }
  private index = new Map<string, Thread>();
  private childThreads: Awaited<ReturnType<Rollouts['list']>> = [];
  private queued = new Map<string, QueuedMessage[]>();
  private draining = new Set<string>();
  private deleting = new Set<string>();
  private revision = 0;
  private slotLimit = 2;
  private accountChanging = false;
  private auxiliaryJobs = 0;
  constructor(private config: WorkerConfig, private rollouts: Rollouts, private open = (cwd: string) => new Codex(config.homeDir, cwd), private rules?: Rules) {
    this.db = new DatabaseSync(path.join(config.stateDir, 'conversations.sqlite'));
    this.db.exec('CREATE TABLE IF NOT EXISTS web_threads(id TEXT PRIMARY KEY,native_id TEXT UNIQUE NOT NULL,title TEXT NOT NULL,modified TEXT NOT NULL,pinned INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS pins(id TEXT PRIMARY KEY,pinned INTEGER NOT NULL);');
    const columns = this.db.prepare('PRAGMA table_info(web_threads)').all();
    if (!columns.some(column => column.name === 'pending_first_turn')) this.db.exec('ALTER TABLE web_threads ADD COLUMN pending_first_turn INTEGER');
    this.db.exec('CREATE TABLE IF NOT EXISTS web_model_preferences(id TEXT PRIMARY KEY, model TEXT NOT NULL, effort TEXT)');
    if (!this.db.prepare('PRAGMA table_info(web_model_preferences)').all().some(column => column.name === 'fast'))
      this.db.exec('ALTER TABLE web_model_preferences ADD COLUMN fast INTEGER NOT NULL DEFAULT 0');
    this.db.exec('CREATE TABLE IF NOT EXISTS hidden_threads(id TEXT PRIMARY KEY, native_id TEXT)');
    this.db.exec('CREATE TABLE IF NOT EXISTS web_turns(thread_id TEXT NOT NULL, owner TEXT NOT NULL, turn_id TEXT NOT NULL, started TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY(thread_id, owner, turn_id))');
    this.db.exec('CREATE TABLE IF NOT EXISTS web_thread_titles(id TEXT PRIMARY KEY, title TEXT NOT NULL)');
    this.db.exec(`CREATE TABLE IF NOT EXISTS web_rule_messages(
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, owner TEXT NOT NULL, turn_id TEXT, item_id TEXT,
      metadata TEXT NOT NULL, accepted INTEGER NOT NULL DEFAULT 0
    ); CREATE INDEX IF NOT EXISTS web_rule_messages_thread ON web_rule_messages(thread_id,owner,accepted);`);
  }
  setSlotLimit(limit: number) {
    requireValue(Number.isInteger(limit) && limit >= 1 && limit <= 16, '任务槽位无效');
    this.slotLimit = limit;
  }
  private checkCapacity() {
    requireValue(!this.accountChanging, '当前运行环境正在切换 Codex 账号，请稍后重试', 409);
    const active = [...this.jobs.values()].filter(job => job.live.busy).length + this.auxiliaryJobs;
    if (active >= this.slotLimit) throw new AppError(429, `当前运行环境的 ${this.slotLimit} 个任务槽位均在使用，请稍后重试`, 'TASK_SLOTS_FULL');
  }
  async runAuxiliary<T>(action: () => Promise<T>) {
    this.checkCapacity();
    this.auxiliaryJobs++;
    try { return await action(); }
    finally { this.auxiliaryJobs--; }
  }
  async logout<T>(action: () => Promise<T>) {
    requireValue(!this.accountChanging && !this.auxiliaryJobs && !this.draining.size &&
      ![...this.jobs.values()].some(job => job.live.busy) && ![...this.queued.values()].some(queue => queue.length),
      '请先等待当前运行环境的任务结束，并清除等待中的消息，再退出 Codex', 409);
    this.accountChanging = true;
    try { return await action(); }
    finally { this.accountChanging = false; }
  }
  async list() {
    const native = await this.rollouts.list(), saved = this.db.prepare('SELECT * FROM web_threads').all() as any[];
    this.childThreads = native.filter(row => row.child);
    const childIds = new Set(this.childThreads.map(row => row.nativeId));
    const rows: any[] = native.filter(row => !row.child).map(row => ({ ...row }));
    for (const row of rows) {
      const stored = saved.find(s => s.native_id === row.nativeId);
      if (stored) Object.assign(row, { id: stored.id, title: stored.title, rolloutId: row.id });
    }
    for (const s of saved) if (!childIds.has(s.native_id) && !rows.some(r => r.nativeId === s.native_id)) rows.push({ id: s.id, nativeId: s.native_id, title: s.title, modified: s.modified, webOnly: true, pendingFirstTurn: s.pending_first_turn });
    const hidden = this.db.prepare('SELECT id,native_id FROM hidden_threads').all();
    const hiddenIds = new Set(hidden.map(row => row.id)), hiddenNative = new Set(hidden.map(row => row.native_id).filter(Boolean));
    const visible = rows.filter(row => !hiddenIds.has(row.id) && !hiddenNative.has(row.nativeId));
    const titles = new Map(this.db.prepare('SELECT id,title FROM web_thread_titles').all().map(row => [row.id, row.title]));
    for (const r of visible) {
      r.pinned = !!(this.db.prepare('SELECT pinned FROM pins WHERE id=?').get(r.id) as any)?.pinned;
      r.title = titles.get(r.id) ?? r.title;
      r.busy = this.jobs.get(r.id)?.live.busy === true;
      r.hasSubagents = this.childThreads.some(child => child.parentNativeId === r.nativeId && !!r.nativeId);
    }
    this.index = new Map(visible.map(r => [r.id, r]));
    return visible.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.modified.localeCompare(a.modified));
  }
  private async thread(id: string) {
    await this.list();
    if (this.childThreads.some(row => row.id === id)) throw new AppError(409, '子代理会话仅供查看，请从所属主会话打开。', 'SUBAGENT_READ_ONLY');
    const t = this.index.get(id); requireValue(t, '会话不存在', 404);
    return t as Thread & { rolloutId?: string; webOnly?: boolean };
  }
  async subagents(id: string, childId?: string, before?: number, generation?: string) {
    const parent = await this.thread(id);
    const children = this.childThreads.filter(row => row.parentNativeId === parent.nativeId && !!parent.nativeId);
    if (childId !== undefined) {
      requireValue(children.some(row => row.id === childId), '未找到该会话的子代理', 404);
      const page = await this.rollouts.recent(childId, 25, before, generation, true);
      for (const event of page.events) if (event.step) this.scopeImage(event.step);
      return { messages: page.events.map(({ id, role, text, time, step, itemId, turnId }) => ({ id, role, text, time, step, itemId, turnId })), before: page.older, generation: page.generation };
    }
    return { children: await Promise.all(children.map(async row => ({
      id: row.id, nativeId: row.nativeId, title: row.agentName || '子代理 ' + row.id.slice(0, 6),
      marker: await this.rollouts.latestPublic(row.id, row.generation + ':' + row.size + ':' + row.modified),
    }))) };
  }
  async ruleSession(id: unknown) {
    if (id === undefined || id === '') return;
    requireValue(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id), '会话标识无效');
    await this.thread(id);
    return id;
  }
  private ruleMessage(id: string, owner: string, text: string, turnId?: string, itemId?: string, accept = false) {
    const messageId = /^【本系统附加规则】\n\[WEB_RULE_MESSAGE:([a-f0-9-]{36})\]\n/.exec(text)?.[1];
    if (!messageId) return;
    const row = this.db.prepare('SELECT metadata,turn_id,item_id,accepted FROM web_rule_messages WHERE id=? AND thread_id=? AND owner=?')
      .get(messageId, id, owner);
    if (!row || (!accept && !row.accepted) || (row.turn_id && turnId && row.turn_id !== turnId) ||
      (row.item_id && itemId && row.item_id !== itemId)) return;
    const data = JSON.parse(String(row.metadata)) as RuleMessage;
    if (data.composedPrompt !== text) return;
    if (accept) this.db.prepare('UPDATE web_rule_messages SET turn_id=COALESCE(?,turn_id),item_id=COALESCE(?,item_id),accepted=1 WHERE id=?')
      .run(turnId ?? null, itemId ?? null, messageId);
    return data;
  }
  lastAppliedRules(id: string, owner: string): AppliedRule[] {
    const prior = this.db.prepare('SELECT metadata FROM web_rule_messages WHERE thread_id=? AND owner=? AND accepted=1 ORDER BY rowid DESC LIMIT 1').get(id, owner);
    return prior ? (JSON.parse(String(prior.metadata)) as RuleMessage).appliedRules : [];
  }
  private compose(id: string, owner: string, body: any, snapshot?: RuleSnapshot) {
    if (!snapshot) return;
    return composeRules(snapshot, this.lastAppliedRules(id, owner), typeof body.messageText === 'string' ? body.messageText : body.text, body.text);
  }
  private saveRuleMessage(id: string, owner: string, metadata: RuleMessage | undefined, turnId?: string) {
    if (metadata) this.db.prepare('INSERT INTO web_rule_messages(id,thread_id,owner,turn_id,metadata) VALUES(?,?,?,?,?)')
      .run(metadata.messageId, id, owner, turnId ?? null, JSON.stringify(metadata));
  }
  private settleRule(metadata: RuleMessage | undefined, turnId?: string, accepted = true) {
    if (!metadata) return;
    if (accepted) this.db.prepare('UPDATE web_rule_messages SET turn_id=COALESCE(?,turn_id),accepted=1 WHERE id=?').run(turnId ?? null, metadata.messageId);
    else this.db.prepare('DELETE FROM web_rule_messages WHERE id=? AND accepted=0').run(metadata.messageId);
  }
  private async cwd() {
    const dir = path.join(this.config.homeDir, 'mydir/codex/workspace'); await mkdir(dir, { recursive: true, mode: 0o700 });
    const s = await lstat(dir), real = await realpath(dir);
    requireValue(s.isDirectory() && !s.isSymbolicLink() && real.startsWith(await realpath(this.config.homeDir) + path.sep), '客户工作目录越界', 403); return real;
  }
  private scopeImage(step: Progress) {
    const candidate = step.image;
    if (!candidate) return;
    delete step.image;
    const roots = { generated: path.join(this.config.homeDir, '.codex', 'generated_images'), upload: this.config.uploadDir } as const;
    for (const [source, root] of Object.entries(roots)) {
      if (!path.isAbsolute(candidate)) return;
      const relative = path.relative(root, candidate);
      if (!relative || path.isAbsolute(relative) || relative.split(path.sep).some(part => part === '..')) continue;
      step.image = relative.split(path.sep).join('/');
      step.imageSource = source as keyof typeof roots;
      return;
    }
  }
  private uploadAttachments(images: string[], references: string[] = []): MessageAttachment[] {
    return [...images.map(file => ({ file, image: true })), ...references.map(file => ({ file, image: false }))].flatMap(({ file, image }) => {
      if (!path.isAbsolute(file)) return [];
      const relative = path.relative(this.config.uploadDir, file).split(path.sep).join('/');
      if (!relative || path.isAbsolute(relative) || relative.split('/').includes('..')) return [];
      return [{ path: relative, image }];
    });
  }
  async events(id: string, cursor: number, generation?: string, timeline = false, owner = '', newest?: number, before?: number) {
    const t = await this.thread(id);
    const page = t.webOnly ? { events: [], cursor: 0, generation: 'pending', reset: false, older: null }
      : newest === undefined ? await this.rollouts.events(t.rolloutId || id, cursor, generation, timeline)
        : await this.rollouts.recent(t.rolloutId || id, newest, before, generation, timeline);
    const seen = new Set<string>();
    const publicEvents = page.events.flatMap(({ images, ...event }) => {
      const ruleMessage = event.role === 'user' ? this.ruleMessage(id, owner, event.text, event.turnId, event.itemId) : undefined;
      if (ruleMessage && seen.has(ruleMessage.messageId)) return [];
      if (ruleMessage) seen.add(ruleMessage.messageId);
      return [{ ...event, ...(ruleMessage ? { text: ruleMessage.originalPrompt, ruleMessage } : {}),
        ...(images?.length ? { attachments: this.uploadAttachments(images) } : {}) }];
    });
    if (!timeline) return { ...page, events: publicEvents };
    for (const event of publicEvents) if (event.step) this.scopeImage(event.step);
    if (before !== undefined || cursor && !page.reset) return { ...page, events: publicEvents };
    const snapshots = this.db.prepare('SELECT snapshot FROM web_turns WHERE thread_id=? AND owner=? ORDER BY started DESC LIMIT ?').all(id, owner, newest === undefined ? 32 : 6);
    return { ...page, events: publicEvents, turns: snapshots.reverse().map(row => ({ ...JSON.parse(String(row.snapshot)), approvals: [] })) };
  }
  async log(id: string) {
    const t = await this.thread(id);
    return t.webOnly ? { text: '', truncated: false } : this.rollouts.log(t.rolloutId || id);
  }
  async pin(id: string, pinned: boolean) { await this.thread(id); this.db.prepare('INSERT INTO pins VALUES(?,?) ON CONFLICT(id) DO UPDATE SET pinned=excluded.pinned').run(id, pinned ? 1 : 0); return { ok: true }; }
  async rename(id: string, value: unknown) {
    requireValue(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 120 && !/[\x00-\x1f\x7f]/.test(value), '标题需为 1～120 个字符');
    await this.thread(id);
    this.db.prepare('INSERT INTO web_thread_titles VALUES(?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title').run(id, value.trim());
    return { title: value.trim() };
  }
  private modelPreference(id: string) {
    return this.db.prepare('SELECT model,effort,fast FROM web_model_preferences WHERE id=?').get(id) as { model: string; effort: string | null; fast: number } | undefined;
  }
  async getPreferences(id: string) { await this.thread(id); return this.modelPreference(id) ?? {}; }
  async savePreferences(id: string, body: any) {
    await this.thread(id);
    requireValue(typeof body?.model === 'string' && (body.model === '' || /^[a-zA-Z0-9_.:/-]{1,128}$/.test(body.model)), '模型标识无效');
    requireValue(body.effort === undefined || typeof body.effort === 'string' && /^[a-z]{1,20}$/.test(body.effort), '推理强度无效');
    requireValue(body.fast === undefined || typeof body.fast === 'boolean', '加速设置无效');
    this.db.prepare('INSERT INTO web_model_preferences(id,model,effort,fast) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET model=excluded.model,effort=excluded.effort,fast=excluded.fast')
      .run(id, body.model, body.effort ?? null, body.fast === undefined ? this.modelPreference(id)?.fast ?? 0 : Number(body.fast));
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
    for (const table of ['web_threads', 'pins', 'web_model_preferences', 'web_thread_titles']) this.db.prepare(`DELETE FROM ${table} WHERE id=?`).run(id);
    this.db.prepare('DELETE FROM web_turns WHERE thread_id=?').run(id);
    this.db.prepare('DELETE FROM web_rule_messages WHERE thread_id=?').run(id);
    const job = this.jobs.get(id);
    if (job) { clearTimeout(job.timer); this.jobs.delete(id); }
    this.index.delete(id);
    this.queued.delete(id);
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
      const removedConfig = await this.rules?.deleteSession(id).then(() => true, () => false);
      return { ok: true, ...(removedConfig === false ? { warning: '会话已删除，规则配置未能清理，请核对规则目录。' } : {}) };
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
  async consumeResetCard(body: any) {
    requireValue(typeof body?.creditId === 'string' && body.creditId.length > 0 && body.creditId.length <= 256 &&
      typeof body?.idempotencyKey === 'string' && /^[a-f0-9-]{36}$/.test(body.idempotencyKey), '重置卡请求无效');
    const cli = this.open(await this.cwd());
    try {
      await cli.ready;
      const { outcome } = await cli.request('account/rateLimitResetCredit/consume', { creditId: body.creditId, idempotencyKey: body.idempotencyKey });
      requireValue(['reset', 'alreadyRedeemed', 'nothingToReset', 'noCredit'].includes(outcome), '未能确认重置卡结果', 502);
      return { outcome };
    } catch (error) { throw cliError(error); } finally { cli.close(); }
  }
  live(id: string, owner = '') {
    const job = this.jobs.get(id);
    const queue = this.queued.get(id)?.filter(entry => entry.owner === owner) ?? [];
    return job?.owner === owner
      ? { ...job.live, text: job.live.messages.at(-1)?.text ?? '', approvals: job.live.busy ? job.approvals.views() : [],
          questions: job.live.busy ? job.questions.views() : [],
          queued: queue.map(entry => entry.body.messageText || entry.body.text || '［图片］'),
          queueEntries: queue.map(entry => ({ id: entry.id, text: entry.body.messageText || entry.body.text || '［图片］' })) }
      : { busy: false, text: '', userText: '', status: '', approvals: [], progress: [], messages: [], revision: 0 };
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
  answerQuestion(id: string, body: any, owner = '') {
    const job = this.jobs.get(id);
    requireValue(job?.live.busy && job.owner === owner, '问题已回答或不再有效', 409);
    const answer = job.questions.answer(body?.id, body?.values);
    job.cli.resolveServerRequest(answer.id, { answers: answer.answers });
    this.update(job);
    return { ok: true };
  }
  async send(id: string, body: any, images: string[], owner = '', snapshot?: RuleSnapshot) {
    requireValue(!this.accountChanging, '当前运行环境正在切换 Codex 账号，请稍后重试', 409);
    const t = await this.thread(id); requireValue(t.nativeId, '此会话尚未识别原生ID，不能发送', 409);
    requireValue(typeof body?.text === 'string' && body.text.length <= 32_000 && (body.text.trim() || images.length), '请输入消息或选择图片');
    requireValue(body.mode === undefined || body.mode === 'queue' || body.mode === 'steer', '消息发送方式无效');
    const policy = body.policy ?? 'request';
    requireValue(body.fast === undefined || typeof body.fast === 'boolean', '推理速度无效');
    requireValue(['request', 'auto', 'readonly'].includes(policy), '审批策略无效');
    const prepared = snapshot ?? await this.rules?.snapshot(id);
    const inputs = (metadata?: RuleMessage) => [
      ...(metadata || body.text ? [{ type: 'text', text: metadata?.composedPrompt ?? body.text }] : []),
      ...images.map(image => ({ type: 'localImage', path: image })),
    ];
    const userText = body.messageText ?? body.text;
    const running = this.jobs.get(id);
    if (body.mode === 'steer') {
      requireValue(running?.live.busy && running.owner === owner && running.live.turnId && running.live.turnId === body.expectedTurnId,
        '当前回合已变化，可以改为排队或重新发送', 409);
      requireValue(body.policy === undefined || running.policy === policy, '插队沿用当前回合的审批策略；要使用新策略，请排队发送', 409);
      if (prepared?.length) await this.rules?.verify(prepared);
      requireValue(running.live.busy && running.live.turnId === body.expectedTurnId && !this.accountChanging, '当前回合已变化，请重新发送', 409);
      const turnId = running.live.turnId;
      const metadata = this.compose(id, owner, body, prepared);
      const messageId = metadata?.messageId ?? randomUUID();
      const row: Followup = { id: messageId, text: userText, attachments: this.uploadAttachments(images, body.references),
        order: 0, awaitingNativeId: true, ...(metadata && { ruleMessage: metadata }) };
      running.steers.set(messageId, { text: metadata?.composedPrompt ?? body.text, images, row });
      this.saveRuleMessage(id, owner, metadata, turnId);
      try {
        await running.cli.request('turn/steer', { threadId: t.nativeId, expectedTurnId: turnId, input: inputs(metadata), clientUserMessageId: messageId });
      } catch (error) { running.steers.delete(messageId); this.settleRule(metadata, undefined, false); throw cliError(error); }
      this.settleRule(metadata, turnId);
      if (!row.order) {
        row.order = running.nextOrder();
        (running.live.followups ??= []).push(row);
      }
      this.update(running);
      return { accepted: true, steered: true, state: this.live(id, owner) };
    }
    if (body.mode === 'queue' && running?.live.busy) {
      requireValue(running.owner === owner, '该会话正在由其它连接处理', 409);
      const pending = this.queued.get(id) ?? [];
      requireValue(pending.length < 8, '最多可以排队 8 条消息', 409);
      pending.push({ id: randomUUID(), owner, body: { text: body.text, messageText: body.messageText, references: body.references, model: body.model, effort: body.effort, policy, fast: body.fast }, images, rules: prepared });
      this.queued.set(id, pending);
      this.update(running);
      return { accepted: true, queued: true, state: this.live(id, owner) };
    }
    requireValue(!this.jobs.get(id)?.live.busy, '该会话正在回复，请稍后或停止后再发送', 409);
    const preference = this.modelPreference(id), modelId = preference?.model || body.model || undefined;
    const effort = preference ? preference.effort ?? undefined : body.effort;
    const catalog = await this.models(), model = catalog.models.find(m => m.model === modelId);
    requireValue(modelId === undefined || model, '所选模型不可用，请重新选择模型');
    requireValue(effort === undefined || model?.efforts.includes(effort), '所选模型不支持该推理强度');
    const cwd = await this.cwd();
    requireValue(!this.deleting.has(id) && this.index.has(id) &&
      !this.db.prepare('SELECT id FROM hidden_threads WHERE id=?').get(id), '会话已移除或正在删除', 409);
    requireValue(!this.jobs.get(id)?.live.busy, '该会话正在回复，请稍后或停止后再发送', 409);
    this.checkCapacity();
    const cli = this.open(cwd);
    let nativeId = t.nativeId;
    let metadata: RuleMessage | undefined;
    const live: Live = {
      busy: true, userText: '', nativeUserItems: true,
      status: '正在连接Codex', revision: ++this.revision, progress: [], messages: [],
      startedAt: new Date().toISOString(),
    };
    const confirmUserMessage = () => {
      live.userText = userText;
      live.attachments = this.uploadAttachments(images, body.references);
      live.ruleMessage = metadata;
    };
    let order = 0;
    const updateMessage = (itemId: string, text: string, done: boolean) => {
      let message = live.messages.find(message => message.id === itemId);
      if (!message) {
        message = { id: itemId, text: '', done: false, order: ++order };
        live.messages.push(message);
        if (live.messages.length > 32) live.messages.shift();
      }
      if (!message.done) {
        message.text = (done ? text || message.text : message.text + text).slice(0, 512 * 1024);
        message.done = done;
      }
    };
    const previous = this.jobs.get(id); if (previous) clearTimeout(previous.timer);
    const finish = (error?: string, drain = true) => {
      if (!live.busy) return;
      live.busy = false; live.status = error ? '未完成' : '已完成'; live.error = error;
      for (const step of live.progress) {
        if (step.imageState === 'running') step.imageState = 'failed';
        step.done = true;
      }
      clearTimeout(job.timer); this.update(job); cli.close();
      if (live.turnId) try {
        this.db.prepare('INSERT OR REPLACE INTO web_turns VALUES (?,?,?,?,?)').run(id, owner, live.turnId, live.startedAt!, JSON.stringify(live));
        this.db.prepare('DELETE FROM web_turns WHERE thread_id=? AND owner=? AND turn_id NOT IN (SELECT turn_id FROM web_turns WHERE thread_id=? AND owner=? ORDER BY started DESC LIMIT 32)').run(id, owner, id, owner);
      } catch { live.error ??= '回复已处理，操作进度未能保存。'; }
      if (!error && drain) setImmediate(() => { void this.drain(id); });
    };
    const job = { owner, policy, live, cli, approvals: new Approvals(), questions: new UserInputs(), listeners: new Set<() => void>(), nextOrder: () => ++order,
      steers: new Map<string, SteerReceipt>(),
      timer: setTimeout(() => finish('本次处理超过30分钟，已关闭交互进程，请核对会话后继续'), 30 * 60_000) };
    this.jobs.set(id, job);
    cli.on('notification', ({ method, params: p }) => {
      const turnId = p?.turnId ?? p?.turn?.id;
      if (!live.busy || p?.threadId !== nativeId || (live.turnId && turnId && turnId !== live.turnId)) return;
      if (method === 'serverRequest/resolved') { job.approvals.resolved(p.requestId); job.questions.resolved(p.requestId); }
      else if (method === 'turn/started') { live.status = '正在处理'; live.turnId = p.turn?.id; }
      else if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
        live.status = '正在回复';
        updateMessage(typeof p.itemId === 'string' ? p.itemId : 'reply', p.delta, false);
      } else if (method === 'item/completed' && p.item?.type === 'agentMessage' && typeof p.item.id === 'string' && typeof p.item.text === 'string') {
        updateMessage(p.item.id, p.item.text, true);
      } else if ((method === 'item/started' || method === 'item/completed') && p.item?.type === 'userMessage' && typeof p.item.id === 'string') {
        const content = Array.isArray(p.item.content) ? p.item.content : [];
        const text = content.filter((item: any) => item?.type === 'text' && typeof item.text === 'string').map((item: any) => item.text).join('\n');
        const ruleMessage = this.ruleMessage(id, owner, text, turnId, p.item.id, true);
        if (!live.userItemId) {
          live.userItemId = p.item.id;
          confirmUserMessage();
        } else if (live.userItemId !== p.item.id && !live.followups?.some(item => item.id === p.item.id && !item.awaitingNativeId)) {
          const images = content.filter((item: any) => item?.type === 'localImage' && typeof item.path === 'string').map((item: any) => item.path);
          // Codex can assign a different native ID, even when the RPC accepts clientUserMessageId.
          const steer = [...job.steers].find(([clientId]) => clientId === p.item.id) ??
            [...job.steers].find(([, receipt]) => receipt.text === text && receipt.images.length === images.length &&
              receipt.images.every((image, index) => image === images[index]));
          if (steer) {
            const [clientId, { row }] = steer;
            row.id = p.item.id;
            delete row.awaitingNativeId;
            if (!row.order) {
              row.order = ++order;
              (live.followups ??= []).push(row);
            }
            job.steers.delete(clientId);
          } else {
            const attachments = this.uploadAttachments(images);
            if (text || attachments.length) (live.followups ??= []).push({ id: p.item.id, text: ruleMessage?.originalPrompt ?? text.slice(0, 32_000),
              attachments, order: ++order, ...(ruleMessage && { ruleMessage }) });
          }
        }
      } else if (method === 'turn/completed') { finish(p.turn?.status === 'completed' ? undefined : 'Codex处理未完成，请检查客户会话或稍后重试'); return; }
      else {
        const progress = applyProgress(live.progress, method, p, ++order);
        if (!progress) return;
        if (p.item?.type === 'imageView' || p.item?.type === 'imageGeneration' && method === 'item/completed') {
          const step = live.progress.find(item => item.id === p.item.id);
          if (step) this.scopeImage(step);
        }
        if (progress.label) live.status = progress.running ? '正在' + progress.label : '正在处理';
      }
      this.update(job);
    });
    cli.on('serverRequest', (request: ServerRequest) => {
      const p = request.params;
      if (!live.busy || p?.threadId !== nativeId || (live.turnId && p.turnId !== live.turnId) || !(job.questions.add(request) || job.approvals.add(request))) {
        cli.rejectServerRequest(request.id);
      } else this.update(job);
    });
    cli.once('disconnect', error => {
      if (live.busy) finish(error?.message?.startsWith('CLI process exited') ? 'Codex 进程已退出，已保留收到的回复，请检查会话后重试' : 'Codex 连接中断，已保留收到的回复，请检查会话后重试');
    });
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
      if (prepared?.length) await this.rules?.verify(prepared);
      metadata = this.compose(id, owner, body, prepared);
      this.saveRuleMessage(id, owner, metadata);
      const result = await cli.request('turn/start', { threadId: nativeId, input: inputs(metadata), approvalPolicy: policy === 'request' ? 'on-request' : 'never',
        sandboxPolicy: policy === 'readonly' ? { type: 'readOnly', networkAccess: false } : { type: 'externalSandbox', networkAccess: 'enabled' },
        ...(metadata && { clientUserMessageId: metadata.messageId }),
        ...(modelId ? { model: modelId } : {}), ...(effort ? { effort } : {}),
        ...(body.fast === undefined ? {} : { serviceTierForTurn: body.fast ? 'fast' : 'default' }) });
      live.turnId = result.turn?.id || live.turnId;
      this.settleRule(metadata, live.turnId);
      confirmUserMessage();
      this.update(job);
      this.db.prepare('UPDATE web_threads SET title=CASE WHEN title=? THEN ? ELSE title END,modified=?,pending_first_turn=0 WHERE id=?').run('新会话', body.text.trim().slice(0, 70) || '图片会话', new Date().toISOString(), id);
      return { accepted: true, state: this.live(id, owner) };
    } catch (error) {
      this.settleRule(metadata, undefined, false);
      const failure = cliError(error);
      const started = !!live.turnId;
      finish(started ? failure.message : undefined, false);
      if (!started) {
        if (previous) this.jobs.set(id, previous);
        else this.jobs.delete(id);
      }
      throw failure;
    }
  }
  private async drain(id: string) {
    const pending = this.queued.get(id), next = pending?.[0];
    if (!next || this.draining.has(id)) return;
    this.draining.add(id);
    try {
      await this.send(id, next.body, next.images, next.owner, next.rules);
      pending!.shift();
      if (!pending!.length) this.queued.delete(id);
      const job = this.jobs.get(id);
      if (job) this.update(job);
    } catch (error) {
      const job = this.jobs.get(id);
      if (job && !job.live.busy) { job.live.error ??= error instanceof AppError ? error.message : '队列暂未发送，请核对会话。'; this.update(job); }
    } finally { this.draining.delete(id); }
  }
  async controlQueue(id: string, operation: unknown, owner: string, entryId?: unknown, expectedTurnId?: unknown) {
    const job = this.jobs.get(id);
    requireValue(job?.owner === owner, '没有可操作的排队消息', 404);
    requireValue(!this.draining.has(id), '队列正提交下一条，请稍后操作', 409);
    if (operation === 'clear') {
      this.queued.delete(id);
      this.update(job);
    } else if (operation === 'retry') {
      requireValue(!job.live.busy, '当前回合仍在执行', 409);
      await this.drain(id);
    } else if (operation === 'steer') {
      const pending = this.queued.get(id);
      const entry = pending?.find(item => item.owner === owner && item.id === entryId);
      requireValue(entry && job.live.busy && job.live.turnId && job.live.turnId === expectedTurnId, '排队消息或当前回合已变化', 409);
      this.draining.add(id);
      try {
        await this.send(id, { ...entry.body, mode: 'steer', expectedTurnId }, entry.images, owner, entry.rules);
        const index = pending!.indexOf(entry);
        if (index >= 0) pending!.splice(index, 1);
        if (!pending!.length) this.queued.delete(id);
        this.update(job);
      } finally { this.draining.delete(id); }
      if (!job.live.busy && !job.live.error) setImmediate(() => { void this.drain(id); });
    } else throw new AppError(400, '未知队列操作');
    return { ok: true };
  }
  async stop(id: string, owner = '') { const job = this.jobs.get(id); if (job?.owner === owner && job.live.busy && job.live.turnId) await job.cli.request('turn/interrupt', { threadId: (await this.thread(id)).nativeId, turnId: job.live.turnId }); return { ok: true }; }
  close() { for (const { cli, timer } of this.jobs.values()) { clearTimeout(timer); cli.close(); } this.jobs.clear(); this.db.close(); }
}
