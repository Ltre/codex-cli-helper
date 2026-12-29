import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { constants } from 'node:fs';
import { access, lstat, readFile, readdir } from 'node:fs/promises';
import { AppError, privateDirectory } from './common.js';
export interface ServerRequest { id: number | string; method: string; params: any }
export function checkWorkerMounts(status: string, mountInfo: string, home: string) {
  const mounts = mountInfo.trim().split('\n').map(line => {
    const [left, right] = line.split(' - ');
    const fields = left.split(' ');
    return { target: fields[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))), options: fields[5].split(','), type: right.split(' ')[0] };
  });
  if (!/^NoNewPrivs:\s+1$/m.test(status) || !/^CapEff:\s+0+$/m.test(status)) return '禁止提权或进程能力不符合要求';
  const root = mounts.filter(m => m.target === '/');
  if (root.length !== 1 || !root[0].options.includes('ro')) return '系统根目录未只读挂载';
  const mask = mounts.filter(m => m.target === '/home');
  if (mask.length !== 1 || mask[0].type !== 'tmpfs') return '共享 HOME 目录未被临时文件系统遮蔽';
  const customer = mounts.filter(m => m.target === home);
  if (customer.length !== 1 || !customer[0].options.includes('rw')) return '当前客户 HOME 未独立挂载为可写';
  if (mounts.some(m => m.target.startsWith('/home/') && m.target !== home && !m.target.startsWith(home + '/'))) return '检测到额外的客户 HOME 挂载';
}
export async function verifyOuterIsolation(home: string) {
  const reject = (reason: string) => new AppError(503, 'Worker 系统隔离检查失败，已拒绝启动 Codex。' + reason);
  const uid = process.geteuid?.();
  if (process.platform !== 'linux' || uid === undefined || uid !== process.getuid?.() || uid < 1000 || uid >= 65534 || !/^\/home\/[a-z_][a-z0-9_-]{0,31}$/.test(home)) throw reject('只允许普通客户 UID 和独立 HOME');
  const [status, mountInfo, parent, ownHome, entries] = await Promise.all([
    readFile('/proc/self/status', 'utf8'), readFile('/proc/self/mountinfo', 'utf8'), lstat('/home'), lstat(home), readdir('/home'),
  ]);
  const reason = checkWorkerMounts(status, mountInfo, home);
  if (reason) throw reject(reason);
  if (!parent.isDirectory() || parent.uid !== 0 || parent.gid !== 0 || (parent.mode & 0o022) !== 0) throw reject('共享 HOME 的目录权限或属主不符，请核对已更新的 Worker 服务模板');
  if (entries.some(name => name !== path.basename(home))) throw reject('共享 HOME 出现额外条目');
  if (!ownHome.isDirectory() || ownHome.uid !== uid || (ownHome.mode & 0o077) !== 0) throw reject('客户 HOME 的权限或属主不符');
  // Check the real permission in addition to the mount options and filesystem metadata.
  const writable = await access('/home', constants.W_OK).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'EACCES' || error.code === 'EROFS') return false;
    throw error;
  });
  if (writable) throw reject('Worker 可写共享 HOME 目录');
}
export function cliError(error: unknown) {
  if (error instanceof AppError) return error;
  const text = error instanceof Error ? error.message : '';
  if (/ENOENT/.test(text)) return new AppError(503, '服务器的共享 Codex CLI 不可用，请联系管理员');
  if (/auth|not logged|login|401/i.test(text)) return new AppError(409, '该运行环境没有可用的 Codex 登录状态，请在工作台登录');
  if (/quota|usage.?limit|rate.?limit/i.test(text)) return new AppError(429, '该Codex账号额度不足，请等待重置后重试');
  if (/method not found|not supported|unknown variant/i.test(text)) return new AppError(501, '目标Codex版本不支持本次操作，请核对服务器版本兼容性');
  if (/sandbox|permission|denied/i.test(text)) return new AppError(403, 'Codex执行受Linux权限或沙箱限制，请检查该客户工作目录与技能读取权限');
  return new AppError(502, 'Codex未能完成请求，输入已保留；请检查客户CLI登录和服务状态');
}
export function codexInstallation(home: string) {
  const launcher = path.resolve('node_modules/@openai/codex/bin/codex.js');
  const executableDirectory = path.resolve(path.dirname(launcher), '../../../.bin');
  const lib = path.join(home, 'mydir', 'codex', 'lib');
  const env = { HOME: home, CODEX_HOME: path.join(home, '.codex'),
    PATH: [path.dirname(process.execPath), executableDirectory, '/usr/local/bin', '/usr/bin', '/bin'].join(path.delimiter),
    LANG: 'C.UTF-8', TERM: 'dumb', CODEX_SUPPORT_DIR: lib, PYTHONPATH: path.join(lib, 'python'),
    PIP_TARGET: path.join(lib, 'python'), PIP_CACHE_DIR: path.join(lib, 'pip-cache') };
  return { launcher, env };
}
export class CodexRpcError extends Error {
  constructor(message: string, readonly code?: number) { super(message); }
}
export class Codex extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private id = 0; closed = false; ready: Promise<void>;
  private processClosed?: Promise<void>;
  constructor(home: string, cwd: string, launch = (args: string[], env: NodeJS.ProcessEnv) => spawn(process.execPath, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }), isolationCheck = verifyOuterIsolation,
    private credentialHome?: string, private authOnly = false) {
    super();
    this.ready = isolationCheck(home).then(() => this.start(home, launch));
    this.ready.catch(() => {});
  }
  private async start(home: string, launch: (args: string[], env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams) {
    if (this.closed) throw new Error('CLI disconnected');
    if (process.platform === 'linux') {
      await privateDirectory(path.join(home, '.codex'));
      await privateDirectory(path.join(home, 'mydir', 'codex', 'lib', 'python'));
    }
    // Execution is confined by the verified systemd namespace/ordinary UID. Never grant this to an unconfined Worker.
    const { launcher, env } = codexInstallation(home);
    if (process.platform === 'linux') {
      await access(launcher, constants.R_OK).catch(() => { throw new AppError(503, '找不到服务器共享 Codex 程序，请联系管理员'); });
    }
    if (this.closed) throw new Error('CLI disconnected');
    if (this.credentialHome) env.CODEX_HOME = this.credentialHome;
    this.child = launch([launcher, '-c', this.authOnly ? 'sandbox_mode="read-only"' : 'sandbox_mode="danger-full-access"',
      ...(this.credentialHome ? ['-c', 'cli_auth_credentials_store="file"'] : []), 'app-server', '--listen', 'stdio://'], env);
    this.processClosed = new Promise(resolve => this.child!.once('close', () => resolve()));
    this.child.stderr.on('data', () => { /* never return raw CLI diagnostics or authentication output */ });
    this.child.on('error', error => this.close(error));
    this.child.on('close', (code, signal) => this.close(new Error('CLI process exited' + (code !== null ? ' (' + code + ')' : signal ? ' (' + signal + ')' : ''))));
    this.child.stdin.on('error', error => this.close(error));
    // Bound the input before parsing. Discard an oversized frame without losing the
    // following turn/completed notification or terminating a running user task.
    let line = '', dropping = false;
    const receive = (line: string) => {
      let message: any; try { message = JSON.parse(line); } catch { return; }
      if (message.method) {
        if (typeof message.id === 'number' || typeof message.id === 'string') {
          if (!this.emit('serverRequest', message as ServerRequest)) this.rejectServerRequest(message.id);
        }
        else this.emit('notification', message);
      } else {
        const p = this.pending.get(message.id); if (!p) return;
        this.pending.delete(message.id); clearTimeout(p.timer);
        if (message.error) p.reject(new CodexRpcError(String(message.error.message || 'CLI RPC failed'), message.error.code)); else p.resolve(message.result);
      }
    };
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      let offset = 0;
      while (offset < chunk.length && !this.closed) {
        const newline = chunk.indexOf('\n', offset);
        const end = newline === -1 ? chunk.length : newline;
        if (!dropping && line.length + end - offset <= 32 * 1024 ** 2) line += chunk.slice(offset, end);
        else { dropping = true; line = ''; }
        if (newline === -1) break;
        if (!dropping) receive(line);
        else this.emit('frameDropped');
        line = ''; dropping = false; offset = newline + 1;
      }
    });
    await this.request('initialize', { clientInfo: { name: 'codex_web_monitor', version: '0.1.0' }, capabilities: { experimentalApi: true } }); this.write({ method: 'initialized' });
  }
  private write(message: unknown) { if (!this.closed) this.child?.stdin.write(JSON.stringify(message) + '\n'); }
  resolveServerRequest(id: ServerRequest['id'], result: unknown) { this.write({ id, result }); }
  rejectServerRequest(id: ServerRequest['id']) { this.write({ id, error: { code: -32601, message: 'Unsupported Web request' } }); }
  request(method: string, params?: unknown, options?: { timeoutMs: number; keepOpenOnTimeout?: boolean }): Promise<any> {
    if (this.authOnly && !['initialize', 'account/read', 'account/rateLimits/read'].includes(method))
      return Promise.reject(new AppError(403, '账号校验仅允许身份与额度查询'));
    if (this.closed) return Promise.reject(new Error('CLI disconnected'));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CLI timeout'));
        if (!options?.keepOpenOnTimeout) this.close();
      }, options?.timeoutMs ?? 30_000);
      this.pending.set(id, { resolve, reject, timer }); this.write({ id, method, ...(params === undefined ? {} : { params }) });
    });
  }
  close(error = new Error('CLI disconnected')) {
    if (this.closed) return; this.closed = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); } this.pending.clear();
    this.emit('disconnect', error); this.child?.stdin.end(); this.child?.kill('SIGTERM');
    setTimeout(() => { if (this.child?.exitCode === null && this.child?.signalCode === null) this.child.kill('SIGKILL'); }, 1000).unref();
  }
  async waitForClose() {
    this.close();
    await this.processClosed;
  }
}
export function nativeAccountView(result: any) {
  const account = result?.account;
  if (account?.type === 'apiKey') return { type: 'apiKey' };
  if (account?.type !== 'chatgpt') return;
  const email = typeof account.email === 'string' ? account.email : undefined;
  const workspaceName = typeof account.workspaceName === 'string' ? account.workspaceName : undefined;
  if (email !== undefined || workspaceName !== undefined)
    return { type: 'chatgpt', ...(email !== undefined && { email }), ...(workspaceName !== undefined && { name: workspaceName, workspaceName }) };
}

function primaryQuotaBucket(result: any) {
  const fallback = result?.rateLimits;
  return result?.rateLimitsByLimitId?.codex ??
    (!fallback?.limitId || fallback.limitId === 'codex' ? fallback : undefined);
}

export function quotaPlan(result: any, accountPlan: unknown) {
  const plan = primaryQuotaBucket(result)?.planType;
  return typeof plan === 'string' && plan && plan !== 'unknown' ? plan : typeof accountPlan === 'string' ? accountPlan : undefined;
}

export function quotaView(result: any) {
  const limit = primaryQuotaBucket(result);
  const windows = ['primary', 'secondary'].flatMap(key => {
    const w = limit?.[key];
    if (!Number.isFinite(w?.usedPercent) || w.usedPercent < 0 || !Number.isSafeInteger(w?.windowDurationMins) || w.windowDurationMins <= 0) return [];
    return [{ key, minutes: w.windowDurationMins, remaining: Math.max(0, Math.min(100, 100 - w.usedPercent)), resetsAt: Number.isFinite(w.resetsAt) ? w.resetsAt : null }];
  });
  const summary = result?.rateLimitResetCredits;
  const resetCredits = Number.isSafeInteger(summary?.availableCount) && summary.availableCount >= 0 ? {
    count: summary.availableCount,
    cards: Array.isArray(summary.credits) ? summary.credits.filter((credit: any) => credit?.status === 'available').map((credit: any) => ({
      id: typeof credit.id === 'string' && credit.id.length <= 256 ? credit.id : null,
      title: typeof credit.title === 'string' ? credit.title.slice(0, 180) : null,
      expiresAt: Number.isFinite(credit.expiresAt) ? credit.expiresAt : null,
    })) : null,
  } : null;
  return { available: !!windows.length, windows, resetCredits, updatedAt: new Date().toISOString() };
}
