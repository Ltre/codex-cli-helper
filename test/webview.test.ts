import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rename, symlink, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { webviewIdle, webviewLimit } from '../apps/server/webview.js';
import { webviewPath } from '../apps/web/src/webview-path.js';
import { ownerHeaders, webviewFixture } from './helpers/webview-fixture.js';

test('WebView resources stay bound to the creating session, preview and root', async t => {
  const fixture = await webviewFixture();
  t.after(fixture.close);
  const { app } = fixture;
  const created = await fixture.create();
  assert.equal(created.statusCode, 200, created.body);
  const url: string = created.json().url;
  assert.match(url, /^\/demo\/webview\/[0-9a-f]{32}\/entry\.HTML$/);
  const base = url.slice(0, url.lastIndexOf('/') + 1);
  const get = (name: string, headers: Record<string, string> = ownerHeaders) => app.inject({ url: base + name, headers });
  const shell = await get('entry.HTML', { cookie: ownerHeaders.cookie });
  assert.match(shell.body, /data-view="shell"/);
  assert.match(String(shell.headers['content-security-policy']), /frame-ancestors 'none'/);
  const signedOutNavigation = await get('entry.HTML', { accept: 'text/html' });
  assert.equal(signedOutNavigation.statusCode, 401);
  assert.match(String(signedOutNavigation.headers['content-type']), /text\/html/);
  assert.match(signedOutNavigation.body, /返回工作台/);
  assert.match(signedOutNavigation.body, /credentials:"same-origin"/);
  assert.match(signedOutNavigation.body, /_wv_resume/);
  assert.doesNotMatch(signedOutNavigation.body, /data-view="shell"/);
  assert.match((await get('entry.HTML?_wv_resume=1', { cookie: ownerHeaders.cookie })).body, /data-view="shell"/);
  for (const [file, type] of [['entry.HTML', 'text/html'], ['pages/detail.htm', 'text/html'],
    ['assets/image.SvG', 'image/svg+xml'], ['assets/css/main.css', 'text/css'], ['assets/main.mjs', 'text/javascript'],
    ['assets/data.json', 'application/json']]) {
    const result = await get(file);
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.headers['content-type'], type + '; charset=utf-8');
    assert.equal(result.headers['content-disposition'], 'attachment');
    assert.match(String(result.headers['content-security-policy']), /default-src 'none'/);
  }
  const css = await get('assets/css/main.css');
  assert.equal((await get('assets/css/main.css', { ...ownerHeaders, 'if-none-match': String(css.headers.etag) })).statusCode, 304);
  assert.equal((await get('entry.HTML', { 'x-codex-webview': 'read' })).statusCode, 401);
  for (const session of ['other', 'owner-other-session']) {
    assert.equal((await get('assets/main.mjs', { ...ownerHeaders, cookie: 'session=' + session })).statusCode, 404);
  }
  for (const name of ['missing.js', 'assets/', '../outside.txt', '%252e%252e/outside.txt', 'assets%2fmain.mjs']) {
    assert.ok((await get(name)).statusCode >= 400, name);
  }
  const tooLarge = path.join(fixture.album, 'large.txt');
  await writeFile(tooLarge, '');
  await truncate(tooLarge, webviewLimit + 1);
  assert.equal((await get('large.txt')).statusCode, 413);
  const moved = path.join(fixture.upload, 'moved');
  await rename(fixture.album, moved);
  assert.equal((await get('entry.HTML')).statusCode, 410);
  await mkdir(fixture.album);
  await writeFile(path.join(fixture.album, 'entry.HTML'), 'different directory');
  assert.equal((await get('entry.HTML')).statusCode, 404);
});

test('WebView authorizes each conditional request and expires inactive previews', async t => {
  const fixture = await webviewFixture();
  t.after(fixture.close);
  const first = (await fixture.create()).json().url;
  const get = (url: string) => fixture.app.inject({ url, headers: ownerHeaders });
  fixture.advance(webviewIdle - 1);
  assert.equal((await get(first)).statusCode, 200);
  const second = (await fixture.create()).json().url;
  fixture.advance(webviewIdle - 1);
  assert.equal((await get(second)).statusCode, 200);
  fixture.advance(1);
  assert.equal((await get(first)).statusCode, 404);
  assert.equal((await get(second)).statusCode, 200);
  fixture.logout();
  assert.equal((await get(second)).statusCode, 401);
});

test('WebView rejects symlinks and resolves local paths without escaping the preview', async t => {
  assert.deepEqual(webviewPath('../media/image.svg', 'pages/main.html'), { path: 'media/image.svg', suffix: '' });
  assert.deepEqual(webviewPath('/styles/base.css?v=1'), { path: 'styles/base.css', suffix: '?v=1' });
  for (const input of ['../private.css', '//host.invalid/style.css', '%252e%252e/private.css']) assert.throws(() => webviewPath(input));
  const fixture = await webviewFixture();
  t.after(fixture.close);
  const link = path.join(fixture.album, 'outside-link');
  try { await symlink(fixture.upload, link, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) {
    if (['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return t.skip('environment does not permit file symlinks');
    throw error;
  }
  const url: string = (await fixture.create()).json().url;
  const result = await fixture.app.inject({ url: new URL('outside-link/outside.txt', 'http://localhost' + url).pathname, headers: ownerHeaders });
  assert.ok([400, 403].includes(result.statusCode), result.body);
});
