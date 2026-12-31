import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { artifactCanRetry, artifactPending, type Artifact, type Batch, type Credit, type Task, type WorkflowStore } from './store.js';
import { CoreHttp, CoreResponseError } from './core-http.js';
import { enabledFor, need, overrideKeys, template, WorkflowError, type GateAction, type InstanceConfig, type ModelOption, type SlotChoice, type Template, type Settings } from './config.js';
import { ImageWorkflow } from './images.js';
import { applySteps } from './steps.js';

type Wallet = { balance: number; available: number; frozen: number };
type Quote = {
  wallet: Wallet; billing: { messages: number; transfer: number; zip: number; slots: number; messageHold: number };
  storage: { remaining: number }; slots: unknown; publicSlots: unknown; slotPrices: { reserve: number; immediate: number }; version: number;
};
type Reservation = { id: string; state: string; requested: number; failure?: string };
const ended = new Set(['done', 'stopped', 'failed']);
const waiting = new Set(['starting', 'running', 'slot']);
const reserveWait = 30_000;
const errorMessage = (error: unknown) => error instanceof CoreResponseError ? error.message : '接口请求未完成，等待恢复';
const day = 86_400_000;
const finishText = '当前工作流因 Web 客户账号可欠费额度即将达到上限，正在执行收尾。请不要扩展或开始新的批量生产任务。请保存已经完成的有效产物，等待正在写入的文件完成。保留已有成果，报告已完成、未完成和失败事项，列出实际产物路径，随后正常结束本轮。';

export class WorkflowEngine {
  readonly images: ImageWorkflow;
  private readonly locks = new Map<number, Promise<unknown>>();
  private ticking?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private lastCleanup = 0;
  constructor(readonly core: CoreHttp, readonly store: WorkflowStore, private readonly stop: AbortController) {
    this.images = new ImageWorkflow(core, store, () => { void this.tick(); });
  }
  start() {
    this.timer = setInterval(() => { void this.tick(); }, 2200).unref();
  }
  async close() {
    clearInterval(this.timer);
    this.stop.abort();
    await this.ticking;
    await Promise.allSettled(this.locks.values());
  }
  private lock<T>(customer: number, apply: () => Promise<T>) {
    const tail = this.locks.get(customer) ?? Promise.resolve();
    const run = tail.catch(() => {}).then(() => {
      this.stop.signal.throwIfAborted();
      return apply();
    });
    this.locks.set(customer, run);
    return run.finally(() => { if (this.locks.get(customer) === run) this.locks.delete(customer); });
  }
  async environments(customer: number) {
    const result = await this.core.json<{ environments: { id: string; label: string }[] }>(customer, undefined, '/account/environments');
    return result.environments;
  }
  configuration(customer: number) {
    const config = this.store.settings();
    need(enabledFor(config, customer), '此客户未启用工作流', 403);
    return config;
  }
  options(config: Settings, proposed: Partial<Template>, allowBlankMessages = false) {
    const result = { ...config.defaults, generation: proposed.generation ?? config.defaults.generation };
    for (const key of overrideKeys) {
      if (config.overrides.includes(key) && Object.hasOwn(proposed, key)) Object.assign(result, { [key]: proposed[key] });
    }
    return template(result, allowBlankMessages);
  }
  async models(customer: number, environment: string) {
    this.configuration(customer);
    return this.core.json<{ models: ModelOption[] }>(customer, environment, '/models');
  }
  private remaining(batch: Batch) {
    const tasks = this.store.tasks(batch.id);
    const total = batch.config.messages.length * batch.config.sessionCount;
    const outstanding = tasks.reduce((sum, task) => sum + (ended.has(task.phase) ? 0 : batch.config.messages.length - task.message), 0);
    return Math.ceil(batch.estimate * outstanding / total);
  }
  async quote(customer: number, environment: string, proposed: Partial<Template>) {
    const policy = this.configuration(customer);
    return this.quoteConfig(customer, environment, this.options(policy, proposed), policy);
  }
  private async quoteConfig(customer: number, environment: string, config: InstanceConfig, policy: Settings) {
    if (config.generation) {
      const { model, effort } = config.generation;
      const { models } = await this.models(customer, environment);
      const selected = models.find(item => item.model === model);
      need(selected, '所选运行环境不可用此模型，请重新选择', 409);
      need(selected.efforts.includes(effort), '所选模型不支持此推理强度，请重新选择', 409);
    }
    const forecast = this.images.estimate(config), { bytes } = forecast;
    const quote = await this.core.json<Quote>(customer, environment, '/account/resource-quote', 'POST', forecast);
    // Each turn can incur at most one slot charge. A cancelled reservation releases its hold.
    if (forecast.reserve && forecast.immediate)
      quote.billing.slots = Math.max(forecast.reserve * quote.slotPrices.reserve, forecast.immediate * quote.slotPrices.immediate);
    const cost = quote.billing.messages + quote.billing.transfer + quote.billing.slots + (config.zip ? quote.billing.zip : 0);
    const remaining = this.store.active(customer).reduce((sum, batch) => sum + this.remaining(batch), 0);
    const reservedStorage = this.store.active(customer).filter(batch => batch.environment === environment)
      .reduce((sum, batch) => sum + this.images.estimatedBytes(batch.config, this.store.artifacts(batch.id).length), 0);
    const lease = this.store.credit(customer);
    const sessions = this.store.active(customer).reduce((sum, batch) => sum + this.store.tasks(batch.id)
      .filter(task => !ended.has(task.phase) && !task.closed).length, config.sessionCount);
    const reserveOk = (lease?.reserve ?? policy.finishReserve ?? 0) >= quote.billing.messageHold * sessions;
    return { ...quote, config, cost, remaining, bytes, reservedStorage, reserveOk,
      allowed: quote.wallet.balance >= 0 && quote.wallet.available >= quote.billing.messageHold &&
        cost + remaining <= quote.wallet.balance && quote.storage.remaining >= reservedStorage + bytes && reserveOk };
  }
  create(customer: number, id: string, environment: string, proposed: Partial<Template>) {
    return this.lock(customer, async () => {
      const repeated = this.store.batch(customer, id);
      if (repeated) return repeated;
      const budget = await this.quote(customer, environment, proposed);
      const policy = this.configuration(customer);
      need(budget.reserveOk, '请核对后台设置的收尾安全余量', 409);
      need(budget.wallet.balance >= 0, '请先结清账号欠费', 409);
      need(budget.allowed, '奶粉余额、预留资源或网盘空间不足，请重新核对预估', 409);
      need(!this.store.active(customer).some(batch => batch.phase === 'closing'), '当前账号正在进行欠费收尾', 409);
      const paths = new Set((await this.images.directory({ customer, environment }, '')).map(file => file.path));
      const existing = this.store.credit(customer);
      const credit = existing ?? { customer, key: randomUUID(), limit: policy.credit, reserve: policy.finishReserve!, refreshed: 0 };
      // The account lock spans the remote quote and the atomic local reservation.
      return this.store.transaction(() => {
        const held = this.store.active(customer).reduce((sum, batch) => sum + this.remaining(batch), 0);
        need(held + budget.cost <= budget.wallet.balance, '同账号其他工作流已预留余额，请重新核对', 409);
        const tasks = Array.from({ length: budget.config.sessionCount }, () => randomUUID());
        return this.store.allocate({ id, customer, environment, created: Date.now(), phase: 'running', rootReady: false,
          cleaned: false, scannedAt: 0, estimate: budget.cost, config: budget.config }, tasks, paths, existing ? undefined : credit, this.images.naming);
      });
    });
  }
  private async credit(lease: Credit, release = false) {
    await this.core.json(lease.customer, undefined, '/account/temporary-credit', 'PUT', {
      key: lease.key, limit: release ? null : lease.limit,
    });
    if (release) this.store.releaseCredit(lease.customer);
    else this.store.saveCredit({ ...lease, refreshed: Date.now() });
  }
  tick() {
    if (this.ticking || this.stop.signal.aborted) return this.ticking;
    const tick = this.runTick().catch(() => { /* Durable rows will be reconciled in the next tick. */ });
    this.ticking = tick.finally(() => { this.ticking = undefined; });
    return this.ticking;
  }
  private async runTick() {
    const accounts = new Set([...this.store.active().map(batch => batch.customer), ...this.store.credits().map(lease => lease.customer)]);
    await Promise.allSettled([...accounts].map(customer => this.lock(customer, () => this.runCustomer(customer))));
    const regular = Date.now() - this.lastCleanup > 20_000;
    if (regular) this.lastCleanup = Date.now();
    for (const batch of this.store.scanCandidates(!regular))
      await this.lock(batch.customer, () => this.maintainBatch(batch)).catch(() => {});
  }
  private async runCustomer(customer: number) {
    let batches = this.store.active(customer);
    const lease = this.store.credit(customer);
    if (!batches.length) {
      if (lease) await this.credit(lease, true);
      return;
    }
    need(lease, '临时额度登记缺失', 409);
    if (Date.now() - lease.refreshed > 60_000) await this.credit(lease);
    const wallet = await this.core.json<Wallet>(customer, undefined, '/account/balance');
    if (wallet.available <= lease.reserve - lease.limit && batches.some(batch => batch.phase === 'running')) {
      this.beginClosing(customer);
      batches = this.store.active(customer);
    }
    for (const batch of batches) {
      try { await this.runBatch(this.store.batch(customer, batch.id)!); }
      catch (error) { this.store.saveBatch({ ...this.store.batch(customer, batch.id)!, error: errorMessage(error) }); }
    }
    if (!this.store.active(customer).length) await this.credit(lease, true);
  }
  private beginClosing(customer: number) {
    this.store.transaction(() => {
      for (const batch of this.store.active(customer))
        this.store.saveBatch({ ...batch, phase: 'closing', error: '账号接近欠费上限，正在收尾' });
    });
  }
  private async runBatch(batch: Batch) {
    if (!batch.rootReady && batch.phase === 'running') {
      await this.images.mkdir(batch, batch.directory);
      batch.rootReady = true;
      this.store.saveBatch(batch);
    }
    // Poll admitted work independently from task admission. A queued reservation cannot hold up another session's approval.
    const tasks = this.store.tasks(batch.id);
    await Promise.allSettled(tasks.filter(task => waiting.has(task.phase)).map(task => this.runTask(batch, task)));
    for (const task of tasks.filter(task => !waiting.has(task.phase)))
      await this.runTask(this.store.batch(batch.customer, batch.id)!, task);
    await this.scanBatch(this.store.batch(batch.customer, batch.id)!);
  }
  private async scanBatch(batch: Batch) {
    const tasks = this.store.tasks(batch.id);
    const finished = tasks.every(task => ended.has(task.phase));
    if (batch.rootReady) {
      const artifacts = this.store.artifacts(batch.id);
      let scanError = false;
      for (const task of tasks.filter(task => task.session && task.hadWork)) {
        try { await this.images.scan(batch, task, artifacts); }
        catch { scanError = true; }
      }
      await applySteps(batch, tasks, this.store.artifacts(batch.id), finished, this.store, async item => {
        const digest = await this.images.digest(batch, item.output!, item.outputVersion!, item.bytes!);
        need(digest === item.digest, '成品已变化，等待重新核对', 409);
      });
      if (scanError) {
        this.store.saveBatch({ ...batch, error: '部分会话产物暂无法清点，等待重新核对' });
        return;
      }
    }
    const pieces = this.store.artifacts(batch.id);
    const pending = pieces.some(artifactPending);
    const lastFinish = Math.max(batch.created, ...tasks.map(task => task.finishedAt ?? 0));
    if (finished && !pending && Date.now() - lastFinish >= 4000 && ['closing', 'running', 'partial'].includes(batch.phase)) {
      const failed = tasks.some(task => task.phase === 'failed') || pieces.some(item => item.stepError || item.original || ['failed', 'processed'].includes(item.state)) ||
        tasks.some(task => task.phase === 'done' && !pieces.some(item => item.task === task.id && item.state === 'available'));
      batch.phase = batch.phase === 'closing' ? 'suspended' : failed ? 'partial' : 'done';
      batch.error = batch.phase === 'suspended' ? '因欠费暂停，结清后可手动恢复' : undefined;
    }
    batch.scannedAt = Date.now();
    this.store.saveBatch(batch);
  }
  private session<T>(batch: Batch, task: Task, route: string, method = 'GET', body?: unknown, query?: Record<string, string>) {
    return this.core.json<T>(batch.customer, batch.environment, '/sessions/' + task.session + route, method, body, query);
  }
  private finish(task: Task, phase: Task['phase'], error?: string) {
    this.store.saveTask({ ...task, phase, error, operation: undefined, paid: undefined, slotChange: undefined, finishedAt: Date.now() });
  }
  private async runTask(batch: Batch, task: Task) {
    try {
      if (ended.has(task.phase)) return;
      if (waiting.has(task.phase)) { await this.reconcile(batch, task); return; }
      if (batch.phase === 'closing') {
        if (!task.session || !task.hadWork || task.closed) { this.finish({ ...task, pausedForCredit: true }, 'stopped'); return; }
        await this.launch(batch, task, true);
        return;
      }
      if (!enabledFor(this.store.settings(), batch.customer)) return;
      if (task.phase === 'approve') {
        const gate = batch.config.messages[task.message - 1].gate!;
        if (gate.timeoutMinutes && Date.now() >= task.approvalAt! + gate.timeoutMinutes * 60_000)
          this.applyApproval(task, 'expired', gate.expired, batch.config.messages.length);
        return;
      }
      if (task.message >= batch.config.messages.length) { this.finish(task, 'done'); return; }
      if (this.store.processing() >= this.store.settings().concurrency) return;
      if (task.phase === 'new') {
        await this.images.mkdir(batch, task.directory);
        const value = await this.core.json<{ id: string }>(batch.customer, batch.environment, '/sessions', 'POST',
          { requestId: task.id, preferences: batch.config.generation, baseOutputDir: task.directory });
        this.store.saveTask(task = { ...task, session: value.id });
        await this.session(batch, task, '/title', 'PUT', { title: task.title });
        const workspace = await this.session<{ absolute?: string; cwd?: string }>(batch, task, '/workspace');
        this.store.saveTask(task = { ...task, workspace: workspace.absolute ?? workspace.cwd, phase: 'ready' });
      }
      await this.launch(batch, task, false);
    } catch (error) {
      const latest = this.store.tasks(batch.id).find(item => item.id === task.id) ?? task;
      if (error instanceof CoreResponseError && error.statusCode >= 400 && error.statusCode < 500 &&
          ![409, 429].includes(error.statusCode)) this.finish(latest, 'failed', error.message);
      else this.store.saveTask({ ...latest, error: errorMessage(error) });
    }
  }
  private async launch(batch: Batch, task: Task, closing: boolean) {
    if (this.store.processing() >= this.store.settings().concurrency) return;
    const live = await this.session<{ busy: boolean }>(batch, task, '/live');
    if (live.busy || this.store.processing() >= this.store.settings().concurrency) return;
    if (!closing) {
      const lease = this.store.credit(batch.customer)!;
      const wallet = await this.core.json<Wallet>(batch.customer, undefined, '/account/balance');
      if (wallet.available <= lease.reserve - lease.limit) { this.beginClosing(batch.customer); return; }
      if (this.store.processing() >= this.store.settings().concurrency) return;
    }
    const operation = randomUUID(), route = task.nextSlot ?? task.route;
    const paid = !closing && (route === 'reserve' || route === 'immediate') ? route : undefined;
    const next: Task = { ...task, phase: 'starting', operation, paid, sendingClose: closing, error: undefined };
    this.store.saveTask(next);
    // Save the operation before sending, so restart and transport errors can reconcile the same request.
    await this.submit(batch, next);
  }
  private async submit(batch: Batch, task: Task) {
    const text = task.sendingClose ? finishText : batch.config.messages[task.message].text;
    const message = { ...batch.config.generation, text, baseOutputDir: task.directory, operationId: task.operation };
    try {
      if (task.paid) await this.session(batch, task, '/paid-slot', 'POST', { id: task.operation, kind: task.paid, message });
      else await this.session(batch, task, '/messages', 'POST', message);
      this.store.saveTask({ ...task, hadWork: !task.paid || task.hadWork, phase: task.paid ? 'slot' : 'running', error: undefined });
    } catch (error) {
      if (error instanceof CoreResponseError && error.code === 'TASK_SLOTS_FULL' && !task.paid) {
        const priority = batch.config.slotPriority;
        const fallback = task.sendingClose || task.nextSlot ? undefined : task.route
          ? task.route === 'automatic' ? 'immediate' : undefined
          : priority.reserve ? 'reserve' : priority.immediate ? 'immediate' : undefined;
        if (fallback) {
          const next: Task = { ...task, paid: fallback, operation: randomUUID() };
          this.store.saveTask(next);
          await this.submit(batch, next);
        } else this.store.saveTask({ ...task, phase: 'ready', operation: undefined, error: '等待基础/租赁任务槽位' });
      } else if (error instanceof CoreResponseError && error.statusCode < 500 && error.statusCode !== 409) {
        this.finish(task, 'failed', error.message);
      } else this.store.saveTask({ ...task, error: errorMessage(error) });
    }
  }
  private async reconcile(batch: Batch, task: Task) {
    const info = await this.session<{ state: string; turn?: string }>(batch, task, '/operations/' + task.operation,
      'GET', undefined, task.paid ? { reservation: '1' } : undefined);
    if (info.state === 'completed') {
      if (task.sendingClose) { this.finish({ ...task, closed: true, hadWork: true, pausedForCredit: true }, 'stopped'); return; }
      const gate = batch.config.messages[task.message].gate;
      const next: Task = { ...task, message: task.message + 1, paid: undefined, nextSlot: undefined, operation: undefined,
        slotChange: undefined, hadWork: true, error: undefined };
      if (batch.phase === 'closing') {
        this.store.saveTask({ ...next, phase: 'ready', approvalAt: gate?.mode === 'manual' ? Date.now() : undefined });
        return;
      }
      if (gate?.mode === 'manual') {
        this.store.saveTask({ ...next, phase: 'approve', approvalAt: Date.now() });
      } else {
        if (gate) next.approvals.push({ message: next.message, result: 'auto', at: Date.now() });
        if (next.message >= batch.config.messages.length) this.finish(next, 'done');
        else this.store.saveTask({ ...next, phase: 'ready' });
      }
      return;
    }
    if (info.state === 'interrupted') {
      if (batch.phase === 'closing' && !task.sendingClose)
        this.store.saveTask({ ...task, operation: undefined, paid: undefined, slotChange: undefined, phase: 'ready', hadWork: true });
      else this.finish(task, 'failed', 'Codex 回合已中断，等待人工处理');
      return;
    }
    if (info.state === 'running') {
      const live = await this.session<{ status?: string; approvals?: unknown[]; questions?: unknown[]; asyncQuestions?: unknown[] }>(batch, task, '/live');
      const needsAnswer = Boolean(live.questions?.length || live.asyncQuestions?.length);
      const nativeStatus = live.approvals?.length ? '等待 Codex 原生权限审批' : needsAnswer ? '等待回答 Codex 提问' : live.status;
      if (task.phase !== 'running' || task.nativeStatus !== nativeStatus || task.needsAnswer !== needsAnswer)
        this.store.saveTask({ ...task, hadWork: true, phase: 'running', nativeStatus, needsAnswer, slotChange: undefined, error: undefined });
      return;
    }
    if (task.paid) {
      const { slot } = await this.session<{ slot?: Reservation }>(batch, task, '/paid-slot');
      if (slot && slot.id === task.operation) {
        await this.reconcileReservation(batch, task, slot);
        return;
      }
    }
    if (batch.phase === 'closing' && !task.sendingClose) {
      const live = await this.session<{ busy: boolean }>(batch, task, '/live');
      if (!live.busy) this.store.saveTask({ ...task, phase: 'ready', operation: undefined, paid: undefined, slotChange: undefined });
      return;
    }
    if (task.phase === 'starting') {
      const live = await this.session<{ busy: boolean }>(batch, task, '/live');
      if (!live.busy) await this.submit(batch, task);
    } else if (task.phase === 'running') this.finish(task, 'failed', 'Codex 未返回回合收据，需人工核对');
  }
  private async reconcileReservation(batch: Batch, task: Task, slot: Reservation) {
    if (batch.phase === 'closing' && ['waiting', 'cancelled'].includes(slot.state)) {
      if (slot.state === 'waiting') await this.session(batch, task, '/paid-slot', 'DELETE', { id: slot.id });
      this.store.saveTask({ ...task, phase: 'ready', paid: undefined, operation: undefined, slotChange: undefined });
      return;
    }
    if (slot.state === 'failed' || slot.state === 'done' || slot.state === 'cancelled' && !task.slotChange) {
      this.finish(task, 'failed', slot.failure || '预约回合没有完成记录');
      return;
    }
    if (!enabledFor(this.store.settings(), batch.customer)) return;
    if (slot.state === 'cancelled' && task.slotChange) {
      await this.applySlotChange(batch, task);
      return;
    }
    if (slot.state !== 'waiting') return;

    const autoBuy = task.paid === 'reserve' && !task.route && !task.nextSlot && batch.config.slotPriority.immediate &&
      Date.now() - slot.requested >= reserveWait;
    if (task.slotChange || autoBuy) await this.changeWaitingSlot(batch, task, task.slotChange?.choice ?? 'immediate');
  }
  private async changeWaitingSlot(batch: Batch, task: Task, choice: SlotChoice) {
    // Keep the intent before cancelling so reconciliation can finish after a lost response or restart.
    const changing = { ...task, slotChange: task.slotChange?.choice === choice ? task.slotChange : { choice, operation: randomUUID() } };
    this.store.saveTask(changing);
    try { await this.session(batch, changing, '/paid-slot', 'DELETE', { id: task.operation }); }
    catch (error) {
      // The core rejects cancellation once it has assigned the reservation. Keep that turn.
      if (error instanceof CoreResponseError && error.statusCode === 409) {
        this.store.saveTask({ ...task, slotChange: undefined });
        return false;
      }
      throw error;
    }
    await this.applySlotChange(batch, changing);
    return true;
  }
  private async applySlotChange(batch: Batch, task: Task) {
    const { choice, operation } = task.slotChange!;
    const next = { ...task, nextSlot: choice, slotChange: undefined, error: undefined };
    if (choice === 'own') {
      this.store.saveTask({ ...next, phase: 'ready', paid: undefined, operation: undefined });
      return;
    }
    const starting: Task = { ...next, phase: 'starting', paid: choice, operation };
    this.store.saveTask(starting);
    await this.submit(batch, starting);
  }
  private applyApproval(task: Task, result: string, action: GateAction, total: number) {
    const next = { ...task, approvals: [...task.approvals, { message: task.message, result, at: Date.now() }] };
    if (action !== 'continue' || task.message >= total)
      this.finish(next, action !== 'continue' ? 'stopped' : 'done', action === 'process' ? '已转入现有产物处理' : undefined);
    else this.store.saveTask({ ...next, phase: 'ready', approvalAt: undefined });
  }
  private queueArtifact(item: Artifact) {
    if (item.stepError && !item.original && item.state !== 'failed') {
      this.store.saveArtifact({ ...item, checkPending: true });
    } else {
      this.store.saveArtifact({ ...item, state: 'queued', attempts: undefined, retryAt: undefined, checkPending: undefined });
    }
  }
  reprocessAll(customer: number, batchId: string, requestId: string) {
    return this.lock(customer, async () => {
      const batch = this.store.batch(customer, batchId);
      need(batch && !batch.cleaned, '该工作流已清理或不存在', 404);
      const artifacts = this.store.artifacts(batch.id);
      if (batch.retry && (batch.retry.id === requestId || artifacts.some(item => batch.retry!.artifacts.includes(item.id) && artifactPending(item))))
        return { queued: batch.retry.artifacts.length };
      const selected = artifacts.filter(artifactCanRetry);
      if (selected.length) this.store.transaction(() => {
        for (const item of selected) this.queueArtifact(item);
        this.store.saveBatch({ ...batch, retry: { id: requestId, artifacts: selected.map(item => item.id) } });
      });
      void this.tick();
      return { queued: selected.length };
    });
  }
  taskAction(customer: number, batchId: string, taskId: string, action: string, value?: string) {
    return this.lock(customer, async () => {
      const batch = this.store.batch(customer, batchId);
      need(batch, '工作流不存在', 404);
      const task = this.store.tasks(batch.id).find(item => item.id === taskId);
      need(task, '会话任务不存在', 404);
      if (action === 'approve' || action === 'reject') {
        need(batch.phase === 'running' && task.phase === 'approve', '该审批已处理或会话正在收尾', 409);
        const gate = batch.config.messages[task.message - 1].gate!;
        if (gate.timeoutMinutes && Date.now() >= task.approvalAt! + gate.timeoutMinutes * 60_000) {
          this.applyApproval(task, 'expired', gate.expired, batch.config.messages.length);
          throw new WorkflowError(409, '该审批已超时');
        }
        this.applyApproval(task, action, action === 'approve' ? 'continue' : gate.rejected, batch.config.messages.length);
      } else if (action === 'slot') {
        need(batch.phase === 'running' && ['ready', 'slot'].includes(task.phase) && ['own', 'immediate', 'reserve'].includes(value ?? ''),
          '当前会话无法调整槽位', 409);
        this.configuration(customer);
        const choice = value as SlotChoice;
        if (task.phase === 'slot') {
          if (task.paid !== choice) need(await this.changeWaitingSlot(batch, task, choice), '任务已经分配，请查看会话', 409);
        } else this.store.saveTask({ ...task, nextSlot: choice, error: undefined });
      } else if (action === 'retry') {
        need(!batch.cleaned && ['running', 'partial'].includes(batch.phase) && task.phase === 'failed', '当前会话不能重试', 409);
        await this.prepareResume(batch);
        this.store.saveTask({ ...task, phase: task.session ? 'ready' : 'new', operation: undefined, paid: undefined, finishedAt: undefined, error: undefined });
      } else {
        need(action === 'reprocess' && !batch.cleaned, '无效操作');
        const item = this.store.artifacts(batch.id).find(row => row.task === task.id && row.id === value);
        need(item && (artifactCanRetry(item) || artifactPending(item)), '图片没有可重试的处理任务', 409);
        if (artifactCanRetry(item)) this.queueArtifact(item);
        void this.tick();
      }
      return { ok: true };
    });
  }
  private async prepareResume(batch: Batch) {
    if (batch.phase === 'running') return;
    const policy = this.configuration(batch.customer);
    const quote = await this.quoteConfig(batch.customer, batch.environment, batch.config, policy);
    need(quote.allowed && !this.store.active(batch.customer).some(row => row.phase === 'closing'), '账号余额或收尾余量不足', 409);
    if (!this.store.credit(batch.customer)) this.store.saveCredit({ customer: batch.customer, key: randomUUID(),
      limit: policy.credit, reserve: policy.finishReserve!, refreshed: 0 });
    this.store.saveBatch({ ...batch, phase: 'running', error: undefined });
  }
  resume(customer: number, id: string) {
    return this.lock(customer, async () => {
      const batch = this.store.batch(customer, id);
      need(batch?.phase === 'suspended', '该工作流不能恢复', 409);
      await this.prepareResume(batch);
      for (const task of this.store.tasks(id)) {
        if (task.phase !== 'stopped' || !task.pausedForCredit) continue;
        const pendingApproval = task.approvalAt && !task.approvals.some(record => record.message === task.message);
        this.store.saveTask({ ...task, phase: pendingApproval ? 'approve' : task.session ? 'ready' : 'new',
          pausedForCredit: false, sendingClose: false, finishedAt: undefined });
      }
      return { ok: true };
    });
  }
  private async maintainBatch(batch: Batch) {
    if (!batch.rootReady) return;
    const failed = this.store.tasks(batch.id).some(task => task.phase === 'failed');
    const unresolved = this.store.artifacts(batch.id).some(item => item.stepError || item.state === 'failed' || artifactPending(item) ||
      item.original && item.state !== 'missing' && (!item.digest || !this.store.received(item.id, item.digest)));
    if (!failed && !unresolved && Date.now() >= batch.created + batch.config.retentionDays * day) {
      for (const task of this.store.tasks(batch.id)) {
        if (task.session && (await this.session<{ busy: boolean }>(batch, task, '/live')).busy) return;
      }
      const dir = await this.images.find(batch, batch.directory);
      if (dir?.directory) await (await this.images.request(batch, '/files/item', 'DELETE', { path: dir.path, expected: dir.version })).body?.cancel();
      for (const item of this.store.artifacts(batch.id)) this.images.removeDelivery(batch, item);
      this.store.saveBatch({ ...batch, cleaned: true });
    } else await this.scanBatch(batch);
  }
  deleteDelivery(customer: number, id: string, directory: boolean, version?: string) {
    return this.lock(customer, async () => {
      const delivery = this.store.delivery(customer, id);
      need(delivery, '成品不存在', 404);
      need(version === undefined || version === delivery.version, '服务器成品版本已改变，请重新核对', 409);
      const batch = this.store.batch(customer, delivery.batch);
      need(batch && batch.environment === delivery.environment, '工作流不存在', 404);
      const name = directory ? posix.dirname(delivery.path) : delivery.path;
      need(name === delivery.directory || name.startsWith(delivery.directory + '/'), '产物路径不在会话目录内', 409);
      const candidate = await this.images.find(batch, name);
      if (candidate) {
        need(candidate.directory === directory && (directory || candidate.version === delivery.version), '服务器文件或目录已变化，请重新确认', 409);
        await (await this.images.request(batch, '/files/item', 'DELETE', { path: candidate.path, expected: candidate.version })).body?.cancel();
      }
      for (const item of this.store.artifacts(batch.id))
        if (item.output === name || directory && item.output?.startsWith(name + '/')) this.images.removeDelivery(batch, item);
      return { ok: true };
    });
  }
}
