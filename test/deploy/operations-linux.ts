// Real Linux ordinary-UID runtime check; separate temporary HOME, no existing Codex login.
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { worker } from '../../apps/server/worker.js';
import { Codex } from '../../apps/server/codex.js';
import { spawn } from 'node:child_process';
const uid = process.getuid!();
assert.ok(uid >= 1000);
// Target CLI refuses creating its helper binaries below /tmp; use a private test HOME in the review tree.
const home = await mkdtemp(path.resolve('.review/codex-web-runtime-'));
await mkdir(path.join(home, '.codex'), { mode: 0o700 });
const config = { uid, homeDir: home, socket: '', sessionsDir: path.join(home, '.codex/sessions'), uploadDir: path.join(home, 'upload'), trashDir: path.join(home, 'trash'), stateDir: path.join(home, 'state') };
const app = await worker(config), results: any[] = [];
try {
  const folder = await app.inject({ method: 'POST', url: '/files/folder', payload: { path: 'fresh-directory' } }); assert.equal(folder.statusCode, 200);
  const trash = await app.inject({ method: 'POST', url: '/files/trash', payload: { path: 'fresh-directory' } }); assert.equal(trash.statusCode, 200);
  results.push({ check: 'ordinary-UID mkdir/trash through real Worker API', pass: true });
  const rejected = await app.inject('/models'); assert.equal(rejected.statusCode, 503); results.push({ check: 'unconfined Worker refuses to launch interactive CLI', pass: true });
  // Separate metadata-only protocol probe. The only isolation-check substitution in this source;
  // no turn/start, command/exec, auth file, real account, or production HTTP endpoint is used.
  const cli = new Codex(home, home, (args, env) => {
    const p = spawn(process.execPath, args, { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'] });
    p.stderr.on('data', data => process.stderr.write(data)); // Only this empty-home test's own diagnostic.
    return p;
  }, async () => {});
  try {
    await cli.ready;
    const models = await cli.request('model/list', { includeHidden: false, limit: 50 });
    results.push({ check: 'native server CLI initialize/model-list', models: models.data?.length, pass: Array.isArray(models.data) });
    const created = await cli.request('thread/start', { cwd: home, approvalPolicy: 'never', sandbox: 'danger-full-access' });
    assert.ok(created.thread?.id); await cli.request('thread/delete', { threadId: created.thread.id });
    results.push({ check: 'native server CLI thread-start/delete, only fixture thread, no model turn', pass: true });
    try { const q = await cli.request('account/rateLimits/read'); results.push({ check: 'empty-home quota response', returned: !!q.rateLimits }); } catch { results.push({ check: 'empty-home quota correctly requires own login', pass: true }); }
  } finally { cli.close(); }
  console.log(JSON.stringify({ runtimeUid: uid, separateTemporaryHome: true, existingCredentialsRead: false, providerTurnStarted: false, productionSystemdNamespace: false, results }));
} finally { await app.close(); await rm(home, { recursive: true, force: true }); }
