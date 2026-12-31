import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, lstat, realpath, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { Codex, CodexRpcError, cliError, nativeAccountView, quotaPlan, quotaView, type ServerRequest } from './codex.js';
import { AppError, requireValue, type WorkerConfig } from './common.js';
import { assistantMarker, contextUsagePercent, Rollouts } from './rollouts.js';
import { Approvals } from './approvals.js';
import { isApprovalPolicy, type ApprovalPolicy } from '../../packages/approval-policy.js';
import { UserInputs, asyncPrompt, type InputPrompt } from './user-input.js';
import { lowestCostModel } from './codex-usage-ledger.js';
import { applyProgress, isNativeImageGeneration, type Progress } from './turn-progress.js';
import { composeRules, historicalOutputDirectory, legacyOutputDirectoryMarker, Rules, type AppliedRule, type RuleMessage, type RuleSnapshot } from './rules.js';
import type { WorkMeter } from './work-meter.js';
import { generatedPreviewRoot } from './preview-pairs.js';
import { checkModelPolicy, openModelPolicy, type ModelPolicy } from './model-policy.js';
import { usageIdentity, type ReadContext, type WorkerCodexUsage } from './codex-usage-source.js';
import { browseSessionWorkspace, defaultWorkspaceBase, resolveSessionWorkspace, withWorkspaceMove, workspaceDirectory, workspaceMoveState } from './session-workspaces.js';
import type { DirectoryChanges } from './directory-changes.js';
import { proQuotaStopText } from './pro-quota.js';
import { parts } from './guard.js';
type Thread = { id: string; nativeId: string; title: string; modified: string; created?: string; pinned: boolean; pendingFirstTurn?: number | null; rolloutId?: string; webOnly?: boolean };
type Followup = { id: string; text: string; order: number; attachments?: MessageAttachment[]; ruleMessage?: RuleMessage; awaitingNativeId?: true };
type SteerReceipt = { text: string; images: string[]; row: Followup };
type Live = {
  busy: boolean; userText: string; userItemId?: string; status: string; revision: number; progress: Progress[];
  messages: { id: string; text: string; done: boolean; order: number; phase?: 'final_answer'; prompt?: InputPrompt }[]; error?: string; turnId?: string; startedAt?: string;
  attachments?: MessageAttachment[];
  ruleMessage?: RuleMessage;
  followups?: Followup[];
  nativeUserItems?: true;
  contextPercent?: number;
  contextCompacting?: boolean;
};
type MessageAttachment = { path: string; image: boolean };
type QueuedMessage = { id: string; owner: string; body: { text: string; model?: string; effort?: string; policy?: string;
  messageText?: string; references?: string[]; fast?: boolean; operation?: string; baseOutputDir?: string; authGeneration?: string };
  images: string[]; rules?: RuleSnapshot };
const turnSanityInterval = 30_000;
const steerWaitStatus = '插队消息已送达，等待 Codex 回复';
const prolongedSteerWaitStatus = '插队消息已送达，暂未收到新回复。可继续等待，或停止当前回合。';
type QuotaRead = { controller: AbortController; readers: number; result: ReturnType<Conversations['readQuota']> };
const workspaceClock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Singapore', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

export class Conversations {
  private db: DatabaseSync;
  private jobs = new Map<string, { owner: string; policy: string; live: Live; cli: Codex; cwd: string; paid: boolean;
    selection: { model?: string; effort?: string; fast?: boolean }; metered: Set<string>; approvals: Approvals; questions: UserInputs;
    listeners: Set<() => void>; nextOrder: () => number; steers: Map<string, SteerReceipt>; lastProgress: number;
    steerAccepted: (previousProgress: number) => void; turnRequest: (method: string, params: unknown) => Promise<any>;
    stop: () => Promise<void>; quotaClose: () => Promise<void> }>();
  activeClient() { return [...this.jobs.values()].find(job => job.live.busy && !job.cli.closed)?.cli; }
  private index = new Map<string, Thread>();
  private childThreads: Awaited<ReturnType<Rollouts['list']>> = [];
  private nativeNames = new Map<string, string>();
  private nativeNameRevisions = new Map<string, number>();
  private lastNameCheck = 0;
  private agentReferences = new Map<string, Map<string, { name: string; state: string }>>();
  private queued = new Map<string, QueuedMessage[]>();
  private draining = new Set<string>();
  private awaitingQuota = new Set<string>();
  private deleting = new Set<string>();
  private changingWorkspace = new Set<string>();
  private revision = 0;
  private slotLimit = 2;
  private accountChanging = false;
  private auxiliaryJobs = 0;
  private quotaReads = new Map<string, QuotaRead>();
  private compactions = new Map<string, { owner: string; percent?: number; cli?: Codex }>();
  private maintaining = false;
  beforeNativeDelete?: (threads: Set<string>) => Promise<void>;
  retainUsageBeforeDelete?: (threads: Set<string>) => Promise<void>;
  onNativeDeleted?: (thread: string, owner: string) => void;
  verifyAuthGeneration?: (generation: unknown) => void;
  usage?: WorkerCodexUsage;
  authorizeQuota?: (permit: unknown, officialPlan?: unknown) => void;
  deferQuotaQueue?: () => boolean;
  quotaWork(owner: string) {
    return {
      active: [...this.jobs.values()].some(job => job.owner === owner && job.live.busy),
      waiting: [...this.awaitingQuota].filter(id => this.queued.get(id)?.[0]?.owner === owner && !this.jobs.get(id)?.live.busy),
    };
  }
  async finishQuotaTurns(owner: string) {
    await Promise.all([...this.jobs.values()].filter(job => job.owner === owner).map(job => job.quotaClose()));
  }
  historicalTurnOwner(turn: string) {
    const read = this.db.prepare('SELECT DISTINCT owner FROM web_turns WHERE turn_id=? LIMIT 2').all(turn);
    return read.length === 1 ? String(read[0].owner) : undefined;
  }
  deletedNativeThreads(owner: string) {
    const rows = this.db.prepare("SELECT native_id,descendants FROM web_thread_cleanup WHERE owner=? AND phase='done'").all(owner);
    return new Set<string>(rows.flatMap(row => [String(row.native_id), ...JSON.parse(String(row.descendants))]).map(id => id.toLowerCase()));
  }
  confirmedDeletions() {
    return this.db.prepare("SELECT native_id,descendants,owner FROM web_thread_cleanup WHERE phase IN ('native-deleted','done')").all();
  }
  *imageHistory() {
    for (const row of this.db.prepare('SELECT snapshot FROM web_turns').iterate()) yield String(row.snapshot);
  }
  get inMaintenance() { return this.maintaining; }
  async runMaintenance<T>(action: () => Promise<T>) {
    requireValue(!this.maintaining && !this.accountChanging && !this.auxiliaryJobs && !this.draining.size && !this.changingWorkspace.size &&
      ![...this.jobs.values()].some(job => job.live.busy) && !this.queued.size, '运行环境仍有活动或排队任务', 409);
    this.maintaining = true;
    try { return await action(); }
    finally { this.maintaining = false; }
  }
  private modelPolicies = new Map<string, ModelPolicy>();
  setModelPolicy(owner: string, rules: ModelPolicy) { this.modelPolicies.set(owner, rules); }
  constructor(private config: WorkerConfig, private rollouts: Rollouts, private open = (cwd: string) => new Codex(config.homeDir, cwd), private rules?: Rules,
    private meter?: WorkMeter, private outputDirectory?: (value: unknown) => Promise<string>) {
    this.db = new DatabaseSync(path.join(config.stateDir, 'conversations.sqlite'));
    this.db.exec('CREATE TABLE IF NOT EXISTS web_threads(id TEXT PRIMARY KEY,native_id TEXT UNIQUE NOT NULL,title TEXT NOT NULL,modified TEXT NOT NULL,pinned INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS pins(id TEXT PRIMARY KEY,pinned INTEGER NOT NULL);');
    const columns = this.db.prepare('PRAGMA table_info(web_threads)').all();
    if (!columns.some(column => column.name === 'pending_first_turn')) this.db.exec('ALTER TABLE web_threads ADD COLUMN pending_first_turn INTEGER');
    if (!columns.some(column => column.name === 'created')) this.db.exec('ALTER TABLE web_threads ADD COLUMN created TEXT');
    this.db.exec('CREATE TABLE IF NOT EXISTS web_session_outputs(id TEXT NOT NULL,owner TEXT NOT NULL,directory TEXT,PRIMARY KEY(id,owner))');
    this.db.exec('CREATE TABLE IF NOT EXISTS web_answered_questions(id TEXT NOT NULL,owner TEXT NOT NULL,turn TEXT NOT NULL,prompt TEXT NOT NULL,PRIMARY KEY(id,owner,turn,prompt))');
    this.db.exec('CREATE TABLE IF NOT EXISTS web_model_preferences(id TEXT PRIMARY KEY, model TEXT NOT NULL, effort TEXT)');
    this.db.exec('CREATE TABLE IF NOT EXISTS web_session_workspaces(id TEXT PRIMARY KEY, directory TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS web_session_default_workspaces(id TEXT PRIMARY KEY, directory TEXT NOT NULL UNIQUE)');
    this.db.exec(`CREATE TABLE IF NOT EXISTS web_workspace_moves(
      id TEXT PRIMARY KEY, source TEXT NOT NULL, destination TEXT NOT NULL, identity TEXT NOT NULL,
      pending_notice INTEGER NOT NULL DEFAULT 0, notice_id TEXT, notice_at INTEGER)`);
    if (!this.db.prepare('PRAGMA table_info(web_model_preferences)').all().some(column => column.name === 'fast'))
      this.db.exec('ALTER TABLE web_model_preferences ADD COLUMN fast INTEGER NOT NULL DEFAULT 0');
    if (!this.db.prepare('PRAGMA table_info(web_model_preferences)').all().some(column => column.name === 'policy'))
      this.db.exec('ALTER TABLE web_model_preferences ADD COLUMN policy TEXT');
    this.db.exec('CREATE TABLE IF NOT EXISTS hidden_threads(id TEXT PRIMARY KEY, native_id TEXT)');
    this.db.exec('CREATE TABLE IF NOT EXISTS web_turns(thread_id TEXT NOT NULL, owner TEXT NOT NULL, turn_id TEXT NOT NULL, started TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY(thread_id, owner, turn_id))');
    this.db.exec('CREATE INDEX IF NOT EXISTS web_turns_native_turn ON web_turns(turn_id,owner)');
    this.db.exec('CREATE TABLE IF NOT EXISTS web_thread_titles(id TEXT PRIMARY KEY, title TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS web_title_migrated(id TEXT PRIMARY KEY)');
    this.db.exec(`CREATE TABLE IF NOT EXISTS web_thread_cleanup(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, native_id TEXT NOT NULL, descendants TEXT NOT NULL,
      phase TEXT NOT NULL, started INTEGER NOT NULL);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS web_rule_messages(
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, owner TEXT NOT NULL, turn_id TEXT, item_id TEXT,
      metadata TEXT NOT NULL, accepted INTEGER NOT NULL DEFAULT 0, output_directory_used INTEGER
    ); CREATE INDEX IF NOT EXISTS web_rule_messages_thread ON web_rule_messages(thread_id,owner,accepted);`);
    if (!this.db.prepare('PRAGMA table_info(web_rule_messages)').all().some(column => column.name === 'output_directory_used'))
      this.db.exec('ALTER TABLE web_rule_messages ADD COLUMN output_directory_used INTEGER');
  }
  setSlotLimit(limit: number) {
    requireValue(Number.isInteger(limit) && limit >= 1 && limit <= 16, '任务槽位无效');
    this.slotLimit = limit;
  }
  private checkCapacity(paid = false) {
    requireValue(!this.accountChanging, '当前运行环境正在切换 Codex 账号，请稍后重试', 409);
    if (paid) return;
    const active = [...this.jobs.values()].filter(job => job.live.busy && !job.paid).length + this.auxiliaryJobs;
    if (active >= this.slotLimit) throw new AppError(429, `当前运行环境的 ${this.slotLimit} 个任务槽位均在使用，请稍后重试`, 'TASK_SLOTS_FULL');
  }
  async runAuxiliary<T>(action: () => Promise<T>) {
    this.checkCapacity();
    this.auxiliaryJobs++;
    try { return await action(); }
    finally { this.auxiliaryJobs--; }
  }
  async logout<T>(action: () => Promise<T>) {
    requireValue(!this.maintaining && !this.accountChanging && !this.auxiliaryJobs && !this.draining.size && !this.compactions.size &&
      ![...this.jobs.values()].some(job => job.live.busy) && ![...this.queued.values()].some(queue => queue.length),
      '请先等待当前运行环境的任务结束，并清除等待中的消息，再退出 Codex', 409);
    this.accountChanging = true;
    try { return await action(); }
    finally { this.accountChanging = false; }
  }
  get changingAccount() { return this.accountChanging; }
  async list(refreshTitles = false, owner = '') {
    const native = await this.rollouts.list(), saved = this.db.prepare('SELECT * FROM web_threads').all() as any[];
    this.childThreads = native.filter(row => row.child);
    const childIds = new Set(this.childThreads.map(row => row.nativeId));
    const rows: any[] = native.filter(row => !row.child).map(row => ({ ...row }));
    for (const row of rows) {
      const stored = saved.find(s => s.native_id === row.nativeId);
      if (stored) Object.assign(row, { id: stored.id, title: stored.title, rolloutId: row.id, created: stored.created ?? row.created });
    }
    for (const s of saved) if (!childIds.has(s.native_id) && !rows.some(r => r.nativeId === s.native_id))
      rows.push({ id: s.id, nativeId: s.native_id, title: s.title, modified: s.modified, created: s.created ?? s.modified, webOnly: true, pendingFirstTurn: s.pending_first_turn });
    const hidden = this.db.prepare('SELECT id,native_id FROM hidden_threads').all();
    const hiddenIds = new Set(hidden.map(row => row.id)), hiddenNative = new Set(hidden.map(row => row.native_id).filter(Boolean));
    const visible = rows.filter(row => !hiddenIds.has(row.id) && !hiddenNative.has(row.nativeId));
    if (refreshTitles && Date.now() - this.lastNameCheck >= 12_000) {
      this.lastNameCheck = Date.now();
      await this.refreshNativeTitles(visible.filter(row => row.nativeId && row.pendingFirstTurn !== 1)).catch(() => {});
    }
    const titles = new Map(this.db.prepare('SELECT id,title FROM web_thread_titles').all().map(row => [row.id, row.title]));
    const workspaces = new Map(this.db.prepare('SELECT id,directory FROM web_session_workspaces').all().map(row => [row.id, row.directory]));
    const outputs = owner ? this.outputSelections(owner) : undefined;
    for (const r of visible) {
      r.workspace = workspaces.get(r.id) || null;
      if (outputs?.has(r.id)) r.baseOutputDir = outputs.get(r.id);
      r.pinned = !!(this.db.prepare('SELECT pinned FROM pins WHERE id=?').get(r.id) as any)?.pinned;
      r.title = this.nativeNames.get(r.nativeId) ?? titles.get(r.id) ?? r.title;
      r.busy = this.jobs.get(r.id)?.live.busy === true;
      r.hasSubagents = this.childThreads.some(child => child.parentNativeId === r.nativeId && !!r.nativeId);
    }
    this.index = new Map(visible.map(r => [r.id, r]));
    return visible.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.modified.localeCompare(a.modified));
  }
  outputChanged?: () => void;
  private readonly migratedOutputs = new Set<string>();
  private outputSelections(owner: string) {
    if (!this.migratedOutputs.has(owner)) {
      const candidates = this.db.prepare(`SELECT thread_id,metadata FROM web_rule_messages
        WHERE rowid IN (SELECT max(rowid) FROM web_rule_messages WHERE owner=? AND accepted=1 GROUP BY thread_id)
          AND output_directory_used=1`).all(owner);
      const insert = this.db.prepare('INSERT OR IGNORE INTO web_session_outputs VALUES(?,?,?)');
      for (const row of candidates) {
        try {
          const absolute = historicalOutputDirectory(JSON.parse(String(row.metadata)).composedPrompt);
          if (!absolute) continue;
          const directory = path.relative(this.config.uploadDir, absolute).split(path.sep).join('/');
          parts(directory, true);
          if (path.resolve(this.config.uploadDir, directory) === absolute) insert.run(row.thread_id!, owner, directory);
        } catch { /* A malformed or out-of-scope legacy path cannot subscribe to downloads. */ }
      }
      this.migratedOutputs.add(owner);
    }
    const rows = this.db.prepare('SELECT id,directory FROM web_session_outputs WHERE owner=?').all(owner);
    return new Map(rows.map(row => [String(row.id), row.directory as string | null]));
  }
  private storedOutput(id: string, owner: string) {
    return this.db.prepare('SELECT directory FROM web_session_outputs WHERE id=? AND owner=?').get(id, owner)?.directory as string | null | undefined;
  }
  private writeOutput(id: string, owner: string, directory: string | null) {
    this.db.prepare('INSERT INTO web_session_outputs VALUES(?,?,?) ON CONFLICT(id,owner) DO UPDATE SET directory=excluded.directory').run(id, owner, directory);
  }
  private async validateOutput(value: unknown) {
    requireValue(this.outputDirectory, '当前运行环境不支持指定基准目录');
    const absolute = await this.outputDirectory(value);
    return path.relative(this.config.uploadDir, absolute).split(path.sep).join('/');
  }
  async setOutput(id: string, owner: string, value: unknown, expected: unknown) {
    await this.thread(id);
    this.outputSelections(owner);
    const directory = value === null ? null : await this.validateOutput(value);
    requireValue(!this.deleting.has(id) && !this.jobs.get(id)?.live.busy && !this.compactions.has(id),
      '当前会话正在处理，请稍后再修改基准目录', 409);
    requireValue(expected === undefined || expected === (this.storedOutput(id, owner) ?? null), '基准目录已更改，请刷新后核对', 409);
    this.writeOutput(id, owner, directory);
    this.outputChanged?.();
    return { baseOutputDir: directory };
  }
  async outputSession(id: string, owner: string) {
    const thread = await this.thread(id);
    const directory = this.outputSelections(owner).get(id);
    requireValue(typeof directory === 'string' && !this.deleting.has(id), '当前会话未指定产物保存基准目录', 404);
    return { id, directory, title: thread.title, created: thread.created ?? thread.modified, modified: thread.modified };
  }
  requireOutputBinding(id: string, owner: string, directory: string) {
    requireValue(this.storedOutput(id, owner) === directory && !this.deleting.has(id) &&
      !this.db.prepare('SELECT 1 FROM hidden_threads WHERE id=?').get(id), '会话产物目录已变化', 409);
  }
  async outputSessions(owner: string) {
    const outputs = this.outputSelections(owner);
    if (![...outputs.values()].some(directory => directory !== null)) return [];
    const rows = await this.list();
    return rows.flatMap(thread => {
      const directory = outputs.get(thread.id);
      return typeof directory === 'string' && !this.deleting.has(thread.id)
        ? [{ id: thread.id as string, directory, title: thread.title as string, created: (thread.created ?? thread.modified) as string, modified: thread.modified as string }]
        : [];
    });
  }
  private recordNativeName(id: string, title: string) {
    this.nativeNames.set(id, title.trim().slice(0, 120));
    this.nativeNameRevisions.set(id, (this.nativeNameRevisions.get(id) ?? 0) + 1);
  }
  private async refreshNativeTitles(threads: Thread[]) {
    if (!threads.length) return;
    const ids = threads.map(thread => thread.nativeId), byId = new Map(threads.map(thread => [thread.nativeId, thread.id]));
    const active = this.activeClient();
    const cli = active ?? this.open(await this.cwd());
    try {
      await cli.ready;
      let migrationBudget = 4;
      for (let offset = 0; offset < Math.min(ids.length, 500); offset += 100) {
        const batch = ids.slice(offset, offset + 100);
        const versions = new Map(batch.map(id => [id, this.nativeNameRevisions.get(id)]));
        const result = await cli.request('thread/list', { includedThreadIds: batch, limit: 100, currentAccountOnly: false, modelProviders: [] });
        if (!Array.isArray(result.data)) return;
        for (const row of result.data) {
          if (typeof row?.id !== 'string' || !versions.has(row.id) || this.nativeNameRevisions.get(row.id) !== versions.get(row.id)) continue;
          const id = byId.get(row.id)!;
          if (typeof row.name === 'string' && row.name.trim()) {
            this.recordNativeName(row.id, row.name);
            this.db.prepare('INSERT OR IGNORE INTO web_title_migrated VALUES(?)').run(id);
            continue;
          }
          const pending = row.name === null && migrationBudget > 0 &&
            !this.db.prepare('SELECT 1 FROM web_title_migrated WHERE id=?').get(id) &&
            this.db.prepare('SELECT title FROM web_thread_titles WHERE id=?').get(id)?.title;
          if (typeof pending === 'string') {
            migrationBudget--;
            try {
              const check = await cli.request('thread/read', { threadId: row.id, includeTurns: false });
              if (check.thread?.id === row.id && check.thread.name === null && this.nativeNameRevisions.get(row.id) === versions.get(row.id)) {
                await cli.request('thread/name/set', { threadId: row.id, name: pending });
                if (this.nativeNameRevisions.get(row.id) === versions.get(row.id)) this.recordNativeName(row.id, pending);
                this.db.prepare('INSERT OR IGNORE INTO web_title_migrated VALUES(?)').run(id);
                continue;
              }
            } catch { /* Retain the prior manual title and retry on a subsequent native listing. */ }
          }
          const title = typeof row.name === 'string' && row.name.trim() ? row.name : row.title;
          if (!pending && typeof title === 'string' && title.trim() && this.nativeNameRevisions.get(row.id) === versions.get(row.id))
            this.recordNativeName(row.id, title);
        }
      }
    } finally { if (!active) cli.close(); }
  }
  private async thread(id: string) {
    await this.list();
    if (this.childThreads.some(row => row.id === id || row.nativeId && row.parentNativeId &&
        createHash('sha256').update(row.parentNativeId + ':agent:' + row.nativeId).digest('hex') === id))
      throw new AppError(409, '子代理会话仅供查看，请从所属主会话打开。', 'SUBAGENT_READ_ONLY');
    const t = this.index.get(id); requireValue(t, '会话不存在', 404);
    return t;
  }
  async getWorkspace(id: string) {
    await this.thread(id);
    const binding = this.workspaceBinding(id);
    const name = this.db.prepare('SELECT directory FROM web_session_default_workspaces WHERE id=?').get(id)?.directory;
    const relative = binding ? workspaceDirectory(binding, '') :
      typeof name === 'string' ? path.join(defaultWorkspaceBase, name) : undefined;
    return { path: binding, cwd: relative && path.join(this.config.homeDir, relative) };
  }
  private workspaceBinding(id: string) {
    return (this.db.prepare('SELECT directory FROM web_session_workspaces WHERE id=?').get(id)?.directory as string | undefined) ?? null;
  }
  private requireStableWorkspace(id: string) {
    requireValue(!this.changingWorkspace.has(id) && !this.db.prepare('SELECT 1 FROM web_workspace_moves WHERE id=? AND pending_notice=0').get(id),
      '会话工作区正在迁移或等待核对，请稍后重试', 409);
  }
  async workspaceFiles(id: string, relative: unknown, watch?: { changes: DirectoryChanges; after: string; signal: AbortSignal }) {
    // A continuation of an already opened workspace does not need to rescan every native thread.
    if (!watch?.after || !this.index.has(id)) await this.thread(id);
    const binding = this.db.prepare(`SELECT directory FROM web_session_workspaces WHERE id=?
      AND NOT EXISTS (SELECT 1 FROM hidden_threads WHERE id=?)`);
    const workspace = binding.get(id, id)?.directory;
    requireValue(typeof workspace === 'string' && workspace && !this.deleting.has(id), '当前会话未指定工作区目录', 409);
    const change = watch && await watch.changes.wait(workspaceDirectory(workspace, relative), watch.after || undefined, watch.signal);
    watch?.signal.throwIfAborted();
    const unchanged = !!watch?.after && watch.after === change?.revision;
    const listing = unchanged ? { workspace, files: [] } : await browseSessionWorkspace(this.config.homeDir, workspace, relative);
    requireValue(binding.get(id, id)?.directory === workspace && !this.deleting.has(id), '会话工作区已变化，请刷新会话列表', 409);
    return watch ? { ...listing, ...change, unchanged } : listing;
  }
  private requireIdleWorkspace(id: string) {
    requireValue(!this.maintaining && !this.deleting.has(id) && !this.jobs.get(id)?.live.busy && !this.compactions.has(id) &&
      !this.queued.get(id)?.length && !this.draining.has(id), '会话任务结束后可修改工作区目录', 409);
    requireValue(this.index.has(id) && !this.db.prepare('SELECT id FROM hidden_threads WHERE id=?').get(id), '会话已移除或正在删除', 409);
  }
  private finishWorkspaceMove(id: string, destination: string) {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('INSERT OR REPLACE INTO web_session_workspaces VALUES(?,?)').run(id, destination);
      this.db.prepare('UPDATE web_workspace_moves SET pending_notice=1 WHERE id=?').run(id);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  async recoverWorkspaceMoves() {
    for (const row of this.db.prepare('SELECT id,source,destination,identity FROM web_workspace_moves WHERE pending_notice=0').all()) {
      const id = String(row.id), destination = String(row.destination);
      const state = await workspaceMoveState(this.config.homeDir, String(row.source), destination, String(row.identity)).catch(() => 'unknown');
      if (state === 'moved') this.finishWorkspaceMove(id, destination);
      if (state === 'unmoved') this.db.prepare('DELETE FROM web_workspace_moves WHERE id=?').run(id);
    }
  }
  async setWorkspace(id: string, directory: unknown, confirmation?: unknown) {
    await this.thread(id);
    this.requireIdleWorkspace(id);
    this.requireStableWorkspace(id);
    requireValue(typeof directory === 'string', '请选择工作区目录');
    this.changingWorkspace.add(id);
    try {
      const target = await resolveSessionWorkspace(this.config.homeDir, directory);
      this.requireIdleWorkspace(id);
      const current = this.workspaceBinding(id);
      if (current === directory) return { path: directory };
      const bind = () => {
        requireValue(confirmation === undefined, '待迁移的工作区内容或目标已变化，请重新确认。', 409);
        this.db.prepare('INSERT OR REPLACE INTO web_session_workspaces VALUES(?,?)').run(id, directory);
        return { path: directory };
      };
      const source = this.db.prepare('SELECT directory FROM web_session_default_workspaces WHERE id=?').get(id)?.directory;
      if (current || typeof source !== 'string') return bind();
      return await withWorkspaceMove(this.config.homeDir, source, directory, async candidate => {
        this.requireIdleWorkspace(id);
        if (!candidate) return bind();
        if (confirmation === undefined) return { migration: candidate.plan };
        requireValue(confirmation === candidate.plan.token, '待迁移的工作区内容或目标已变化，请重新确认。', 409);
        requireValue(![...this.jobs.values()].some(job => job.live.busy && (job.cwd === target || job.cwd.startsWith(target + path.sep))),
          '所选目录正在被其他会话使用，请等任务结束或改选目录。', 409);
        this.db.prepare('INSERT INTO web_workspace_moves(id,source,destination,identity) VALUES(?,?,?,?)')
          .run(id, source, directory, candidate.identity);
        try { await candidate.move(); }
        catch (error) {
          const state = await workspaceMoveState(this.config.homeDir, source, directory, candidate.identity).catch(() => 'unknown');
          if (state === 'unmoved') this.db.prepare('DELETE FROM web_workspace_moves WHERE id=?').run(id);
          throw error;
        }
        this.finishWorkspaceMove(id, directory);
        return { path: directory, migrated: true };
      });
    } finally { this.changingWorkspace.delete(id); }
  }
  async subagents(id: string, childId?: string, before?: number, generation?: string) {
    const parent = await this.thread(id);
    const children = this.childThreads.filter(row => row.parentNativeId === parent.nativeId && !!parent.nativeId);
    const references = this.agentReferences.get(id);
    const childKey = (native: string) => createHash('sha256').update(parent.nativeId + ':agent:' + native).digest('hex');
    if (childId !== undefined) {
      const child = children.find(row => row.id === childId || row.nativeId && childKey(row.nativeId) === childId);
      if (!child && references && [...references.keys()].some(native => childKey(native) === childId))
        return { messages: [], before: null, generation: '' };
      requireValue(child, '未找到该会话的子代理', 404);
      const page = await this.rollouts.recent(child.id, 25, before, generation, true);
      for (const event of page.events) if (event.step) this.scopeImage(event.step);
      const marker = assistantMarker(page.events);
      return { messages: page.events.map(({ id, role, text, time, step, itemId, turnId, phase }) => ({ id, role, text, time, step, itemId, turnId, phase })),
        before: page.older, generation: page.generation, marker };
    }
    const rows = await Promise.all(children.map(async row => ({
      id: row.nativeId ? childKey(row.nativeId) : row.id, nativeId: row.nativeId,
      title: row.agentName || row.nativeId && references?.get(row.nativeId)?.name || '子代理 ' + row.id.slice(0, 6),
      state: row.nativeId ? references?.get(row.nativeId)?.state : undefined,
      revision: row.generation + ':' + row.size + ':' + row.modified,
      marker: await this.rollouts.latestPublic(row.id, row.generation + ':' + row.size + ':' + row.modified),
    })));
    for (const [nativeId, agent] of references ?? []) if (!rows.some(row => row.nativeId === nativeId))
      rows.push({ id: childKey(nativeId), nativeId, title: agent.name || '子代理 ' + nativeId.slice(0, 6), state: agent.state, marker: '', revision: '' });
    return { children: rows };
  }
  async subagentReadMarker(id: string, childId: string) {
    const parent = await this.thread(id);
    const child = this.childThreads.find(row => row.parentNativeId === parent.nativeId && !!row.nativeId &&
      createHash('sha256').update(parent.nativeId + ':agent:' + row.nativeId).digest('hex') === childId);
    requireValue(child, '未找到该会话的子代理', 404);
    return { marker: await this.rollouts.latestPublic(child.id, child.generation + ':' + child.size + ':' + child.modified) };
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
    if (accept) {
      this.db.prepare('UPDATE web_rule_messages SET turn_id=COALESCE(?,turn_id),item_id=COALESCE(?,item_id),accepted=1 WHERE id=?')
        .run(turnId ?? null, itemId ?? null, messageId);
      this.db.prepare('DELETE FROM web_workspace_moves WHERE id=? AND notice_id=?').run(id, messageId);
    }
    return data;
  }
  lastAppliedRules(id: string, owner: string): AppliedRule[] {
    const prior = this.db.prepare('SELECT metadata FROM web_rule_messages WHERE thread_id=? AND owner=? AND accepted=1 ORDER BY rowid DESC LIMIT 1').get(id, owner);
    return prior ? (JSON.parse(String(prior.metadata)) as RuleMessage).appliedRules : [];
  }
  private async pendingWorkspaceNotice(thread: Thread, owner: string) {
    const row = this.db.prepare('SELECT source,destination,notice_id,notice_at FROM web_workspace_moves WHERE id=? AND pending_notice=1').get(thread.id);
    if (!row) return;
    if (typeof row.notice_id === 'string') {
      const saved = this.db.prepare('SELECT accepted,metadata FROM web_rule_messages WHERE id=? AND thread_id=? AND owner=?')
        .get(row.notice_id, thread.id, owner);
      if (saved?.accepted) {
        this.db.prepare('DELETE FROM web_workspace_moves WHERE id=? AND notice_id=?').run(thread.id, row.notice_id);
        return;
      }
      // An accepted native message may have reached disk before the Worker could
      // store its RPC receipt. Read only this session and stop at the send time.
      if (saved && !thread.webOnly) {
        const { composedPrompt } = JSON.parse(String(saved.metadata)) as RuleMessage;
        let before: number | undefined, generation: string | undefined;
        do {
          const page = await this.rollouts.recent(thread.rolloutId || thread.id, 25, before, generation);
          const accepted = page.events.find(event => event.role === 'user' && event.text === composedPrompt);
          if (accepted) {
            this.ruleMessage(thread.id, owner, composedPrompt, accepted.turnId, accepted.itemId, true);
            return;
          }
          if (page.events.some(event => event.time && Date.parse(event.time) < Number(row.notice_at))) break;
          before = page.older ?? undefined;
          generation = page.generation;
        } while (before !== undefined);
      }
    }
    return { from: '~/' + defaultWorkspaceBase + '/' + row.source, to: '~/' + workspaceDirectory(String(row.destination), '') };
  }
  private compose(id: string, owner: string, body: any, cwd: string, snapshot?: RuleSnapshot, baseDirectory?: string,
    workspaceMigration?: { from: string; to: string }) {
    // Check when the message actually reaches Codex, after any earlier queued message.
    const cancelDirectory = baseDirectory === undefined && this.db.prepare(`SELECT 1 FROM web_rule_messages
      WHERE thread_id=? AND owner=? AND accepted=1 AND (output_directory_used=1 OR
        (output_directory_used IS NULL AND instr(metadata, ?) > 0)) LIMIT 1`).get(id, owner, legacyOutputDirectoryMarker);
    if (!snapshot && baseDirectory === undefined && !cancelDirectory && !workspaceMigration) return;
    return composeRules(snapshot ?? [], this.lastAppliedRules(id, owner),
      typeof body.messageText === 'string' ? body.messageText : body.text, body.text, cancelDirectory ? null : baseDirectory, cwd, workspaceMigration);
  }
  private saveRuleMessage(id: string, owner: string, metadata: RuleMessage | undefined, usedOutputDirectory: boolean, turnId?: string) {
    if (metadata) this.db.prepare('INSERT INTO web_rule_messages(id,thread_id,owner,turn_id,metadata,output_directory_used) VALUES(?,?,?,?,?,?)')
      .run(metadata.messageId, id, owner, turnId ?? null, JSON.stringify(metadata), Number(usedOutputDirectory));
  }
  private settleRule(metadata: RuleMessage | undefined, turnId?: string, accepted = true) {
    if (!metadata) return;
    if (accepted) {
      this.db.prepare('UPDATE web_rule_messages SET turn_id=COALESCE(?,turn_id),accepted=1 WHERE id=?').run(turnId ?? null, metadata.messageId);
      this.db.prepare('DELETE FROM web_workspace_moves WHERE notice_id=?').run(metadata.messageId);
    }
    else this.db.prepare('DELETE FROM web_rule_messages WHERE id=? AND accepted=0').run(metadata.messageId);
  }
  private async allocateDefaultWorkspace(root: string) {
    const reserved = this.db.prepare('SELECT 1 FROM web_session_default_workspaces WHERE directory=?');
    for (let time = Date.now(); ; time += 1000) {
      const fields = Object.fromEntries(workspaceClock.formatToParts(new Date(time)).map(part => [part.type, part.value]));
      const name = `${fields.year}${fields.month}${fields.day}-${fields.hour}${fields.minute}${fields.second}`;
      if (reserved.get(name)) continue;
      try { await mkdir(path.join(root, name), { mode: 0o700 }); return name; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
  }
  private async cwd(id?: string) {
    const selected = id ? this.db.prepare('SELECT directory FROM web_session_workspaces WHERE id=?').get(id) : undefined;
    if (selected?.directory) return resolveSessionWorkspace(this.config.homeDir, selected.directory);
    const dir = path.join(this.config.homeDir, defaultWorkspaceBase); await mkdir(dir, { recursive: true, mode: 0o700 });
    const s = await lstat(dir), real = await realpath(dir);
    requireValue(s.isDirectory() && !s.isSymbolicLink() && real.startsWith(await realpath(this.config.homeDir) + path.sep), '客户工作目录越界', 403);
    if (!id) return real;

    const lookup = this.db.prepare('SELECT directory FROM web_session_default_workspaces WHERE id=?');
    let name = lookup.get(id)?.directory;
    if (!name) {
      const allocated = await this.allocateDefaultWorkspace(real);
      try {
        const stored = this.db.prepare('INSERT INTO web_session_default_workspaces VALUES(?,?) ON CONFLICT(id) DO NOTHING').run(id, allocated);
        if (stored.changes) name = allocated;
      } finally {
        if (name !== allocated) await rmdir(path.join(real, allocated)).catch(() => {});
      }
      name ??= lookup.get(id)?.directory;
    }
    requireValue(typeof name === 'string' && /^\d{8}-\d{6}$/.test(name), '会话缺省工作区记录无效', 409);
    const target = path.join(real, name), info = await lstat(target);
    requireValue(info.isDirectory() && !info.isSymbolicLink() && await realpath(target) === target, '会话缺省工作区已变化', 409);
    return target;
  }
  private scopeImage(step: Progress) {
    const candidate = step.image;
    if (!candidate) return;
    delete step.image;
    const roots = { generated: path.join(this.config.homeDir, generatedPreviewRoot(this.config)), upload: this.config.uploadDir,
      workspace: path.join(this.config.homeDir, 'mydir/codex/workspace') } as const;
    for (const [source, root] of Object.entries(roots)) {
      if (!path.isAbsolute(candidate)) return;
      const relative = path.relative(root, candidate);
      if (!relative || path.isAbsolute(relative) || relative.split(path.sep).some(part => part === '..')) continue;
      if (source === 'workspace' && relative.split(path.sep).some(part => part.startsWith('.'))) continue;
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
        ...(event.prompt && event.turnId && this.questionAnswered(id, owner, event.turnId, event.prompt.id) &&
          { prompt: { ...event.prompt, resolved: true } }),
        ...(images?.length ? { attachments: this.uploadAttachments(images) } : {}) }];
    });
    if (!timeline) return { ...page, events: publicEvents };
    for (const event of publicEvents) if (event.step) {
      this.scopeImage(event.step);
      if (event.step.imageSource && event.step.imageState === 'completed') Object.assign(event.step, { imageHistory: event.id });
    }
    if (before !== undefined || cursor && !page.reset) return { ...page, events: publicEvents };
    const snapshots = this.db.prepare('SELECT snapshot FROM web_turns WHERE thread_id=? AND owner=? ORDER BY started DESC LIMIT ?').all(id, owner, newest === undefined ? 32 : 6);
    const turns = snapshots.reverse().map(row => {
      const snapshot = JSON.parse(String(row.snapshot)) as Live;
      return { ...snapshot, approvals: [], messages: snapshot.messages?.map(message => {
        if (message.prompt && snapshot.turnId && this.questionAnswered(id, owner, snapshot.turnId, message.prompt.id))
          return { ...message, prompt: { ...message.prompt, resolved: true } };
        return message;
      }) };
    });
    return { ...page, events: publicEvents, turns };
  }
  async log(id: string) {
    const t = await this.thread(id);
    return t.webOnly ? { text: '', truncated: false } : this.rollouts.log(t.rolloutId || id);
  }
  async pin(id: string, pinned: boolean) { await this.thread(id); this.db.prepare('INSERT INTO pins VALUES(?,?) ON CONFLICT(id) DO UPDATE SET pinned=excluded.pinned').run(id, pinned ? 1 : 0); return { ok: true }; }
  async rename(id: string, value: unknown) {
    requireValue(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 120 && !/[\x00-\x1f\x7f]/.test(value), '标题需为 1～120 个字符');
    const thread = await this.thread(id), title = value.trim();
    if (thread.pendingFirstTurn === 1 || thread.webOnly && thread.pendingFirstTurn == null && thread.title === '新会话') {
      this.db.prepare('INSERT INTO web_thread_titles VALUES(?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title').run(id, title);
      this.recordNativeName(thread.nativeId, title);
      this.outputChanged?.();
      return { title };
    }
    requireValue(thread.nativeId, '此会话缺少原生 ID，无法设置原生标题', 409);
    const active = this.jobs.get(id);
    const ownClient = !active?.live.busy;
    const cli = ownClient ? this.open(await this.cwd()) : active!.cli;
    try {
      await cli.ready;
      await cli.request('thread/name/set', { threadId: thread.nativeId, name: title });
      this.recordNativeName(thread.nativeId, title);
      this.db.prepare('INSERT OR IGNORE INTO web_title_migrated VALUES(?)').run(id);
      this.db.prepare('INSERT INTO web_thread_titles VALUES(?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title').run(id, title);
      this.outputChanged?.();
      return { title };
    } catch (error) { throw cliError(error); } finally { if (ownClient) cli.close(); }
  }
  private modelPreference(id: string) {
    const row = this.db.prepare('SELECT model,effort,fast,policy FROM web_model_preferences WHERE id=?').get(id) as
      { model: string; effort: string | null; fast: number; policy: ApprovalPolicy | null } | undefined;
    if (!row) return;
    const { policy, ...model } = row;
    return { ...model, ...(isApprovalPolicy(policy) ? { policy } : {}) };
  }
  async getPreferences(id: string, owner = '') {
    await this.thread(id);
    const directory = owner ? this.outputSelections(owner).get(id) : undefined;
    return { ...this.modelPreference(id), ...(directory !== undefined && { baseOutputDir: directory }) };
  }
  async savePreferences(id: string, body: any) {
    await this.thread(id);
    return this.writePreferences(id, body);
  }
  private writePreferences(id: string, body: any) {
    requireValue(typeof body?.model === 'string' && (body.model === '' || /^[a-zA-Z0-9_.:/-]{1,128}$/.test(body.model)), '模型标识无效');
    requireValue(body.effort === undefined || typeof body.effort === 'string' && /^[a-z]{1,20}$/.test(body.effort), '推理强度无效');
    requireValue(body.fast === undefined || typeof body.fast === 'boolean', '加速设置无效');
    requireValue(body.policy === undefined || isApprovalPolicy(body.policy), '审批策略无效');
    const original = this.modelPreference(id);
    this.db.prepare('INSERT INTO web_model_preferences(id,model,effort,fast,policy) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET model=excluded.model,effort=excluded.effort,fast=excluded.fast,policy=excluded.policy')
      .run(id, body.model, body.effort ?? null, body.fast === undefined ? original?.fast ?? 0 : Number(body.fast), body.policy ?? original?.policy ?? null);
    return this.modelPreference(id);
  }
  private async startThread(cli: Codex, cwd: string) {
    const r = await cli.request('thread/start', { cwd, approvalPolicy: 'on-request', sandbox: 'danger-full-access' });
    const nativeId = r.thread?.id;
    requireValue(typeof nativeId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(nativeId), 'CLI返回无效会话ID', 502);
    return nativeId as string;
  }
  private readonly creating = new Map<string, Promise<{ id: string }>>();
  async create(preferences?: unknown, owner?: string, requestKey?: string, baseOutputDir?: unknown) {
    const output = owner && baseOutputDir !== undefined ? await this.validateOutput(baseOutputDir) : undefined;
    if (!requestKey) return this.createThread(preferences, undefined, owner, output);
    const id = createHash('sha256').update('session-create:' + owner + ':' + requestKey).digest('hex');
    if (this.db.prepare('SELECT id FROM web_threads WHERE id=?').get(id)) return { id };
    const existing = this.creating.get(id);
    if (existing) return existing;
    const pending = this.createThread(preferences, id, owner, output).finally(() => this.creating.delete(id));
    this.creating.set(id, pending);
    return pending;
  }
  private async createThread(preferences?: unknown, requestedId?: string, owner?: string, output?: string) {
    const root = await this.cwd(), directory = await this.allocateDefaultWorkspace(root);
    const cwd = path.join(root, directory);
    let cli: Codex | undefined, registered = false;
    try {
      cli = this.open(cwd);
      await cli.ready;
      const nativeId = await this.startThread(cli, cwd);
      const id = requestedId ?? createHash('sha256').update('web:' + nativeId).digest('hex');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const created = new Date().toISOString();
        this.db.prepare('INSERT INTO web_threads(id,native_id,title,modified,pending_first_turn,created) VALUES(?,?,?,?,1,?)').run(id, nativeId, '新会话', created, created);
        this.db.prepare('INSERT INTO web_session_default_workspaces VALUES(?,?)').run(id, directory);
        if (preferences !== undefined) this.writePreferences(id, preferences);
        if (owner && output !== undefined) this.writeOutput(id, owner, output);
        this.db.exec('COMMIT');
        registered = true;
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
      if (output !== undefined) this.outputChanged?.();
      return { id };
    } catch (error) { throw cliError(error); }
    finally {
      cli?.close();
      if (!registered) await rmdir(cwd).catch(() => {});
    }
  }
  private removeIndex(id: string) {
    for (const table of ['web_threads', 'pins', 'web_model_preferences', 'web_thread_titles', 'web_title_migrated', 'web_session_workspaces', 'web_session_default_workspaces', 'web_workspace_moves', 'web_session_outputs']) this.db.prepare(`DELETE FROM ${table} WHERE id=?`).run(id);
    this.db.prepare('DELETE FROM web_turns WHERE thread_id=?').run(id);
    this.db.prepare('DELETE FROM web_rule_messages WHERE thread_id=?').run(id);
    this.db.prepare('DELETE FROM web_answered_questions WHERE id=?').run(id);
    this.jobs.delete(id);
    this.agentReferences.delete(id);
    this.index.delete(id);
    this.queued.delete(id);
    this.awaitingQuota.delete(id);
    this.outputChanged?.();
  }
  async hide(id: string) {
    const t = await this.thread(id);
    this.requireStableWorkspace(id);
    requireValue(!this.deleting.has(id), '会话正在删除', 409);
    requireValue(!this.jobs.get(id)?.live.busy && !this.compactions.has(id), '会话仍在处理中，请先停止', 409);
    this.db.prepare('INSERT OR IGNORE INTO hidden_threads(id,native_id) VALUES(?,?)').run(t.id, t.nativeId || null);
    this.outputChanged?.();
    return { ok: true };
  }
  async storageSessions() {
    const sessions = await this.list();
    return sessions.map(session => {
      const family = new Set<string>(session.nativeId ? [session.nativeId] : []);
      const descendants: typeof this.childThreads = [];
      for (const nativeId of family) {
        for (const child of this.childThreads) if (child.parentNativeId === nativeId && child.nativeId && !family.has(child.nativeId)) {
          family.add(child.nativeId); descendants.push(child);
        }
      }
      const bytes = Number(session.size ?? 0) + descendants.reduce((sum, child) => sum + child.size, 0);
      return { id: session.id as string, title: session.title as string, nativeId: session.nativeId as string,
        modified: session.modified as string, bytes, eligible: !!session.nativeId && !session.webOnly && !session.busy && !this.queued.get(session.id)?.length,
        version: createHash('sha256').update(JSON.stringify([session.generation, session.modified, bytes, descendants.map(child => [child.id, child.generation, child.modified, child.size])])).digest('hex'),
        descendants: descendants.map(child => ({ id: child.nativeId, title: child.agentName || child.nativeId, bytes: child.size })) };
    });
  }
  async remove(id: string, owner = '') {
    const saved = this.db.prepare('SELECT * FROM web_thread_cleanup WHERE id=? AND owner=?').get(id, owner);
    if (saved?.phase === 'done') return { ok: true };
    const t = saved ? undefined : await this.thread(id);
    this.requireStableWorkspace(id);
    requireValue(!this.deleting.has(id), '会话正在删除', 409);
    requireValue(!this.jobs.get(id)?.live.busy && !this.compactions.has(id) && !this.queued.get(id)?.length && !this.draining.has(id), '会话仍在处理中或有排队消息，请先停止并清空队列', 409);
    const nativeId = String(saved?.native_id ?? t?.nativeId ?? '');
    requireValue(nativeId, '旧会话缺少原生 ID。可以从 Web 列表移除，原始记录会保留。', 409);
    const descendants = saved ? JSON.parse(String(saved.descendants)) as string[] : [];
    if (!saved) {
      const family = new Set([nativeId]);
      for (let offset = 0; offset < family.size;) {
        const parent = [...family][offset++];
        for (const row of this.childThreads) if (row.parentNativeId === parent && row.nativeId) family.add(row.nativeId);
      }
      descendants.push(...[...family].slice(1));
      this.db.prepare("INSERT INTO web_thread_cleanup VALUES(?,?,?,?,'prepared',?)").run(id, owner, nativeId, JSON.stringify(descendants), Date.now());
    }
    this.deleting.add(id);
    let cli: Codex | undefined;
    try {
      if (saved?.phase !== 'native-deleted') {
        const family = new Set([nativeId, ...descendants].map(id => id.toLowerCase()));
        await this.retainUsageBeforeDelete?.(family);
        // Session deletion can proceed when image provenance could not be
        // recorded. Such files then remain ineligible for the image cleanup.
        await this.beforeNativeDelete?.(family).catch(() => {});
        cli = this.open(await this.cwd());
        await cli.ready;
        this.db.prepare("UPDATE web_thread_cleanup SET phase='calling' WHERE id=?").run(id);
        try { await cli.request('thread/delete', { threadId: nativeId }); }
        catch (error) {
          const missing = error instanceof Error && [
            'no rollout found for thread id ' + nativeId,
            'thread not found: ' + nativeId,
          ].includes(error.message);
          if (!missing) throw error;
          requireValue(t?.webOnly || saved?.phase === 'calling', '当前 Codex 找不到这条历史会话的原始记录，可以从 Web 列表移除。', 409);
        }
        // Check the original active rollout identities before clearing Web data, including known descendants.
        const remaining = (await this.rollouts.list()).filter(row => row.nativeId === nativeId || descendants.includes(row.nativeId ?? ''));
        requireValue(!remaining.length, 'Codex 仍报告原生会话文件，清理尚未确认，可再次核对', 409);
        this.db.prepare("UPDATE web_thread_cleanup SET phase='native-deleted' WHERE id=?").run(id);
      }
      for (const thread of [nativeId, ...descendants]) this.onNativeDeleted?.(thread, owner);
      const removedConfig = await this.rules?.deleteSession(id).then(() => true, () => false);
      if (removedConfig === false) throw new AppError(503, '原生会话已删除，规则配置清理未完成。可重试同一删除操作。', 'CLEANUP_PENDING');
      this.removeIndex(id);
      for (const thread of [nativeId, ...descendants]) { this.nativeNames.delete(thread); this.nativeNameRevisions.delete(thread); }
      this.db.prepare("UPDATE web_thread_cleanup SET phase='done' WHERE id=?").run(id);
      return { ok: true, warning: '已确认清理会话。无法确认独占的生成图片会保留，仅清理可核对的会话数据。' };
    } catch (error) {
      const translated = cliError(error);
      if (error instanceof CodexRpcError && error.code === -32601 || translated.statusCode === 501) {
        this.db.prepare("DELETE FROM web_thread_cleanup WHERE id=? AND phase='calling'").run(id);
        throw new AppError(501, '当前 Codex 版本不支持永久删除。可以从 Web 列表移除，原始记录会保留。');
      }
      if (translated.statusCode === 502) throw new AppError(502, 'Codex 未确认删除结果，请重试核对原生会话和残留。', 'CLEANUP_PENDING');
      throw translated;
    } finally { cli?.close(); this.deleting.delete(id); }
  }
  async models(owner = '') {
    const cli = this.open(await this.cwd());
    try {
      await cli.ready; const result = [], cursors = new Set<string>(); let cursor: string | undefined;
      do {
        const page = await cli.request('model/list', { includeHidden: false, limit: 50, ...(cursor ? { cursor } : {}) }); requireValue(Array.isArray(page.data), '模型列表无效', 502);
        for (const m of page.data) if (!m.hidden && typeof m.model === 'string') result.push({ model: m.model, label: m.displayName || m.model, efforts: (m.supportedReasoningEfforts || []).map((e: any) => e.reasoningEffort), defaultEffort: m.defaultReasoningEffort, isDefault: m.isDefault === true });
        cursor = page.nextCursor; requireValue(!cursor || typeof cursor === 'string' && !cursors.has(cursor) && cursors.size < 20, '模型分页无效', 502); if (cursor) cursors.add(cursor);
      } while (cursor);
      const defaultModel = lowestCostModel(result, this.modelPolicies.get(owner)?.disabled ?? []);
      return { models: result, defaultModel };
    } catch (error) { throw cliError(error); } finally { cli.close(); }
  }
  async quota(owner = '', credentialGeneration?: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const key = JSON.stringify([owner, credentialGeneration]);
    let reading = this.quotaReads.get(key);
    if (!reading || reading.controller.signal.aborted) {
      const controller = new AbortController();
      const result = this.readQuota(owner, credentialGeneration, controller.signal).finally(() => {
        if (this.quotaReads.get(key)?.controller === controller) this.quotaReads.delete(key);
      });
      reading = { controller, readers: 0, result };
      this.quotaReads.set(key, reading);
    }
    const { controller, result } = reading;
    reading.readers++;
    let cancel: (() => void) | undefined;
    try {
      if (!signal) return await result;
      return await new Promise<Awaited<QuotaRead['result']>>((resolve, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        void result.then(resolve, reject);
      });
    } finally {
      if (cancel) signal?.removeEventListener('abort', cancel);
      if (--reading.readers === 0) controller.abort();
    }
  }
  private async readQuota(owner: string, credentialGeneration: string | undefined, disconnected: AbortSignal) {
    const deadline = AbortSignal.timeout(23_000), signal = AbortSignal.any([disconnected, deadline]);
    const started = performance.now();
    let cli: Codex | undefined, stage = 'initialize';
    const cancel = () => cli?.close();
    try {
      const cwd = await this.cwd();
      signal.throwIfAborted();
      cli = this.open(cwd);
      signal.addEventListener('abort', cancel, { once: true });
      await cli.ready;
      signal.throwIfAborted();
      stage = 'account/read';
      const identity = await cli.request('account/read', { refreshToken: false });
      signal.throwIfAborted();
      const signedIn = Boolean(identity.account) || identity.requiresOpenaiAuth === false;
      if (!signedIn) {
        if (credentialGeneration) this.verifyAuthGeneration?.(credentialGeneration);
        return { ...quotaView({}), signedIn };
      }
      stage = 'account/rateLimits/read';
      const sampledAt = Date.now();
      const result = await cli.request('account/rateLimits/read');
      signal.throwIfAborted();
      if (credentialGeneration) this.verifyAuthGeneration?.(credentialGeneration);
      const workspace = identity?.workspaceRouting?.chatgptAccountId;
      requireValue(!workspace || !result?.accountId || workspace === result.accountId,
        'Codex 返回的额度与当前账号不一致，请刷新后重试', 409);
      if (this.usage && owner) {
        try { this.usage.snapshot(owner, usageIdentity(identity), result); }
        catch { /* Observation must not affect quota display. */ }
      }
      return { ...quotaView(result), signedIn, account: nativeAccountView(identity), officialPlan: quotaPlan(result, identity.account?.planType), sampledAt };
    } catch (error) {
      if (disconnected.aborted) throw new AppError(499, '额度请求已取消');
      if (deadline.aborted) {
        console.warn('Codex quota timed out (%s, %d ms)', stage, Math.round(performance.now() - started));
        const message = stage === 'account/rateLimits/read' ? 'Codex 未及时返回额度数据' :
          stage === 'account/read' ? 'Codex 未及时返回账号状态' : 'Codex 服务启动超时';
        throw new AppError(504, message + '，请稍后刷新', 'CODEX_QUOTA_TIMEOUT');
      }
      throw cliError(error);
    } finally { signal.removeEventListener('abort', cancel); cli?.close(); }
  }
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
          asyncQuestions: job.live.busy ? job.live.messages.flatMap(item => item.prompt && !item.prompt.native && !item.prompt.resolved ? [item.prompt] : []) : [],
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
    const current = this.live(id, owner), compaction = this.compactions.get(id);
    if (compaction?.owner === owner) return { ...current, contextCompacting: true, contextPercent: compaction.percent ?? ('contextPercent' in current ? current.contextPercent : undefined) };
    if ('contextPercent' in current && current.contextPercent !== undefined) return current;
    const thread = this.index.get(id);
    if (!thread || thread.webOnly) return current;
    const contextPercent = await this.rollouts.contextPercent(thread.rolloutId || id).catch(() => undefined);
    return { ...current, contextPercent };
  }
  async compact(id: string, owner: string) {
    const thread = await this.thread(id);
    this.requireStableWorkspace(id);
    requireValue(thread.nativeId && !thread.webOnly, '该会话还没有可压缩的上下文', 409);
    requireValue(!this.deleting.has(id) && !this.compactions.has(id) && !this.jobs.get(id)?.live.busy &&
      !this.queued.get(id)?.length && !this.draining.has(id) && !this.maintaining, '请等待当前会话处理完毕后再压缩', 409);
    const state: { owner: string; percent?: number; cli?: Codex } = { owner };
    this.compactions.set(id, state);
    try {
      return await this.runAuxiliary(async () => {
        const cwd = await this.cwd(id), cli = this.open(cwd);
        state.cli = cli;
        let finish: ((error?: Error) => void) | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let compacted = false;
        const completion = new Promise<void>((resolve, reject) => { finish = error => error ? reject(error) : resolve(); });
        void completion.catch(() => {});
        try {
          await cli.ready;
          await cli.request('thread/resume', { threadId: thread.nativeId, cwd, excludeTurns: true, approvalPolicy: 'never', sandbox: 'read-only' });
          cli.once('disconnect', error => finish?.(error));
          cli.on('notification', ({ method, params }) => {
            if (params?.threadId !== thread.nativeId) return;
            if (method === 'thread/tokenUsage/updated') {
              const usage = params.tokenUsage;
              state.percent = contextUsagePercent(usage?.last?.totalTokens, usage?.modelContextWindow);
            }
            if (method === 'thread/compacted' || method === 'item/completed' && params.item?.type === 'contextCompaction') compacted = true;
            if (method === 'turn/completed') {
              if (params.turn?.status === 'completed' && compacted) finish?.();
              else finish?.(new AppError(422, 'Codex 未能确认上下文压缩完成'));
            }
          });
          timer = setTimeout(() => finish?.(new AppError(504, '上下文压缩尚未确认完成')), 105_000);
          await cli.request('thread/compact/start', { threadId: thread.nativeId });
          await completion;
          const job = this.jobs.get(id);
          const contextPercent = state.percent ?? await this.rollouts.contextPercent(thread.rolloutId || id).catch(() => undefined);
          if (job?.owner === owner) { job.live.contextPercent = contextPercent; this.update(job); }
          return { ok: true, contextPercent };
        } finally { clearTimeout(timer); cli.close(); }
      });
    } catch (error) { throw cliError(error); }
    finally { this.compactions.delete(id); }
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
    requireValue(job?.live.busy && job.owner === owner, '问题已回答或不再有效', 409, 'QUESTION_RESOLVED');
    requireValue(body?.expectedTurnId === undefined || body.expectedTurnId === job.live.turnId, '当前回合已变化，请重新核对问题', 409);
    const answer = job.questions.answer(body?.id, body?.values);
    job.cli.resolveServerRequest(answer.id, { answers: answer.answers });
    const row = job.live.messages.find(item => item.prompt?.native && item.prompt.id === body.id);
    if (row?.prompt) row.prompt = { ...row.prompt, resolved: true };
    this.update(job);
    return { ok: true, state: this.live(id, owner) };
  }
  private questionAnswered(id: string, owner: string, turn: string, prompt: string) {
    return this.db.prepare('SELECT 1 FROM web_answered_questions WHERE id=? AND owner=? AND turn=? AND prompt=?').get(id, owner, turn, prompt);
  }
  private recordQuestionAnswer(id: string, owner: string, turn: string, prompt: string) {
    this.db.prepare('INSERT OR IGNORE INTO web_answered_questions VALUES(?,?,?,?)').run(id, owner, turn, prompt);
  }
  async send(id: string, body: any, images: string[], owner = '', snapshot?: RuleSnapshot, paid: boolean | 'rented' = false) {
    requireValue(!this.db.prepare("SELECT 1 FROM web_thread_cleanup WHERE id=? AND phase IN ('calling','native-deleted')").get(id),
      '会话正在等待删除结果核对', 409);
    const operation = typeof body.operation === 'string' ? body.operation : undefined;
    if (operation && this.meter?.didSend(owner, operation)) return { accepted: true, state: this.live(id, owner) };
    if (operation && this.queued.get(id)?.some(entry => entry.body.operation === operation) && body.mode === 'queue')
      return { accepted: true, queued: true, state: this.live(id, owner) };
    this.authorizeQuota?.(body.quotaPermit);
    const requested = Date.now();
    requireValue(!this.accountChanging, '当前运行环境正在切换 Codex 账号，请稍后重试', 409);
    const t = await this.thread(id); requireValue(t.nativeId, '此会话尚未识别原生ID，不能发送', 409);
    this.requireStableWorkspace(id);
    requireValue(!this.compactions.has(id), '正在压缩上下文，请稍后发送', 409);
    requireValue(typeof body?.text === 'string' && body.text.length <= 32_000 && (body.text.trim() || images.length), '请输入消息或选择图片');
    requireValue(body.mode === undefined || body.mode === 'queue' || body.mode === 'steer', '消息发送方式无效');
    if (owner && body.baseOutputDir === undefined && !this.migratedOutputs.has(owner)) this.outputSelections(owner);
    const output = body.baseOutputDir === undefined ? this.storedOutput(id, owner) : body.baseOutputDir;
    requireValue(output == null || this.outputDirectory, '当前运行环境不支持指定基准目录');
    const baseDirectory = output == null ? undefined : await this.outputDirectory!(output);
    const policy = body.policy ?? this.modelPreference(id)?.policy ?? 'request';
    requireValue(body.fast === undefined || typeof body.fast === 'boolean', '推理速度无效');
    requireValue(isApprovalPolicy(policy), '审批策略无效');
    const prepared = snapshot ?? await this.rules?.snapshot(id);
    requireValue(!this.maintaining, '该运行环境正在维护，请稍后重试', 409);
    requireValue(!this.accountChanging, '当前运行环境正在切换 Codex 账号，请稍后重试', 409);
    if (body.authGeneration !== undefined) this.verifyAuthGeneration?.(body.authGeneration);
    this.requireStableWorkspace(id);
    const inputs = (metadata?: RuleMessage) => [
      ...(metadata || body.text ? [{ type: 'text', text: metadata?.composedPrompt ?? body.text }] : []),
      ...images.map(image => ({ type: 'localImage', path: image })),
    ];
    const userText = body.messageText ?? body.text;
    const running = this.jobs.get(id);
    const requestedFast = body.fast ?? Boolean(this.modelPreference(id)?.fast);
    if (body.mode === 'queue' || body.mode === 'steer')
      checkModelPolicy(this.modelPolicies.get(owner) ?? openModelPolicy, undefined, undefined, requestedFast);
    if (body.mode === 'steer') {
      requireValue(running?.live.busy && running.owner === owner && running.live.turnId && running.live.turnId === body.expectedTurnId,
        '当前回合已变化，可以改为排队或重新发送', 409);
      checkModelPolicy(this.modelPolicies.get(owner) ?? openModelPolicy, running.selection.model, running.selection.effort, running.selection.fast);
      requireValue(body.policy === undefined || running.policy === policy, '插队沿用当前回合的审批策略；要使用新策略，请排队发送', 409);
      if (prepared?.length) await this.rules?.verify(prepared);
      requireValue(running.live.busy && running.live.turnId === body.expectedTurnId && !this.accountChanging, '当前回合已变化，请重新发送', 409);
      const turnId = running.live.turnId;
      const metadata = this.compose(id, owner, body, running.cwd, prepared, baseDirectory);
      const messageId = metadata?.messageId ?? randomUUID();
      const row: Followup = { id: messageId, text: userText, attachments: this.uploadAttachments(images, body.references),
        order: 0, awaitingNativeId: true, ...(metadata && { ruleMessage: metadata }) };
      const question = body.questionId === undefined ? undefined : running.live.messages.find(item =>
        item.prompt?.id === body.questionId && !item.prompt?.resolved && !item.prompt?.native);
      if (body.questionId !== undefined) requireValue(question, '问题已回答或不再有效', 409, 'QUESTION_RESOLVED');
      running.steers.set(messageId, { text: metadata?.composedPrompt ?? body.text, images, row });
      this.saveRuleMessage(id, owner, metadata, baseDirectory !== undefined, turnId);
      const prompt = question?.prompt;
      if (question) delete question.prompt;
      const previousProgress = running.lastProgress;
      try {
        this.authorizeQuota?.(body.quotaPermit);
        const receipt = await running.turnRequest('turn/steer', { threadId: t.nativeId, expectedTurnId: turnId, input: inputs(metadata), clientUserMessageId: messageId });
        requireValue(receipt?.turnId === turnId, 'Codex 返回的插队回合与当前回合不一致，请核对发送结果', 409);
      } catch (error) {
        // A native user item in this turn proves delivery even if the RPC reply was lost.
        if (row.awaitingNativeId) {
          if (question && running.live.busy) question.prompt = prompt;
          running.steers.delete(messageId);
          this.settleRule(metadata, undefined, false);
          throw cliError(error);
        }
      }
      this.settleRule(metadata, turnId);
      if (question && prompt) {
        this.recordQuestionAnswer(id, owner, turnId, prompt.id);
        question.prompt = { ...prompt, resolved: true };
      }
      if (operation) {
        this.meter?.record(owner, id, turnId, operation, 'sent', operation + ':sent', requested);
        if (running.live.busy) running.metered.add(operation);
        else this.meter?.record(owner, id, turnId, operation, 'release', operation + ':release');
      }
      if (!row.order) {
        row.order = running.nextOrder();
        (running.live.followups ??= []).push(row);
      }
      running.steerAccepted(previousProgress);
      this.update(running);
      return { accepted: true, steered: true, state: this.live(id, owner) };
    }
    if (body.mode === 'queue' && body.expectedTurnId !== undefined)
      requireValue(!running?.live.busy && (!running || running.owner === owner && running.live.turnId === body.expectedTurnId),
        '当前回合已变化，请重新核对问题', 409);
    if (body.mode === 'queue' && body.questionId !== undefined) {
      requireValue(typeof body.questionId === 'string' && body.questionId.length <= 256 && typeof body.expectedTurnId === 'string' && body.expectedTurnId.length <= 128,
        '问题标识无效');
      requireValue(!this.questionAnswered(id, owner, body.expectedTurnId, body.questionId), '问题已回答或不再有效', 409, 'QUESTION_RESOLVED');
    }
    if (body.mode === 'queue' && running?.live.busy) {
      requireValue(running.owner === owner, '该会话正在由其它连接处理', 409);
      const pending = this.queued.get(id) ?? [];
      requireValue(pending.length < 8, '最多可以排队 8 条消息', 409);
      pending.push({ id: randomUUID(), owner, body: { text: body.text, messageText: body.messageText, references: body.references,
        model: body.model, effort: body.effort, policy, fast: body.fast, operation, baseOutputDir: output ?? null,
        authGeneration: body.authGeneration }, images, rules: prepared });
      if (operation) this.meter?.record(owner, id, '', operation, 'queued', operation + ':queued', requested);
      this.queued.set(id, pending);
      this.update(running);
      return { accepted: true, queued: true, state: this.live(id, owner) };
    }
    requireValue(!this.jobs.get(id)?.live.busy && !this.compactions.has(id), '该会话正在处理，请稍后再发送', 409);
    const preference = this.modelPreference(id);
    const selectedModel = preference?.model || body.model || undefined;
    const effort = preference ? preference.effort ?? undefined : body.effort;
    const catalog = await this.models(owner);
    const modelId = selectedModel ?? catalog.defaultModel;
    requireValue(modelId || !catalog.models.length, '当前模型缺少可用费率，请手动选择模型');
    const model = catalog.models.find(m => m.model === modelId);
    requireValue(modelId === undefined || model, '所选模型不可用，请重新选择模型');
    requireValue(effort === undefined || model?.efforts.includes(effort), '所选模型不支持该推理强度');
    const selectedWorkspace = this.workspaceBinding(id);
    const cwd = await this.cwd(id);
    const effectiveRules = this.modelPolicies.get(owner) ?? openModelPolicy;
    const effectiveEffort = effort ?? model?.defaultEffort;
    const fast = body.fast ?? (preference ? Boolean(preference.fast) : undefined);
    checkModelPolicy(effectiveRules, modelId, effectiveEffort, fast);
    if (effectiveRules.disabled.length) requireValue(model && effectiveEffort, '该账号需要选择明确的模型和推理强度', 403);
    requireValue(!this.deleting.has(id) && this.index.has(id) &&
      !this.db.prepare('SELECT id FROM hidden_threads WHERE id=?').get(id), '会话已移除或正在删除', 409);
    requireValue(!this.jobs.get(id)?.live.busy && !this.compactions.has(id), '该会话正在处理，请稍后再发送', 409);
    this.requireStableWorkspace(id);
    requireValue(this.workspaceBinding(id) === selectedWorkspace, '会话工作区已变化，请重新发送', 409);
    requireValue(!this.maintaining, '该运行环境正在维护，请稍后重试', 409);
    this.checkCapacity(Boolean(paid));
    if (body.authGeneration !== undefined) this.verifyAuthGeneration?.(body.authGeneration);
    const cli = this.open(cwd);
    let nativeId = t.nativeId;
    let metadata: RuleMessage | undefined;
    let workspaceNotice: Awaited<ReturnType<Conversations['pendingWorkspaceNotice']>>;
    let startStage = 'initialize', oversizedFrame = false;
    let preparing = true, turnCalls = 0, drainNext = false;
    let steeredAt = 0, stopAcknowledgedAt = 0, checkingTurn = false, timer: NodeJS.Timeout | undefined, stopping = false, nativeIdle = false;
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
    const updateMessage = (itemId: string, text: string, done: boolean, phase?: string) => {
      let message = live.messages.find(message => message.id === itemId);
      if (!message) {
        message = { id: itemId, text: '', done: false, order: ++order };
        live.messages.push(message);
        if (live.messages.length > 32) live.messages.shift();
      }
      if (!message.done) {
        message.text = (done ? text || message.text : message.text + text).slice(0, 512 * 1024);
        message.done = done;
        if (done && phase === 'final_answer') {
          message.phase = phase;
          message.order = ++order;
        }
      }
    };
    const previous = this.jobs.get(id);
    let usageContext: ReadContext | undefined;
    const rememberUsage = () => {
      if (!usageContext || !live.turnId) return;
      try { this.usage?.remember(live.turnId, usageContext); } catch { /* Statistics cannot stop a turn. */ }
    };
    const meterStart = () => {
      if (!live.turnId) return;
      rememberUsage();
      this.meter?.record(owner, id, live.turnId, operation, 'start', live.turnId + ':start', requested, paid === 'rented' ? 2 : paid ? 1 : 0);
      if (operation) this.meter?.record(owner, id, live.turnId, operation, 'sent', operation + ':sent', requested);
    };
    const releaseClient = () => {
      if (live.busy || preparing || turnCalls) return;
      cli.close();
      if (drainNext) {
        drainNext = false;
        setImmediate(() => { if (this.jobs.has(id)) void this.drain(id); });
      }
    };
    const finish = (error?: string, drain = true) => {
      if (!live.busy) return;
      clearTimeout(timer);
      live.busy = false; live.status = error ? '未完成' : '已完成'; live.error = error;
      if (live.turnId) {
        try { this.usage?.finish(live.turnId); } catch { /* Statistics cannot stop a turn. */ }
        this.meter?.record(owner, id, live.turnId, operation, 'finish', live.turnId + ':finish', Date.now(), error ? 2 : 1);
        for (const key of job.metered) this.meter?.record(owner, id, live.turnId, key, 'release', key + ':release');
      }
      for (const step of live.progress) {
        if (step.imageState === 'running') step.imageState = 'failed';
        step.done = true;
      }
      this.update(job);
      if (live.turnId) try {
        this.db.prepare('INSERT OR REPLACE INTO web_turns VALUES (?,?,?,?,?)').run(id, owner, live.turnId, live.startedAt!, JSON.stringify(live));
        this.db.prepare('DELETE FROM web_turns WHERE thread_id=? AND owner=? AND turn_id NOT IN (SELECT turn_id FROM web_turns WHERE thread_id=? AND owner=? ORDER BY started DESC LIMIT 32)').run(id, owner, id, owner);
      } catch { live.error ??= '回复已处理，操作进度未能保存。'; }
      drainNext = !error && drain;
      releaseClient();
    };
    const finished = (status: string) => finish(status === 'completed' ? undefined : status === 'interrupted' ?
      'Codex 回合已停止，已保留消息和排队任务。' : 'Codex处理未完成，请检查客户会话或稍后重试');
    const checkTurnLater = (delay = turnSanityInterval) => {
      if (!live.busy || !live.turnId) return;
      clearTimeout(timer);
      timer = setTimeout(() => void checkTurn(), delay).unref();
    };
    const checkTurn = async () => {
      const turnId = live.turnId;
      if (checkingTurn || !live.busy || !turnId) return;
      checkingTurn = true;
      try {
        const outcome = await this.rollouts.turnOutcome(nativeId, turnId, t.rolloutId).catch(() => undefined);
        if (!live.busy || live.turnId !== turnId) return;
        if (outcome) {
          // Rollouts are writable by this Linux user. Require an App Server
          // idle state before a record can end a turn and release its slot.
          const snapshot = nativeIdle ? undefined : await cli.request('thread/read', { threadId: nativeId, includeTurns: false },
            { timeoutMs: 2500, keepOpenOnTimeout: true }).catch(() => undefined);
          if (!live.busy || live.turnId !== turnId) return;
          if (nativeIdle || snapshot?.thread?.id === nativeId && snapshot.thread.status?.type === 'idle') { finished(outcome); return; }
        }
        if (stopAcknowledgedAt && Date.now() - stopAcknowledgedAt >= 10_000) {
          finish('Codex 未确认回合停止，已关闭该回合的连接。消息和排队任务已保留。');
          return;
        }
        if (steeredAt && Date.now() - Math.max(steeredAt, job.lastProgress) >= 60_000 &&
            !stopping && !live.contextCompacting && !job.approvals.views().length && !job.questions.views().length &&
            !live.progress.some(step => !step.done && step.label !== '正在处理' && step.label !== '思考摘要') &&
            live.status !== prolongedSteerWaitStatus) {
          live.status = prolongedSteerWaitStatus;
          this.update(job);
        }
      } finally {
        checkingTurn = false;
        checkTurnLater(stopAcknowledgedAt ? 1000 : turnSanityInterval);
      }
    };
    const turnRequest = async (method: string, params: unknown) => {
      turnCalls++;
      try { return await cli.request(method, params); }
      finally {
        turnCalls--;
        // Let the caller apply the receipt before releasing a finished client.
        if (!live.busy) setImmediate(releaseClient);
      }
    };
    const stop = async () => {
      const turnId = live.turnId;
      if (!live.busy || !turnId || stopping) return;
      stopping = true;
      try {
        await turnRequest('turn/interrupt', { threadId: nativeId, turnId });
        if (live.busy) {
          stopAcknowledgedAt = Date.now();
          live.status = '正在停止 Codex 回合';
          this.update(job);
        }
        checkTurnLater(250);
      } catch (error) {
        stopping = false;
        if (live.busy) throw cliError(error);
      }
    };
    let quotaCloseState: 'sending' | 'sent' | undefined;
    const quotaClose = async () => {
      const turnId = live.turnId;
      if (!live.busy || !turnId || stopping || quotaCloseState) return;
      quotaCloseState = 'sending';
      const requestId = randomUUID();
      try {
        turnCalls++;
        const reply = await cli.request('turn/steer', { threadId: nativeId, expectedTurnId: turnId, clientUserMessageId: requestId,
          input: [{ type: 'text', text: proQuotaStopText }] }, { timeoutMs: 10_000, keepOpenOnTimeout: true });
        quotaCloseState = 'sent';
        if (reply?.turnId !== turnId) console.warn('Codex quota finish did not confirm the expected native turn');
      } catch (error) {
        if (error instanceof CodexRpcError) {
          // A definite rejection can be retried. A missing response could follow acceptance.
          quotaCloseState = undefined;
          console.warn('Codex quota finish rejected by App Server (%s)', error.code ?? 'unknown');
        } else {
          quotaCloseState = 'sent';
          console.warn('Codex quota finish delivery could not be confirmed');
        }
      } finally {
        turnCalls--;
        releaseClient();
      }
    };
    const job = { owner, policy, live, cli, cwd, paid: Boolean(paid), selection: { model: modelId, effort: effectiveEffort, fast },
      metered: new Set(operation ? [operation] : []), approvals: new Approvals(), questions: new UserInputs(), listeners: new Set<() => void>(), nextOrder: () => ++order,
      steers: new Map<string, SteerReceipt>(), lastProgress: Date.now(), turnRequest, stop, quotaClose,
      steerAccepted: (previousProgress: number) => {
        if (!live.busy || stopping) return;
        steeredAt = Date.now();
        if (job.lastProgress === previousProgress) live.status = steerWaitStatus;
      } };
    this.jobs.set(id, job);
    cli.on('frameDropped', () => { oversizedFrame = true; checkTurnLater(250); });
    cli.on('notification', ({ method, params: p }) => {
      if (method === 'account/rateLimits/updated' && usageContext) {
        try { this.usage?.snapshot(owner, usageContext, p); } catch { /* Keep notifications independent. */ }
      }
      if (method === 'model/rerouted' && usageContext && p?.threadId === nativeId) {
        usageContext.rerouted = true;
        rememberUsage();
      }
      if (method === 'thread/name/updated' && p?.threadId === nativeId && typeof p.threadName === 'string' && p.threadName.trim())
        this.recordNativeName(nativeId, p.threadName);
      const turnId = p?.turnId ?? p?.turn?.id;
      if (!live.busy || p?.threadId !== nativeId || (live.turnId && turnId && turnId !== live.turnId)) return;
      if (method === 'thread/status/changed') {
        nativeIdle = p.status?.type === 'idle';
        if (nativeIdle) checkTurnLater(250);
        return;
      }
      if (method === 'thread/tokenUsage/updated') {
        const usage = p.tokenUsage, budget = usage?.modelContextWindow, used = usage?.last?.totalTokens;
        if (usageContext && turnId) {
          try { this.usage?.observe(nativeId, turnId, usageContext, usage); } catch { /* Keep the live task independent. */ }
        }
        if (Number.isSafeInteger(budget) && budget > 0 && Number.isSafeInteger(used) && used >= 0)
          live.contextPercent = Math.min(100, Math.round(100 * used / budget));
      } else if (method === 'serverRequest/resolved') { job.approvals.resolved(p.requestId); job.questions.resolved(p.requestId); }
      else if (method === 'turn/started') { nativeIdle = false; live.status = '正在处理'; live.turnId = p.turn?.id; meterStart(); checkTurnLater(); }
      else if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
        if (!stopping) live.status = '正在回复';
        job.lastProgress = Date.now();
        updateMessage(typeof p.itemId === 'string' ? p.itemId : 'reply', p.delta, false);
      } else if (method === 'item/completed' && p.item?.type === 'agentMessage' && typeof p.item.id === 'string' &&
        (typeof p.item.text === 'string' || p.item.delivery === 'async')) {
        const phase = p.item.phase;
        const messageText = typeof p.item.text === 'string' ? p.item.text : '';
        if (!stopping) live.status = '正在处理';
        job.lastProgress = Date.now();
        updateMessage(p.item.id, messageText, true, phase);
        const prompt = asyncPrompt(p.item);
        const message = live.messages.find(item => item.id === p.item.id);
        if (prompt && message) message.prompt = live.turnId && this.questionAnswered(id, owner, live.turnId, prompt.id) ? { ...prompt, resolved: true } : prompt;
        if (operation && live.turnId && messageText.trim() && ['commentary', 'partial_answer', 'final_answer'].includes(phase))
          this.meter?.record(owner, id, live.turnId, operation, phase === 'final_answer' ? 'final' : 'commentary', live.turnId + ':reply:' + p.item.id);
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
      } else if (method === 'turn/completed') { finished(p.turn?.status); return; }
      else {
        const progress = applyProgress(live.progress, method, p, ++order);
        if (!progress) return;
        const operation = live.progress.find(step => step.id === p.item?.id);
        if (operation?.agent || operation?.agents?.length) {
          const known = this.agentReferences.get(id) ?? new Map<string, { name: string; state: string }>();
          for (const agent of [...(operation.agent ? [operation.agent] : []), ...(operation.agents ?? [])]) {
            if (agent.id === nativeId) continue;
            const name = agent.name.split('/').filter(Boolean).at(-1) || known.get(agent.id)?.name || '';
            known.set(agent.id, { name, state: agent.state });
          }
          this.agentReferences.set(id, known);
        }
        if (p.item?.type === 'imageView' || isNativeImageGeneration(p.item) && method === 'item/completed') {
          const step = live.progress.find(item => item.id === p.item.id);
          if (step) this.scopeImage(step);
        }
        job.lastProgress = Date.now();
        if (!stopping) live.status = '正在处理';
      }
      if (p.item?.type === 'contextCompaction' && (method === 'item/started' || method === 'item/completed'))
        live.contextCompacting = method === 'item/started';
      this.update(job);
    });
    cli.on('serverRequest', (request: ServerRequest) => {
      const p = request.params;
      if (!live.busy || p?.threadId !== nativeId || (live.turnId && p.turnId !== live.turnId)) {
        cli.rejectServerRequest(request.id);
        return;
      }
      if (job.questions.add(request)) {
        const prompt = job.questions.views().at(-1)!;
        live.messages.push({ id: 'question:' + prompt.id, text: '', prompt, done: true, order: job.nextOrder() });
      } else if (!(policy !== 'full' && job.approvals.add(request))) {
        cli.rejectServerRequest(request.id);
        return;
      }
      this.update(job);
    });
    cli.once('disconnect', error => {
      if (live.busy) finish(error?.message?.startsWith('CLI process exited') ? 'Codex 进程已退出，已保留收到的回复，请检查会话后重试' : 'Codex 连接中断，已保留收到的回复，请检查会话后重试');
    });
    try {
      await cli.ready;
      startStage = 'account/read';
      const identity = await cli.request('account/read', { refreshToken: false });
      requireValue(identity.account || identity.requiresOpenaiAuth === false, '该运行环境没有可用的 Codex 登录状态，请在工作台登录', 409);
      usageContext = { ...usageIdentity(identity), owner, requested: modelId ?? '',
        modelLabel: typeof model?.label === 'string' ? model.label.slice(0, 150) : undefined,
        effort: effectiveEffort ?? '', speed: fast === false ? 'standard' : '', rerouted: false };
      try {
        startStage = 'thread/resume';
        if (!t.webOnly) {
          const saved = await cli.request('thread/read', { threadId: nativeId, includeTurns: false });
          requireValue(!saved?.thread || saved.thread.id === nativeId, '原生会话标识不一致，已保留原会话', 409);
        }
        const resumed = await cli.request('thread/resume', { threadId: nativeId, cwd, excludeTurns: true, approvalPolicy: 'on-request', sandbox: 'danger-full-access' });
        requireValue(!resumed?.thread || resumed.thread.id === nativeId, '原生会话标识不一致，已保留原会话', 409);
      } catch (error) {
        // The native rollout may not exist until the first turn. Only recover a Web draft with that exact response.
        const isDraft = t.webOnly && (t.pendingFirstTurn === 1 || (t.pendingFirstTurn == null && t.title === '新会话'));
        if (!isDraft || !(error instanceof Error) || error.message !== 'no rollout found for thread id ' + nativeId) throw error;
        startStage = 'thread/start';
        nativeId = await this.startThread(cli, cwd);
        this.db.prepare('UPDATE web_threads SET native_id=?,pending_first_turn=1 WHERE id=?').run(nativeId, id);
      }
      startStage = 'prepare';
      if (prepared?.length) await this.rules?.verify(prepared);
      workspaceNotice = await this.pendingWorkspaceNotice(t, owner);
      metadata = this.compose(id, owner, body, cwd, prepared, baseDirectory, workspaceNotice);
      this.saveRuleMessage(id, owner, metadata, baseDirectory !== undefined);
      if (workspaceNotice && metadata) this.db.prepare('UPDATE web_workspace_moves SET notice_id=?,notice_at=? WHERE id=?')
        .run(metadata.messageId, Date.now(), id);
      this.authorizeQuota?.(body.quotaPermit, identity.account?.planType);
      startStage = 'turn/start';
      const result = await cli.request('turn/start', { threadId: nativeId, cwd, input: inputs(metadata), approvalPolicy: policy === 'request' ? 'on-request' : 'never',
        sandboxPolicy: policy === 'readonly' ? { type: 'readOnly', networkAccess: false } : { type: 'externalSandbox', networkAccess: 'enabled' },
        ...(metadata && { clientUserMessageId: metadata.messageId }),
        ...(modelId ? { model: modelId } : {}), ...(effort || effectiveRules.disabled.length ? { effort: effectiveEffort } : {}),
        ...(effectiveRules.fastDisabled || fast !== undefined ? { serviceTierForTurn: fast ? 'fast' : 'default' } : {}) });
      live.turnId = result.turn?.id || live.turnId;
      meterStart();
      checkTurnLater();
      if (!live.busy && operation && live.turnId)
        this.meter?.record(owner, id, live.turnId, operation, 'release', operation + ':release');
      this.settleRule(metadata, live.turnId);
      if (body.mode === 'queue' && typeof body.questionId === 'string' && typeof body.expectedTurnId === 'string')
        this.recordQuestionAnswer(id, owner, body.expectedTurnId, body.questionId);
      confirmUserMessage();
      this.update(job);
      this.db.prepare('UPDATE web_threads SET title=CASE WHEN title=? THEN ? ELSE title END,modified=?,pending_first_turn=0 WHERE id=?').run('新会话', body.text.trim().slice(0, 70) || '图片会话', new Date().toISOString(), id);
      if (t.pendingFirstTurn === 1 || t.webOnly && t.pendingFirstTurn == null) {
        const saved = this.db.prepare('SELECT title FROM web_thread_titles WHERE id=?').get(id)?.title;
        if (typeof saved === 'string') {
          try {
            const revision = this.nativeNameRevisions.get(nativeId);
            await cli.request('thread/name/set', { threadId: nativeId, name: saved });
            if (this.nativeNameRevisions.get(nativeId) === revision) {
              this.recordNativeName(nativeId, saved);
              this.db.prepare('INSERT OR IGNORE INTO web_title_migrated VALUES(?)').run(id);
            }
          } catch { /* The turn was accepted. Native title reconciliation retries on the next list. */ }
        }
      }
      return { accepted: true, state: this.live(id, owner) };
    } catch (error) {
      // A transport failure may follow a successful admission. Keep the receipt
      // candidate until the next attempt can check the durable native history.
      if (!workspaceNotice || startStage !== 'turn/start' || error instanceof CodexRpcError) this.settleRule(metadata, undefined, false);
      const translated = cliError(error);
      const errorKind = error instanceof CodexRpcError ? 'RPC_' + (error.code ?? 'UNKNOWN') :
        error instanceof Error && error.message === 'CLI timeout' ? 'TIMEOUT' : 'FAILED';
      const failure = translated.statusCode === 502 && startStage === 'thread/resume'
        ? new AppError(502, oversizedFrame ? '原会话恢复响应过大，输入和会话记录已保留' :
          errorKind === 'TIMEOUT' ? 'Codex 恢复原会话超时，输入和会话记录已保留' :
          'Codex 无法恢复原会话，输入和会话记录已保留', 'CODEX_RESUME_FAILED') : translated;
      if (translated.statusCode === 502) console.warn('Codex request failed (%s, %s, oversized=%s)', startStage, errorKind, oversizedFrame);
      const started = !!live.turnId;
      if (!started && startStage !== 'turn/start' && operation &&
          !this.queued.get(id)?.some(entry => entry.body.operation === operation))
        this.meter?.record(owner, id, '', operation, 'release', operation + ':release');
      finish(started ? failure.message : undefined, false);
      if (!started) {
        if (previous) this.jobs.set(id, previous);
        else this.jobs.delete(id);
      }
      throw failure;
    } finally {
      preparing = false;
      releaseClient();
    }
  }
  paidTurnRunning(id: string, owner: string, turn: string) {
    const job = this.jobs.get(id);
    return job?.owner === owner && job.live.turnId === turn && job.live.busy;
  }
  private async drain(id: string, quotaPermit?: unknown) {
    const pending = this.queued.get(id), next = pending?.[0];
    if (!next || this.draining.has(id)) return;
    if (quotaPermit === undefined && this.deferQuotaQueue?.()) { this.awaitingQuota.add(id); return; }
    this.awaitingQuota.delete(id);
    this.draining.add(id);
    try {
      await this.send(id, { ...next.body, quotaPermit }, next.images, next.owner, next.rules);
      pending!.shift();
      if (!pending!.length) this.queued.delete(id);
      const job = this.jobs.get(id);
      if (job) this.update(job);
    } catch (error) {
      const job = this.jobs.get(id);
      if (job && !job.live.busy) { job.live.error ??= error instanceof AppError ? error.message : '队列暂未发送，请核对会话。'; this.update(job); }
    } finally { this.draining.delete(id); }
  }
  async controlQueue(id: string, operation: unknown, owner: string, entryId?: unknown, expectedTurnId?: unknown, quotaPermit?: unknown) {
    const job = this.jobs.get(id);
    requireValue(job?.owner === owner, '没有可操作的排队消息', 404);
    requireValue(!this.draining.has(id), '队列正提交下一条，请稍后操作', 409);
    if (operation === 'clear') {
      for (const queued of this.queued.get(id) ?? []) {
        const key = queued.body.operation;
        if (key) this.meter?.record(owner, id, '', key, 'release', key + ':release');
      }
      this.queued.delete(id);
      this.awaitingQuota.delete(id);
      this.update(job);
    } else if (operation === 'retry') {
      requireValue(!job.live.busy, '当前回合仍在执行', 409);
      this.authorizeQuota?.(quotaPermit);
      await this.drain(id, quotaPermit);
    } else if (operation === 'withdraw') {
      const pending = this.queued.get(id);
      const entry = pending?.find(item => item.owner === owner && item.id === entryId);
      requireValue(entry, '排队消息已变化或开始发送', 409);
      pending!.splice(pending!.indexOf(entry), 1);
      if (!pending!.length) this.queued.delete(id);
      const key = entry.body.operation;
      if (key) this.meter?.record(owner, id, '', key, 'release', key + ':release');
      this.update(job);
      const attachments = this.uploadAttachments(entry.images, entry.body.references);
      return { text: entry.body.messageText ?? entry.body.text, attachments, baseOutputDir: entry.body.baseOutputDir };
    } else if (operation === 'steer') {
      const pending = this.queued.get(id);
      const entry = pending?.find(item => item.owner === owner && item.id === entryId);
      requireValue(entry && job.live.busy && job.live.turnId && job.live.turnId === expectedTurnId, '排队消息或当前回合已变化', 409);
      this.draining.add(id);
      try {
        await this.send(id, { ...entry.body, mode: 'steer', expectedTurnId, quotaPermit }, entry.images, owner, entry.rules);
        const index = pending!.indexOf(entry);
        if (index >= 0) pending!.splice(index, 1);
        if (!pending!.length) this.queued.delete(id);
        this.update(job);
      } finally { this.draining.delete(id); }
      if (!job.live.busy && !job.live.error) setImmediate(() => { void this.drain(id); });
    } else throw new AppError(400, '未知队列操作');
    return { ok: true };
  }
  async stop(id: string, owner = '') { const job = this.jobs.get(id); if (job?.owner === owner) await job.stop(); return { ok: true }; }
  close() {
    for (const { cli } of this.jobs.values()) cli.close();
    for (const { cli } of this.compactions.values()) cli?.close();
    for (const { controller } of this.quotaReads.values()) controller.abort();
    this.jobs.clear(); this.db.close();
  }
}
