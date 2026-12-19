import { cancelled, sessionAborted } from './browser-state';

export type UploadedFile = { path: string; originalName: string; realPath: string; size: number; image: boolean };
type Request = (url: string, method?: string, body?: any, signal?: AbortSignal) => Promise<any>;

function writePart(url: string, chunk: Blob, csrf: string, signal: AbortSignal, progress: (value: number) => void) {
  return new Promise<{ received: number }>((resolve, reject) => {
    if (signal.aborted) { reject(sessionAborted()); return; }
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    signal.addEventListener('abort', abort, { once: true });
    xhr.open('PUT', '/api' + url);
    xhr.timeout = 90_000;
    xhr.responseType = 'json';
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.setRequestHeader('x-csrf-token', csrf);
    xhr.upload.onprogress = event => progress(event.loaded);
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    xhr.onabort = () => reject(sessionAborted());
    xhr.onerror = xhr.ontimeout = () => reject(Object.assign(new Error('上传连接中断'), { status: 503 }));
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) reject(Object.assign(new Error(xhr.response?.error || '分片上传失败'), { status: xhr.status, code: xhr.response?.code }));
      else resolve(xhr.response);
    };
    xhr.send(chunk);
  });
}

async function retry<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) throw sessionAborted();
    try { return await work(); }
    catch (error: any) {
      if (cancelled(error) || signal.aborted) throw sessionAborted();
      if (attempt === 3 || !(error instanceof TypeError || error?.name === 'TimeoutError' || error.status >= 500 || error.code === 'CHUNK_BUSY')) throw error;
      await new Promise(resolve => setTimeout(resolve, 400 * 2 ** attempt));
    }
  }
}

export async function endUploadBatch(id: string, request: Request) {
  const signal = AbortSignal.timeout(20_000);
  try {
    await retry(() => request('/transfers/' + id + '/end', 'POST', {},
      AbortSignal.any([signal, AbortSignal.timeout(4_000)])), signal);
  } catch (error: any) {
    // A batch rejected before its reservation was created has nothing to settle.
    if (error?.status !== 404) throw error;
  }
}

export async function uploadChunks(file: File, id: string, request: Request, scope: (url: string) => string, csrf: string, signal: AbortSignal, progress: (value: number) => void, directory?: string, transferTask?: string) {
  const root = '/uploads/chunks', transfer = root + '/' + id;
  const requestSignal = () => AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const { received, chunkSize } = await retry(() => request(root, 'POST',
    { id, size: file.size, name: file.name || 'pasted.png', mime: file.type || 'application/octet-stream', directory, transferTask }, requestSignal()), signal);
  if (!Number.isSafeInteger(received) || received < 0 || received > file.size || !Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new Error('服务器返回了无效的上传参数');
  let offset = received;
  while (offset < file.size) {
    const part = file.slice(offset, offset + chunkSize);
    const update = await retry(() => writePart(scope(transfer + '?offset=' + offset), part, csrf, signal,
      loaded => progress(Math.min(99, Math.round((offset + loaded) / file.size * 100)))), signal);
    if (!Number.isSafeInteger(update?.received) || update.received <= offset || update.received > file.size) throw new Error('服务器返回了无效的分片进度');
    offset = update.received;
  }
  return await retry(() => request(transfer + '/finish', 'POST', {}, requestSignal()), signal) as UploadedFile;
}
