// Bundle into dist/test with esbuild, then run on the test host as the ordinary Deploy UID.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { CustomerTerminal } from '../../apps/server/customer-terminal.js';
import { Codex, CodexRpcError } from '../../apps/server/codex.js';

assert.equal(process.platform, 'linux');
const uid = process.getuid!(), { homedir } = os.userInfo();
assert.ok(uid >= 1000 && uid < 65534);
const sleep = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));
const config = { uid, homeDir: homedir, socket: '', uploadDir: '', trashDir: '', sessionsDir: '', stateDir: '' };
// This fixture tests PTY behavior as Deploy. The production Worker separately verifies its systemd namespace.
const terminal = new CustomerTerminal(config, async () => {});
try {
  const owner = 'a'.repeat(64);
  const first = await terminal.open(owner);
  terminal.write(first.id, { input: 'export CODEX_Q2_RESUME_MARK=Q2_OWN_PTY\r' });
  await sleep(350);
  const resumed = await terminal.open(owner);
  assert.equal(resumed.resumed, true);
  assert.notEqual(resumed.id, first.id);
  assert.throws(() => terminal.end(first.id), /已关闭/);
  await assert.rejects(terminal.open('b'.repeat(64)), /已有打开/);
  terminal.write(resumed.id, { input: 'printf "state=%s\\n" "$CODEX_Q2_RESUME_MARK"\r' });
  let text = '';
  let cursor = 0;
  for (let retry = 0; retry < 40; retry++) {
    const chunk = terminal.read(resumed.id, cursor);
    cursor = chunk.cursor;
    text += chunk.output.map(row => Buffer.from(row, 'base64').toString('utf8')).join('');
    if (text.includes('state=Q2_OWN_PTY')) break;
    await sleep(70);
  }
  assert.match(text, /state=Q2_OWN_PTY/);
  const replacement = await terminal.open('b'.repeat(64), true);
  assert.notEqual(replacement.id, resumed.id);
  terminal.end(replacement.id);
  console.log('PASS: actual ordinary-UID PTY resume preserves shell; stale handle and other owner rejected; replacement works');
} finally { terminal.close(); }

if (await access('/dev/shm').then(() => true, () => false)) {
  const fixture = await mkdtemp('/dev/shm/codex-q2-mount-');
  try {
    const executable = path.join(fixture, 'probe.sh');
    await writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    await assert.rejects(promisify(execFile)(executable), { code: 'EACCES' });
    console.log('PASS: native Linux noexec refuses direct file execution in the disposable mount fixture');
  } finally { await rm(fixture, { recursive: true, force: true }); }
}

const codexHome = await mkdtemp(path.join(os.tmpdir(), 'codex-q2-native-'));
const cli = new Codex(codexHome, codexHome, undefined, async () => {});
try {
  await cli.ready;
  const { thread } = await cli.request('thread/start', { cwd: codexHome });
  assert.ok(thread.id);
  await cli.request('thread/delete', { threadId: thread.id });
  try {
    const absent = randomUUID();
    await cli.request('thread/delete', { threadId: absent });
    console.log('PASS: native thread/delete accepts a nonexistent UUID idempotently');
  } catch (error) {
    assert.ok(error instanceof CodexRpcError, 'native API returned a structured absence error');
    console.log('PASS: native thread/delete absence: ' + error.message.replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi, '[fixture-id]'));
  }
} finally { cli.close(); await rm(codexHome, { recursive: true, force: true }); }
