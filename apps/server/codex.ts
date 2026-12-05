import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { AppError, privateDirectory } from './common.js';
export async function verifyOuterIsolation(home: string) {
  if (process.platform !== 'linux' || !process.getuid || process.getuid() < 1000) throw new AppError(503, 'Codex交互仅允许在受限客户Worker中运行');
  const status = await readFile('/proc/self/status', 'utf8'), info = await readFile('/proc/self/mountinfo', 'utf8');
  const mounts = info.split('\n').filter(Boolean).map(line => { const [left, right] = line.split(' - '); const fields = left.split(' '); return { target: fields[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))), options: fields[5].split(','), type: right.split(' ')[0] }; });
  const at = (target: string, option: string) => mounts.some(m => m.target === target && m.options.includes(option));
  if (!/^NoNewPrivs:\s+1$/m.test(status) || !/^CapEff:\s+0+$/m.test(status) || !at('/', 'ro') || !at('/home', 'ro') || !mounts.some(m => m.target === '/home' && m.type === 'tmpfs') || !at(home, 'rw')) throw new AppError(503, 'Worker系统隔离尚未生效，已拒绝启动Codex；请检查客户HOME单独挂载、只读系统和禁止提权配置');
}
export function cliError(error: unknown) {
  if (error instanceof AppError) return error;
  const text = error instanceof Error ? error.message : '';
  if (/ENOENT/.test(text)) return new AppError(503, '当前客户的Codex CLI不可用，请检查项目依赖或客户CLI安装');
  if (/auth|not logged|login|401/i.test(text)) return new AppError(409, '该Linux客户尚未登录Codex或登录已过期，请用该客户身份在服务器终端登录');
  if (/quota|usage.?limit|rate.?limit/i.test(text)) return new AppError(429, '该Codex账号额度不足，请等待重置后重试');
  if (/method not found|not supported|unknown variant/i.test(text)) return new AppError(501, '目标Codex版本不支持本次操作，请核对服务器版本兼容性');
  if (/sandbox|permission|denied/i.test(text)) return new AppError(403, 'Codex执行受Linux权限或沙箱限制，请检查该客户工作目录与技能读取权限');
  return new AppError(502, 'Codex未能完成请求，输入已保留；请检查客户CLI登录和服务状态');
}
export class Codex extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private id = 0; closed = false; ready: Promise<void>;
  constructor(home: string, cwd: string, launch = (args: string[], env: NodeJS.ProcessEnv) => spawn(process.execPath, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }), isolationCheck = verifyOuterIsolation) {
    super();
    this.ready = isolationCheck(home).then(() => this.start(home, launch));
    this.ready.catch(() => {});
  }
  private async start(home: string, launch: (args: string[], env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams) {
    if (this.closed) throw new Error('CLI disconnected');
    if (process.platform === 'linux') await privateDirectory(path.join(home, '.codex'));
    const env = { HOME: home, CODEX_HOME: path.join(home, '.codex'), PATH: path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', TERM: 'dumb' };
    // Execution is confined by the verified systemd namespace/ordinary UID. Never grant this to an unconfined Worker.
    this.child = launch([path.resolve('node_modules/@openai/codex/bin/codex.js'), '-c', 'sandbox_mode="danger-full-access"', 'app-server', '--listen', 'stdio://'], env);
    this.child.stderr.on('data', () => { /* never return raw CLI diagnostics or authentication output */ });
    this.child.on('error', error => this.close(error)); this.child.on('close', () => this.close(new Error('CLI disconnected')));
    this.child.stdin.on('error', error => this.close(error));
    const lines = createInterface({ input: this.child.stdout });
    lines.on('line', line => {
      if (line.length > 2 * 1024 ** 2) { this.close(new Error('CLI output limit')); return; }
      let message: any; try { message = JSON.parse(line); } catch { return; }
      if (message.method) {
        if (message.id !== undefined) this.write({ id: message.id, error: { code: -32601, message: 'Web adapter does not grant interactive permissions' } });
        else this.emit('notification', message);
      } else {
        const p = this.pending.get(message.id); if (!p) return;
        this.pending.delete(message.id); clearTimeout(p.timer);
        if (message.error) p.reject(new Error(String(message.error.message || 'CLI RPC failed'))); else p.resolve(message.result);
      }
    });
    await this.request('initialize', { clientInfo: { name: 'codex_web_monitor', version: '0.1.0' }, capabilities: {} }); this.write({ method: 'initialized' });
  }
  private write(message: unknown) { if (!this.closed) this.child?.stdin.write(JSON.stringify(message) + '\n'); }
  request(method: string, params?: unknown): Promise<any> {
    if (this.closed) return Promise.reject(new Error('CLI disconnected'));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('CLI timeout')); this.close(); }, 30_000);
      this.pending.set(id, { resolve, reject, timer }); this.write({ id, method, ...(params === undefined ? {} : { params }) });
    });
  }
  close(error = new Error('CLI disconnected')) {
    if (this.closed) return; this.closed = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); } this.pending.clear();
    this.emit('disconnect'); this.child?.stdin.end(); this.child?.kill('SIGTERM');
    setTimeout(() => { if (this.child?.exitCode === null && this.child?.signalCode === null) this.child.kill('SIGKILL'); }, 1000).unref();
  }
}
export function quotaView(result: any) {
  const limit = result?.rateLimitsByLimitId?.codex || result?.rateLimits;
  const windows = ['primary', 'secondary'].flatMap(key => {
    const w = limit?.[key]; if (!Number.isFinite(w?.usedPercent) || !Number.isFinite(w?.windowDurationMins)) return [];
    return [{ key, minutes: w.windowDurationMins, remaining: Math.max(0, Math.min(100, 100 - w.usedPercent)), resetsAt: Number.isFinite(w.resetsAt) ? w.resetsAt : null }];
  });
  return { available: !!windows.length, windows, updatedAt: new Date().toISOString() };
}
