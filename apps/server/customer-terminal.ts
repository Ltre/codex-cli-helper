import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { verifyOuterIsolation } from './codex.js';
import { requireValue, secret, type WorkerConfig } from './common.js';

export class CustomerTerminal {
  private opening = false;
  private current?: {
    id: string;
    owner: string;
    child: ChildProcessWithoutNullStreams;
    output: { cursor: number; data: string }[];
    cursor: number;
    ended: boolean;
    lastAccess: number;
  };
  private expiry = setInterval(() => {
    if (this.current && Date.now() - this.current.lastAccess > 30_000) this.release();
  }, 5000).unref();

  constructor(private config: WorkerConfig, private checkIsolation = verifyOuterIsolation) {}

  isRunning() { return this.opening || !!this.current && !this.current.ended; }

  async open(owner: string, replace = false) {
    requireValue(!this.opening, '管理终端正在打开，请稍后重试', 409);
    if (this.current && !this.current.ended) {
      if (this.current.owner === owner) {
        this.current.id = secret().slice(0, 32);
        this.current.lastAccess = Date.now();
        return { id: this.current.id, resumed: true };
      }
      requireValue(replace, '该环境已有打开的管理终端，请确认是否重新打开', 409);
    }
    this.opening = true;
    try {
      await this.checkIsolation(this.config.homeDir);
      this.release();
      const home = this.config.homeDir;
      const child = spawn('/usr/bin/python3', ['-I', path.resolve('dist/server/customer-terminal.py')], {
        cwd: home,
        env: { HOME: home, CODEX_HOME: path.join(home, '.codex'), PATH: path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', TERM: 'xterm-256color' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const terminal: NonNullable<CustomerTerminal['current']> = { id: secret().slice(0, 32), owner, child, output: [], cursor: 0, ended: false, lastAccess: Date.now() };
      this.current = terminal;
      const lines = createInterface({ input: child.stdout });
      lines.on('line', data => {
        terminal.output.push({ cursor: ++terminal.cursor, data });
        if (terminal.output.length > 64) terminal.output.shift();
      });
      const ended = () => { terminal.ended = true; };
      child.once('error', ended);
      child.once('close', ended);
      child.stdin.on('error', ended);
      child.stderr.resume();
      await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      return { id: terminal.id };
    } finally { this.opening = false; }
  }

  private session(id: string) {
    requireValue(this.current && this.current.id === id, '终端已关闭，请重新打开', 404);
    this.current.lastAccess = Date.now();
    return this.current;
  }

  read(id: string, cursor: unknown) {
    const terminal = this.session(id), after = Number(cursor ?? 0);
    requireValue(Number.isSafeInteger(after) && after >= 0 && after <= terminal.cursor, '终端读取位置无效');
    const first = terminal.output[0]?.cursor;
    return { cursor: terminal.cursor, closed: terminal.ended, missed: first !== undefined && first > after + 1,
      output: terminal.output.filter(item => item.cursor > after).map(item => item.data) };
  }

  write(id: string, data: any) {
    const terminal = this.session(id);
    requireValue(!terminal.ended && !terminal.child.stdin.writableNeedDrain, '终端不可输入，请稍后重试', 409);
    let command: { input: string } | { rows: number; cols: number };
    if (typeof data?.input === 'string') {
      requireValue(Buffer.byteLength(data.input) <= 8192, '单次终端输入过大');
      command = { input: data.input };
    } else {
      const { rows, cols } = data || {};
      requireValue(Number.isInteger(rows) && rows >= 2 && rows <= 300 && Number.isInteger(cols) && cols >= 2 && cols <= 500, '终端尺寸无效');
      command = { rows, cols };
    }
    terminal.child.stdin.write(JSON.stringify(command) + '\n');
    return { ok: true };
  }

  end(id: string) { this.session(id); this.release(); return { ok: true }; }

  private release() {
    const terminal = this.current;
    this.current = undefined;
    if (!terminal) return;
    terminal.child.stdin.end();
    const timer = setTimeout(() => {
      if (terminal.child.exitCode === null && terminal.child.signalCode === null) terminal.child.kill('SIGTERM');
    }, 1000);
    timer.unref();
  }

  close() { clearInterval(this.expiry); this.release(); }
}
