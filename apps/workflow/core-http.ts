export class CoreResponseError extends Error {
  constructor(readonly statusCode: number, message: string, readonly code?: string) { super(message); }
}

export class CoreHttp {
  constructor(private readonly origin: string, private readonly credential: string, private readonly signal: AbortSignal) {}

  async call(customer: number, environment: string | undefined, endpoint: string, method = 'GET', data?: unknown, search: Record<string, string> = {}) {
    const query = new URLSearchParams(search);
    if (environment) query.set('environment', environment);
    const binary = data instanceof Uint8Array;
    const result = await fetch(this.origin + endpoint + (query.size ? '?' + query : ''), {
      method, redirect: 'error', signal: AbortSignal.any([this.signal, AbortSignal.timeout(45_000)]),
      headers: {
        'x-codex-service-credential': this.credential, 'x-codex-customer-id': String(customer),
        ...(data !== undefined && { 'content-type': binary ? 'application/octet-stream' : 'application/json' }),
      },
      body: data === undefined ? undefined : binary ? new Uint8Array(data) : JSON.stringify(data),
    });
    if (!result.ok) {
      const detail = await result.json().catch(() => ({}));
      throw new CoreResponseError(result.status, detail.error ?? 'CodexCH 接口暂不可用', detail.code);
    }
    return result;
  }

  async json<T>(...args: Parameters<CoreHttp['call']>): Promise<T> {
    return (await this.call(...args)).json();
  }
}
