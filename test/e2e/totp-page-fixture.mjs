// Controlled frontend-only fixture. Public RFC sample key, no real accounts/cookies/SSH.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
const web = path.resolve('dist/web');
const key = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const app = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const json = value => { response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end(JSON.stringify(value)); };
  if (url.pathname === '/api/bootstrap') return json({ required: false, surface: 'admin', enrollmentAllowed: true });
  if (url.pathname === '/api/me') return json({ account: { id: 1, username: 'ui-fixture-only', admin: true, workerUid: null, totpSetupRequired: true }, csrf: 'fixture-only' });
  if (url.pathname === '/api/admin/totp/start') return json({ secret: key, uri: 'otpauth://totp/UI%20fixture?secret=' + key + '&issuer=UI%20fixture&digits=6&period=30' });
  if (url.pathname.startsWith('/api/')) { response.writeHead(404); response.end(); return; }
  const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
  if (!file.startsWith(web + path.sep)) { response.writeHead(403); response.end(); return; }
  try {
    const body = await readFile(file), ext = path.extname(file);
    response.writeHead(200, { 'content-type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : 'text/html; charset=utf-8', 'cache-control': 'no-store' }); response.end(body);
  } catch { response.writeHead(404); response.end(); }
});
app.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ frontendFixture: true, url: 'http://127.0.0.1:' + app.address().port, pid: process.pid, sshTunnel: false })));
process.once('SIGINT', () => app.close());
process.once('SIGTERM', () => app.close());
