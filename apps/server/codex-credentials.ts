import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { privateDirectory, requireValue } from './common.js';

export type BoundCodexAccount = { id: string; type: 'chatgpt' | 'apiKey'; email?: string; name?: string; plan?: string };
type State = { current: string | null; generation: string; activeGeneration: string; accounts: BoundCodexAccount[];
  owner?: string; rollback?: true | 'unbound-file'; removing?: string };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const signedOut = (native: any) => native?.account == null && native?.requiresOpenaiAuth === true;

async function readPrivate(file: string) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!handle) return;
  try {
    const info = await handle.stat();
    requireValue(info.isFile() && info.nlink === 1 && info.size < 512_000 &&
      (!process.getuid || info.uid === process.getuid() && !(info.mode & 0o077)), 'Codex 凭据文件属性异常', 409);
    return await handle.readFile();
  } finally { await handle.close(); }
}
async function replace(file: string, value: Buffer | string) {
  const temporary = file + '.' + randomUUID();
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try { await handle.writeFile(value); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}

function singleAccountFile(bytes: Buffer) {
  let file: any;
  try { file = JSON.parse(bytes.toString()); } catch { requireValue(false, 'Codex 文件凭据格式不受支持', 409); }
  requireValue(file && typeof file === 'object' && !Array.isArray(file) && !file.accounts &&
    (file.other_sessions == null || Array.isArray(file.other_sessions) && !file.other_sessions.length),
    '无法用官方身份确认独立文件凭据，保留现有登录', 409);
  return file;
}

export function identity(native: any, bytes: Buffer): BoundCodexAccount {
  const account = native?.account;
  const file = singleAccountFile(bytes);
  if (account?.type === 'apiKey' && typeof file?.OPENAI_API_KEY === 'string' && file.OPENAI_API_KEY.length > 0 && !file.tokens) {
    return { type: 'apiKey', id: digest('key:' + file.OPENAI_API_KEY), name: 'API Key' };
  }
  const user = native?.userId;
  const workspace = native?.workspaceRouting?.chatgptAccountId ?? file?.tokens?.account_id;
  requireValue(!file?.tokens?.account_id || workspace === file.tokens.account_id, '凭据工作区与原生身份不符', 409);
  requireValue(account?.type === 'chatgpt' && typeof user === 'string' && !!user && typeof workspace === 'string' && !!workspace &&
    typeof file?.tokens?.refresh_token === 'string', '无法用官方身份确认独立文件凭据，保留现有登录', 409);
  return { type: 'chatgpt', id: digest(JSON.stringify([user, workspace])),
    ...(typeof account.email === 'string' && { email: account.email.slice(0, 150) }),
    ...(typeof account.workspaceName === 'string' && { name: account.workspaceName.slice(0, 150) }),
    ...(typeof account.planType === 'string' && { plan: account.planType.slice(0, 40) }) };
}

export class CodexCredentials {
  private active: string;
  private manifest: string;
  private unboundRollback: string;
  private state: State = { current: null, generation: randomUUID(), activeGeneration: randomUUID(), accounts: [] };
  private mutating = false;
  private staging: string;
  constructor(home: string, private directory: string) {
    this.active = path.join(home, '.codex', 'auth.json');
    this.manifest = path.join(directory, 'accounts.json');
    this.unboundRollback = path.join(directory, 'unbound-auth.rollback');
    this.staging = path.join(directory, 'staging');
  }
  async initialize() {
    await privateDirectory(path.dirname(this.active));
    await privateDirectory(this.directory);
    const info = await lstat(this.directory);
    requireValue(!process.getuid || !(info.mode & 0o077), 'Codex 凭据目录权限异常', 409);
    const state = await readPrivate(this.manifest);
    if (state) {
      const row = JSON.parse(state.toString()) as State;
      requireValue(typeof row.generation === 'string' && Array.isArray(row.accounts) &&
        row.accounts.every(account => /^[a-f0-9]{64}$/.test(account.id)) &&
        (row.current === null || row.accounts.some(account => account.id === row.current)), 'Codex 账号记录格式异常', 409);
      this.state = { ...row, activeGeneration: row.activeGeneration ?? row.generation };
      if (row.rollback) await this.recover();
      if (row.removing) {
        requireValue(row.accounts.some(account => account.id === row.removing), '待解绑的账号记录无效', 409);
        await this.finishRemoval(row.removing);
      }
    }
    await rm(this.unboundRollback, { force: true });
    const staging = await lstat(this.staging).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    if (staging) {
      requireValue(staging.isDirectory() && !staging.isSymbolicLink(), 'Codex 登录暂存目录异常', 409);
      await rm(this.staging, { recursive: true });
    }
    await privateDirectory(this.staging);
  }
  stage() { return mkdtemp(path.join(this.staging, 'login-')); }
  view() { return { current: this.state.current, generation: this.state.generation, accounts: this.state.accounts }; }
  activeGeneration() { return this.state.activeGeneration; }
  validateOwner(owner: string) {
    requireValue(!this.state.owner || this.state.owner === owner, '此环境的 Codex 凭据归属已变化，请联系管理员核对', 409);
  }
  async exclusive<T>(owner: string, work: () => Promise<T>) {
    this.validateOwner(owner);
    requireValue(/^[a-f0-9]{32}$/.test(owner) && !this.mutating, 'Codex 账号操作正在执行或运行环境无效', 409);
    this.mutating = true;
    try {
      if (!this.state.owner) await this.commit({ ...this.state, owner });
      return await work();
    } finally { this.mutating = false; }
  }
  private backup(id: string) { return path.join(this.directory, id + '.json'); }
  private file(id: string) {
    requireValue(this.state.accounts.some(item => item.id === id), '账号未绑定', 404);
    return id === this.state.current ? this.active : this.backup(id);
  }
  async poolSnapshot() {
    const records = [];
    for (const account of this.state.accounts) {
      const bytes = await readPrivate(this.file(account.id));
      if (bytes) singleAccountFile(bytes);
      records.push({ account, fingerprint: bytes && createHash('sha256').update(bytes).digest('hex') });
    }
    return { generation: this.state.generation, current: this.state.current, records };
  }
  async poolExport(id: string, fingerprint: string) {
    const bytes = await readPrivate(this.file(id));
    requireValue(bytes && createHash('sha256').update(bytes).digest('hex') === fingerprint, '凭据已变化，请重新核对', 409);
    singleAccountFile(bytes);
    return { data: bytes.toString('base64') };
  }
  async refreshActive(id: string, expected: string, readIdentity: (refresh: boolean) => Promise<any>) {
    requireValue(this.state.current === id, '当前账号已变化', 409);
    const bytes = await readPrivate(this.active);
    requireValue(bytes && createHash('sha256').update(bytes).digest('hex') === expected, '当前凭据已更新', 409);
    requireValue(identity(await readIdentity(false), bytes).id === id, '当前账号身份不符', 409);
    const native = await readIdentity(true);
    const fresh = await readPrivate(this.active);
    requireValue(fresh && identity(native, fresh).id === id, '刷新后的账号身份不符', 409);
    await replace(this.backup(id), fresh);
    return { ok: true };
  }
  async poolInstall(id: string, data: string, expected: string | undefined, readIdentity: (stage?: string) => Promise<any>) {
    requireValue(/^[a-f0-9]{64}$/.test(id) && typeof data === 'string' && data.length < 690_000, '账号参数错误');
    const present = this.state.accounts.some(row => row.id === id);
    requireValue(present === !!expected, present ? '该账号已绑定' : '账号已解绑', 409);
    const bytes = Buffer.from(data, 'base64');
    const stage = await this.stage();
    try {
      await replace(path.join(stage, 'auth.json'), bytes);
      const account = identity(await readIdentity(stage), bytes);
      requireValue(account.id === id, '凭据与指定账号的身份不符', 409);
      if (present) {
        const file = this.file(id);
        const before = await readPrivate(file);
        requireValue(before && createHash('sha256').update(before).digest('hex') === expected, '本地凭据已更新', 409);
        singleAccountFile(before);
        await replace(file, bytes);
        if (id === this.state.current) await replace(this.backup(id), bytes);
      } else {
        const next = { ...this.view(), accounts: [...this.state.accounts, account] };
        if (this.state.current) {
          await replace(this.backup(id), bytes);
          await this.commit({ ...this.state, ...next, generation: randomUUID() });
        } else {
          await this.activate(id, () => readIdentity(), { account, bytes, next });
        }
      }
      return this.poolSnapshot();
    } finally { await rm(stage, { recursive: true, force: true }); }
  }
  private async commit(next: State) {
    next = { ...next, owner: next.owner ?? this.state.owner };
    await replace(this.manifest, JSON.stringify(next));
    this.state = next;
  }
  private async recover() {
    if (this.state.current) {
      const bytes = await readPrivate(this.backup(this.state.current));
      requireValue(bytes, '缺少切换前的凭据，无法安全恢复 Codex 登录', 409);
      await replace(this.active, bytes);
    } else if (this.state.rollback === 'unbound-file') {
      const bytes = await readPrivate(this.unboundRollback);
      requireValue(bytes, '缺少启用前的凭据，无法安全恢复 Codex 登录', 409);
      await replace(this.active, bytes);
    } else await rm(this.active, { force: true });
    const { rollback, ...prior } = this.state;
    await this.commit(prior);
    if (rollback === 'unbound-file') await rm(this.unboundRollback, { force: true }).catch(() => {});
  }
  async adopt(readIdentity: () => Promise<any>) {
    const bytes = await readPrivate(this.active);
    if (!this.state.current && bytes) {
      const native = await readIdentity();
      if (signedOut(native)) return this.view();
      const account = identity(native, bytes);
      await this.commit({ current: account.id, accounts: [...this.state.accounts.filter(row => row.id !== account.id), account],
        generation: randomUUID(), activeGeneration: this.state.activeGeneration });
    }
    return this.view();
  }
  async store(staging: string, native: any, expected?: string) {
    const bytes = await readPrivate(path.join(staging, 'auth.json'));
    requireValue(bytes, '本次登录没有生成独立的文件凭据', 409);
    const account = identity(native, bytes);
    requireValue(!expected || account.id === expected, '重新登录的账号或工作区与目标不一致', 409);
    const next = { ...this.view(), accounts: [...this.state.accounts.filter(row => row.id !== account.id), account] };
    if (!this.state.current || account.id === this.state.current) return { account, bytes, next };
    await replace(this.backup(account.id), bytes);
    await this.commit({ ...this.state, ...next, generation: randomUUID() });
    return { account, bytes, next };
  }
  async activate(id: string, readIdentity: (refresh: boolean) => Promise<any>, fresh?: Awaited<ReturnType<CodexCredentials['store']>>) {
    const account = fresh?.account ?? this.state.accounts.find(row => row.id === id);
    requireValue(account?.id === id, '账号未绑定', 404);
    const bytes = fresh?.bytes ?? await readPrivate(this.backup(id));
    requireValue(bytes, '账号没有可用的本地凭据，请重新登录', 409);
    singleAccountFile(bytes);
    let rollback: State['rollback'] = true;
    if (this.state.current) {
      const old = await readPrivate(this.active);
      requireValue(old, '当前有效凭据缺失，请重新登录后重试', 409);
      const native = await readIdentity(false);
      if (!fresh || fresh.account.id !== this.state.current || native?.account) {
        const previous = identity(native, old);
        requireValue(previous.id === this.state.current, '当前 Codex 身份已在其他客户端改变', 409);
      }
      const latest = await readPrivate(this.active);
      requireValue(latest, '无法保存当前账号的最新凭据', 409);
      singleAccountFile(latest);
      await replace(this.backup(this.state.current), latest);
    } else {
      const previous = await readPrivate(this.active);
      if (previous) {
        singleAccountFile(previous);
        requireValue(signedOut(await readIdentity(false)), '请先核对现有 Codex 登录', 409);
        const latest = await readPrivate(this.active);
        requireValue(latest?.equals(previous), 'Codex 凭据已变化，请重试', 409);
        await replace(this.unboundRollback, previous);
        rollback = 'unbound-file';
      }
    }
    await this.commit({ ...this.state, rollback });
    try {
      await replace(this.active, bytes);
      const validated = identity(await readIdentity(true), await readPrivate(this.active) ?? bytes);
      requireValue(validated.id === id, '切换后的原生账号身份不符', 409);
      const accounts = (fresh?.next.accounts ?? this.state.accounts).map(row => row.id === id ? validated : row);
      await this.commit({ current: id, accounts, generation: randomUUID(), activeGeneration: randomUUID() });
    } catch (error) {
      await this.recover();
      throw error;
    }
    if (rollback === 'unbound-file') await rm(this.unboundRollback, { force: true }).catch(() => {});
    return this.view();
  }
  async remove(id: string, readIdentity: () => Promise<any>) {
    requireValue(this.state.accounts.some(row => row.id === id), '账号未绑定', 404);
    if (this.state.current === id) {
      const bytes = await readPrivate(this.active);
      if (bytes) singleAccountFile(bytes);
      const native = bytes && await readIdentity();
      if (bytes && native?.account) requireValue(identity(native, bytes).id === id, '当前 Codex 身份已在其他客户端改变', 409);
    }
    await this.commit({ ...this.state, removing: id });
    return this.finishRemoval(id);
  }
  private async finishRemoval(id: string) {
    const wasActive = this.state.current === id;
    if (wasActive) await rm(this.active, { force: true });
    await rm(this.backup(id), { force: true });
    await this.commit({ current: wasActive ? null : this.state.current,
      accounts: this.state.accounts.filter(row => row.id !== id), generation: randomUUID(),
      activeGeneration: wasActive ? randomUUID() : this.state.activeGeneration });
    return this.view();
  }
}
