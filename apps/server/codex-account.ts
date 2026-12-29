import { randomUUID } from 'node:crypto';
import { Codex, cliError, nativeAccountView } from './codex.js';
import { AppError, requireValue } from './common.js';

type Mode = 'device' | 'browser' | 'apiKey';
type LoginView = {
  status: 'ready' | 'required' | 'pending' | 'failed';
  mode?: Mode;
  url?: string;
  code?: string;
  message?: string;
  account?: { type: string; email?: string; name?: string };
};
type Attempt = {
  ip?: string;
  owner: string;
  cli: Codex;
  view: LoginView;
  id?: string;
  completion?: { loginId: string; success: boolean };
  callback?: { url: URL; state: string };
  timer?: ReturnType<typeof setTimeout>;
};

function officialUrl(value: unknown) {
  requireValue(typeof value === 'string', 'Codex 未返回登录链接', 502);
  const url = new URL(value);
  requireValue(url.protocol === 'https:' && !url.username && !url.password &&
    ['auth.openai.com', 'chatgpt.com'].includes(url.hostname), 'Codex 返回的登录链接不受支持', 502);
  return url;
}

export class CodexAccount {
  private client?: Codex;
  private attempt?: Attempt;
  private failure?: LoginView;
  private signingOut = false;
  private bound?: boolean;
  private bindingGeneration = randomUUID();
  private checkingBinding?: Promise<boolean>;
  constructor(private open: () => Codex, private onLogin: (owner: string, ip?: string) => void = () => {}) {}
  get loginPending() { return this.attempt !== undefined; }

  async inspect(externalRunning: () => Promise<boolean>, activeTurn?: Codex) {
    const current = activeTurn ?? (this.client && !this.client.closed ? this.client : undefined);
    if (!current && !await externalRunning()) return 'stopped';
    if (this.attempt) return 'signed_out';
    const cli = current ?? this.open();
    try {
      await this.ready(cli);
      const result = await cli.request('account/read', { refreshToken: false });
      return result.account || result.requiresOpenaiAuth === false ? 'signed_in' : 'signed_out';
    } finally {
      if (!current) cli.close();
    }
  }
  async bindingStatus(owner = '') {
    if (this.bound === undefined && !this.attempt && !this.signingOut) {
      this.checkingBinding ??= this.status(owner).then(state => state.status === 'ready').finally(() => { this.checkingBinding = undefined; });
      await this.checkingBinding;
    }
    return { bound: this.bound === true && !this.signingOut, generation: this.bindingGeneration };
  }
  private setBinding(bound: boolean) {
    if (this.bound !== bound) { this.bound = bound; this.bindingGeneration = randomUUID(); }
  }
  observeBinding(bound: boolean) {
    if (!this.attempt && !this.signingOut) this.setBinding(bound);
    return this.bindingGeneration;
  }

  private getClient() {
    if (!this.client || this.client.closed) this.client = this.open();
    return this.client;
  }
  private async ready(cli: Codex) {
    try { await cli.ready; }
    catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(503, '服务器的共享 Codex 启动失败，请联系管理员');
    }
  }

  async status(owner = ''): Promise<LoginView> {
    if (this.attempt) return this.attempt.owner === owner ? this.attempt.view : { status: 'required' };
    if (this.signingOut) return { status: 'required' };
    const cli = this.open(), generation = this.bindingGeneration;
    const signal = AbortSignal.timeout(24_000), cancel = () => cli.close();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await this.ready(cli);
      signal.throwIfAborted();
      const result = await cli.request('account/read', { refreshToken: false });
      signal.throwIfAborted();
      const attempt = this.attempt as Attempt | undefined;
      if (attempt) return attempt.owner === owner ? attempt.view : { status: 'required' };
      if (this.signingOut || generation !== this.bindingGeneration && this.bound === false) return { status: 'required' };
      const bound = !!result.account || result.requiresOpenaiAuth === false;
      this.setBinding(bound);
      if (bound) {
        const account = nativeAccountView(result);
        return { status: 'ready', ...(account && { account }) };
      }
      return this.failure ?? { status: 'required' };
    } catch (error) {
      if (signal.aborted) throw new AppError(504, 'Codex 账号状态读取超时，请重试');
      throw cliError(error);
    } finally { signal.removeEventListener('abort', cancel); cli.close(); }
  }

  async start(mode: unknown, apiKey: unknown, owner = '', ip?: string): Promise<LoginView> {
    requireValue(mode === 'device' || mode === 'browser' || mode === 'apiKey', '登录方式无效');
    requireValue(!this.signingOut, '正在退出 Codex，请稍后重试', 409);
    if (this.attempt?.owner === owner) return this.attempt.view;
    if (this.attempt) { this.attempt.cli.close(); }
    if (mode === 'apiKey') requireValue(typeof apiKey === 'string' && apiKey.length > 0 && apiKey.length <= 2048 && !/\s/.test(apiKey), '请输入有效的 OpenAI API Key');
    const cli = this.getClient();
    const attempt: Attempt = { cli, owner, ip, view: { status: 'pending', mode } };
    this.attempt = attempt;
    this.failure = undefined;
    const notify = ({ method, params }: any) => {
      if (this.attempt !== attempt || method !== 'account/login/completed') return;
      attempt.completion = params;
      if (attempt.id && params.loginId === attempt.id) this.finish(attempt, params.success);
    };
    const disconnected = () => this.finish(attempt, false, 'Codex 登录连接中断，请重试。');
    const cleanup = () => { cli.off('notification', notify); cli.off('disconnect', disconnected); };
    cli.on('notification', notify);
    cli.once('disconnect', disconnected);
    try {
      await this.ready(cli);
      const params = mode === 'apiKey' ? { type: mode, apiKey } : { type: mode === 'device' ? 'chatgptDeviceCode' : 'chatgpt' };
      const response = await cli.request('account/login/start', params);
      if (mode === 'apiKey') {
        const status = await cli.request('account/read', { refreshToken: false });
        requireValue(status.account?.type === 'apiKey', 'Codex 未能采用此 API Key', 409);
        this.finish(attempt, true);
        return { status: 'ready' };
      }
      requireValue(typeof response.loginId === 'string', 'Codex 未返回登录标识', 502);
      attempt.id = response.loginId;
      if (mode === 'device') {
        const url = officialUrl(response.verificationUrl);
        requireValue(typeof response.userCode === 'string' && /^[A-Za-z0-9-]{4,32}$/.test(response.userCode), '设备码无效', 502);
        attempt.view = { status: 'pending', mode, url: url.href, code: response.userCode };
      } else {
        const url = officialUrl(response.authUrl);
        const callback = new URL(url.searchParams.get('redirect_uri') || '');
        const state = url.searchParams.get('state');
        requireValue(callback.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(callback.hostname) &&
          !!callback.port && callback.pathname === '/auth/callback' && !callback.username && !callback.password && state,
          '浏览器登录返回地址不受支持，请使用设备码', 502);
        attempt.callback = { url: callback, state };
        attempt.view = { status: 'pending', mode, url: url.href };
      }
      const completion = attempt.completion;
      if (completion && completion.loginId === attempt.id) {
        this.finish(attempt, completion.success);
        return this.failure ?? { status: 'ready' };
      }
      return attempt.view;
    } catch (error) {
      this.finish(attempt, false, '启动 Codex 登录失败，请核对登录方式和账号设置后重试。');
      cli.close();
      throw cliError(error);
    } finally {
      if (this.attempt === attempt) {
        attempt.timer = setTimeout(() => { this.finish(attempt, false, '登录已过期，请重试。'); cli.close(); }, 15 * 60_000);
        attempt.timer.unref();
        // The login can outlive the original HTTP request.
        this.cleanup = cleanup;
      } else cleanup();
    }
  }

  private cleanup?: () => void;

  private finish(attempt: Attempt, success: boolean, message = 'Codex 未完成授权，请重试。') {
    if (this.attempt !== attempt) return;
    clearTimeout(attempt.timer);
    this.attempt = undefined;
    this.cleanup?.();
    this.cleanup = undefined;
    this.failure = success ? undefined : { status: 'failed', message };
    if (success) { this.setBinding(true); this.onLogin(attempt.owner, attempt.ip); }
  }

  async submitCallback(value: unknown, owner = '') {
    const attempt = this.attempt, expected = attempt?.callback;
    requireValue(attempt?.owner === owner && expected, '没有正在等待的浏览器登录', 409);
    requireValue(typeof value === 'string' && value.length <= 8192, '回跳地址无效');
    let url: URL;
    try { url = new URL(value); } catch { throw cliError(new Error('invalid callback URL')); }
    requireValue(url.origin === expected.url.origin && url.pathname === expected.url.pathname &&
      url.searchParams.get('state') === expected.state && url.searchParams.get('code'), '回跳地址与本次登录不匹配');
    const target = new URL(expected.url);
    target.hostname = '127.0.0.1';
    target.search = new URLSearchParams({ state: expected.state, code: url.searchParams.get('code')! }).toString();
    await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(10000) }).then(async response => {
      await response.body?.cancel();
      requireValue(response.status < 400, '服务器未接受此回跳地址，请重新发起登录', 409);
    });
    return this.status(owner);
  }

  async cancel(owner = '') {
    const attempt = this.attempt;
    if (attempt?.owner === owner) {
      this.finish(attempt, false, '登录已取消。');
      if (attempt.id) await attempt.cli.request('account/login/cancel', { loginId: attempt.id }).catch(() => {});
      attempt.cli.close();
    }
    return { status: 'required' };
  }

  async logout(): Promise<LoginView> {
    requireValue(!this.signingOut && !this.attempt, '请先取消正在进行的 Codex 登录', 409);
    this.signingOut = true;
    try {
      const cli = this.getClient();
      await this.ready(cli);
      await cli.request('account/logout');
      cli.close();
      this.client = undefined;
      this.failure = undefined;
      this.setBinding(false);
      return { status: 'required' };
    } catch (error) { throw cliError(error); }
    finally { this.signingOut = false; }
  }

  close() {
    const attempt = this.attempt;
    if (attempt) this.finish(attempt, false);
    this.client?.close();
  }
  refreshBinding() {
    this.close();
    this.client = undefined;
    this.bound = undefined;
    this.bindingGeneration = randomUUID();
    this.failure = undefined;
  }
  async shutdown() {
    const cli = this.client;
    this.close();
    await cli?.waitForClose();
  }
}
