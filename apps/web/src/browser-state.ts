export const sessionAborted = () => new DOMException('请求已取消', 'AbortError');
export const cancelled = (error: unknown) => error instanceof Error && error.name === 'AbortError';

export async function retryAdminRead(send: () => Promise<Response>, signal: AbortSignal) {
  let response: Response | undefined;
  try { response = await send(); }
  catch (error) {
    if (!(error instanceof TypeError) || signal.aborted) throw error;
  }
  if (response && ![408, 502, 503, 504].includes(response.status)) return response;
  void response?.body?.cancel().catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 180));
  signal.throwIfAborted();
  return send();
}

export function remembered<T>(key: string, fallback: T): T {
  try {
    const value = localStorage.getItem('codex-web:' + key);
    return value === null ? fallback : JSON.parse(value) as T;
  } catch { return fallback; }
}

export function remember(key: string, value: unknown) {
  try {
    const name = 'codex-web:' + key;
    if (value === undefined) localStorage.removeItem(name);
    else localStorage.setItem(name, JSON.stringify(value));
  } catch { /* Work normally when storage is unavailable or full. */ }
}
