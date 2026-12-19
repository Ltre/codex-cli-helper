import { randomUUID } from 'node:crypto';
import type { DirectoryIdentity, FileGuard } from './guard.js';
import { parts } from './guard.js';
import { AppError, requireValue } from './common.js';

const types = new Map(Object.entries({
  html: 'text/html', htm: 'text/html', svg: 'image/svg+xml', css: 'text/css',
  js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', txt: 'text/plain',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', webm: 'video/webm', mp4: 'video/mp4',
}));
export const webviewDocument = (file: string) => /\.(?:html?|svg)$/i.test(file);
export const webviewIdle = 30 * 60_000;
export const webviewLimit = 12 * 1024 ** 2;
export type PreviewRoot = DirectoryIdentity;
export type PreviewFile = { folder: string; name: string; root: PreviewRoot };
type PreviewOwner = { account: number; username: string; session: string; environment: string; uid: number };
export type Preview = PreviewOwner & PreviewFile & { id: string; expires: number; pending: number };
export const encodeWebviewPath = (path: string) => path.split('/').map(encodeURIComponent).join('/');
export const webviewPrefix = (preview: Pick<Preview, 'username' | 'id'>) =>
  '/' + encodeURIComponent(preview.username) + '/webview/' + preview.id + '/';

export function webviewParts(path: unknown, allowRoot = false) {
  const names = parts(path, allowRoot);
  requireValue(names.every(name => !name.startsWith('.') && !/[:%]/.test(name)), '预览路径无效或越界', 403);
  return names;
}
export function decodeWebviewPath(raw: string) {
  let names: string[];
  try { names = raw.split('/').map(decodeURIComponent); }
  catch { throw new AppError(400, '预览路径编码无效'); }
  requireValue(names.every(name => !name.includes('/')), '预览路径无效或越界', 403);
  const decoded = names.join('/');
  webviewParts(decoded);
  return decoded;
}
export async function openWebviewFile(guard: FileGuard, folder: string, name: string, expected?: PreviewRoot) {
  webviewParts(folder, true);
  webviewParts(name);
  const mime = types.get(name.slice(name.lastIndexOf('.') + 1).toLowerCase());
  requireValue(name.includes('.') && mime, '此文件类型不支持 WebView', 415);
  const { handle, root } = await guard.readBelow(folder, name, expected);
  try {
    const stat = await handle.stat();
    requireValue(stat.dev === root.dev, '预览资源不在本次目录内', 403);
    requireValue(stat.size <= webviewLimit, '预览资源超过 12 MiB', 413);
    const tag = '"' + [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('-') + '"';
    const utf8 = /^(?:text\/|application\/json|image\/svg\+xml)/.test(mime);
    return { handle, root, size: stat.size, mime: mime + (utf8 ? '; charset=utf-8' : ''), tag };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export class Webviews {
  private entries = new Map<string, Preview>();
  constructor(private now = Date.now) {}
  expire() {
    const now = this.now();
    for (const [id, entry] of this.entries) if (entry.expires <= now) this.entries.delete(id);
  }
  revoke(session: string) {
    for (const [id, entry] of this.entries) if (entry.session === session) this.entries.delete(id);
  }
  create(owner: PreviewOwner, file: PreviewFile) {
    this.expire();
    let count = 0;
    for (const entry of this.entries.values()) if (entry.session === owner.session) count++;
    requireValue(count < 24 && this.entries.size < 2048, '活动预览过多，请等待旧预览过期', 429);
    const id = randomUUID().replaceAll('-', '');
    const preview = { ...owner, ...file, id, expires: this.now() + webviewIdle, pending: 0 };
    this.entries.set(id, preview);
    return webviewPrefix(preview) + encodeWebviewPath(file.name);
  }
  get(id: string, username: string, account: number, session: string) {
    const preview = this.entries.get(id);
    if (preview && preview.expires <= this.now()) this.entries.delete(id);
    requireValue(preview && preview.expires > this.now() && preview.account === account && preview.session === session &&
      preview.username === username, '预览无效或已过期，请从我的文件重新打开', 404);
    return preview;
  }
  touch(preview: Preview) { preview.expires = this.now() + webviewIdle; }
  drop(preview: Preview) { this.entries.delete(preview.id); }
}
