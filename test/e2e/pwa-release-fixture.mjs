import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const [chrome] = process.argv.slice(2);
if (!chrome) throw Error('Pass the Chrome executable path');
const directory = await mkdtemp(path.join(tmpdir(), 'codex-pwa-'));
const first = path.join(directory, 'first'), next = path.join(directory, 'next');
let server;
try {
  const prepare = (target, previous, character) => execFileSync(process.execPath, [
    'tool/deploy-via-ssh/prepare-web-release.mjs', target, previous, character.repeat(32), 'fixture',
  ]);
  await cp('dist/web', first, { recursive: true });
  prepare(first, path.join(directory, 'empty'), 'a');
  await cp('dist/web', next, { recursive: true });
  prepare(next, first, 'b');
  for (const char of ['c', 'd', 'e', 'f']) {
    const stage = path.join(directory, char);
    await cp('dist/web', stage, { recursive: true });
    prepare(stage, char === 'c' ? next : path.join(directory, String.fromCharCode(char.charCodeAt(0) - 1)), char);
  }
  const retained = JSON.parse(await readFile(path.join(directory, 'f', 'web-release.json'), 'utf8')).history;
  assert.deepEqual(retained.map(entry => entry.id.at(-1)), ['f', 'e', 'd', 'c', 'b']);

  const index = await readFile(path.join(next, 'index.html'), 'utf8');
  const brokenAsset = /src="(\/assets\/[^\"]+\.js)"/.exec(index)?.[1];
  assert.ok(brokenAsset);
  let target = first, bad = false, blocked = 0, delayedShell = false;
  const types = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png',
    '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml' };
  server = createServer(async (request, response) => {
    const route = new URL(request.url, 'http://127.0.0.1').pathname;
    response.setHeader('cache-control', 'no-store');
    if (route.startsWith('/fixture-pwa/') && request.method === 'POST') {
      if (route.endsWith('/delay-shell')) {
        delayedShell = true;
        return response.writeHead(204).end();
      }
      target = next; bad = route.endsWith('/bad');
      return response.writeHead(204).end();
    }
    if (route === '/fixture-pwa/stats') return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ blocked }));
    if (route === '/api/bootstrap') return response.writeHead(200, { 'content-type': 'application/json' }).end('{"surface":"client","required":false}');
    if (route === '/fixture-pwa.mjs') return response.writeHead(200, { 'content-type': 'text/javascript' }).end(`export async function wait(read, message) {
      const deadline = performance.now() + 12000;
      while (performance.now() < deadline) {
        const value = await read(); if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw Error(message);
    }`);
    if (bad && route === brokenAsset) {
      blocked++;
      return response.writeHead(503).end();
    }
    const file = route === '/' ? 'index.html' : route === '/api/web/build-version' ? 'web-release.json' : route.slice(1);
    if (route === '/' && delayedShell) await new Promise(resolve => setTimeout(resolve, 4000));
    if (file.startsWith('api/')) return response.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"fixture login"}');
    if (!/^(assets\/)?[\w.-]+$/.test(file) || file === '..') return response.writeHead(404).end();
    try { response.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' }).end(await readFile(path.join(target, file))); }
    catch { if (!response.headersSent) response.writeHead(404); response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const browser = spawn(process.execPath, ['test/e2e/chrome-viewport.mjs', chrome, path.join(directory, 'chrome'),
    `http://127.0.0.1:${server.address().port}/`, '1366', '900', path.join(directory, 'pwa.png'), '--check-pwa-release'], { stdio: 'inherit' });
  const exit = await new Promise((resolve, reject) => { browser.once('error', reject); browser.once('exit', resolve); });
  assert.equal(exit, 0);
} finally {
  server?.closeAllConnections();
  server?.close();
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
