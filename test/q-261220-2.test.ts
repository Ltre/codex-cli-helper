import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { worker } from '../apps/server/worker.js';

test('Web uploads publish HTML, HTM and SVG as inert sources and preserve their bytes', async () => {
  const uid = process.getuid?.() ?? 1000;
  const homeDir = await mkdtemp(path.join(tmpdir(), 'q-261220-2-'));
  const app = await worker({
    uid, homeDir, socket: '', sessionsDir: path.join(homeDir, 'sessions'), stateDir: path.join(homeDir, 'state'),
    uploadDir: path.join(homeDir, 'upload'), trashDir: path.join(homeDir, 'trash'),
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const environment = '1'.repeat(32);
  const headers = { 'x-codex-environment': environment };
  async function chunked(name: string, mime: string, bytes: Buffer) {
    const id = randomUUID();
    const start = await fetch(origin + '/uploads/chunks', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ id, name, mime, size: bytes.length }),
    });
    assert.equal(start.status, 200, await start.text());
    const part = await fetch(origin + '/uploads/chunks/' + id + '?offset=0', {
      method: 'PUT', headers: { ...headers, 'content-type': 'application/octet-stream' },
      body: new Uint8Array(bytes),
    });
    assert.equal(part.status, 200, await part.text());
    return fetch(origin + '/uploads/chunks/' + id + '/finish', { method: 'POST', headers });
  }
  async function multipart(name: string, mime: string, bytes: Buffer) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), name);
    return fetch(origin + '/uploads', { method: 'POST', headers, body: form });
  }
  try {
    const files = [
      { name: 'Index.HTML', mime: 'text/html', bytes: Buffer.from('<!doctype html><p>预览</p><script>document.title = "Preview"</script>'), send: chunked },
      { name: 'detail.htm', mime: 'application/octet-stream', bytes: Buffer.from(' '.repeat(65535) + '字<p>详情</p>'), send: chunked },
      { name: 'logo.SvG', mime: 'image/svg+xml', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>'), send: multipart },
    ];
    for (const file of files) {
      const response = await file.send(file.name, file.mime, file.bytes);
      assert.equal(response.status, 200, await response.clone().text());
      const result = await response.json();
      assert.equal(result.mime, 'text/plain; charset=utf-8');
      assert.equal(result.image, false);
      const query = '?path=' + encodeURIComponent(result.path);
      const download = await fetch(origin + '/files/download' + query, { headers });
      assert.equal(download.status, 200);
      assert.match(download.headers.get('content-disposition') ?? '', /^attachment;/);
      assert.equal(download.headers.get('content-type'), 'application/octet-stream');
      assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(download.headers.get('content-security-policy'), "sandbox; default-src 'none'");
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), file.bytes);
      const inlineMedia = await fetch(origin + '/files/media' + query, { headers });
      assert.equal(inlineMedia.status, 415);
      await inlineMedia.body?.cancel();
      const names = result.path.split('/');
      const previewQuery = new URLSearchParams({ name: names.pop(), folder: names.join('/') });
      const webview = await fetch(origin + '/internal/webview/file?' + previewQuery);
      assert.equal(webview.status, 200);
      assert.equal(webview.headers.get('content-type'),
        file.name.endsWith('.SvG') ? 'image/svg+xml; charset=utf-8' : 'text/html; charset=utf-8');
      assert.deepEqual(Buffer.from(await webview.arrayBuffer()), file.bytes);
    }
    for (const [name, mime, bytes] of [
      ['binary.html', 'text/html', Buffer.from([0x3c, 0x00, 0x3e])],
      ['broken.svg', 'image/svg+xml', Buffer.from([0xf0, 0x9f])],
      ['wrong.htm', 'image/png', Buffer.from('<p>text</p>')],
      ['code.js', 'text/javascript', Buffer.from('const value = 1')],
    ] as const) {
      const response = await multipart(name, mime, bytes);
      assert.equal(response.status, 415, await response.text());
    }
  } finally {
    await app.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});
