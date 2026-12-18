import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import ssh2 from 'ssh2';

const privateKey = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });

test('Windows OpenSSH uses the current profile password and pins the same host key at a changed port', {
  skip: process.platform !== 'win32', timeout: 65_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codexch native ssh '));
  const config = join(dir, 'profiles.json'), known = join(dir, 'known_hosts'), wrapper = join(dir, 'check.ps1');
  const key = privateKey(), servers = [], clients = new Set();
  let attempts = 0;

  async function listen(hostKey, password) {
    const server = new ssh2.Server({ hostKeys: [hostKey] }, connection => {
      clients.add(connection);
      connection.on('error', () => {});
      connection.on('close', () => clients.delete(connection));
      connection.on('authentication', context => {
        if (context.method === 'password') attempts++;
        if (context.method === 'password' && context.username === 'codex-web-deploy' && context.password === password) context.accept();
        else context.reject(['password']);
      });
      connection.on('session', accept => accept().on('exec', (open, deny, request) => {
        if (request.command !== 'true') return deny();
        const channel = open();
        channel.write('native-ssh-fixture-ok\n');
        channel.exit(0);
        channel.end();
      }));
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  }

  async function connect(port, password) {
    await writeFile(config, JSON.stringify({ profile_SG_TEST: {
      deploy_ssh: { host: '127.0.0.1', port, username: 'codex-web-deploy', authentication: 'password', password },
      api: [{ id: 'main', name: 'fixture', api: 'https://fixture.example/' }],
    } }));
    return new Promise(resolve => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wrapper, config, known],
        { windowsHide: true, timeout: 18_000 }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    });
  }

  try {
    await writeFile(wrapper, `param([string]$Config, [string]$Known)
$ErrorActionPreference = 'Stop'
. (Join-Path (Get-Location) 'tool/ssh-connection.ps1')
$client = Get-ProjectSshClient -ConfigFile $Config -Profile profile_SG_TEST -KnownHostsFile $Known
try {
    $sshArguments = @($client.Arguments) + @('--', $client.HostName, 'true')
    Invoke-ProjectSsh $client $sshArguments
    exit $LASTEXITCODE
} finally { Close-ProjectSshClient $client }
`);
    const oldPassword = 'old fixture & %', newPassword = 'new fixture & !';
    const first = await listen(key, oldPassword);
    await writeFile(known, `[127.0.0.1]:${first} ssh-rsa ${ssh2.utils.parseKey(key).getPublicSSH().toString('base64')}\n`);
    const initial = await connect(first, oldPassword);
    assert.equal(initial.error, null, initial.stderr);
    assert.match(initial.stdout, /native-ssh-fixture-ok/);

    const second = await listen(key, newPassword);
    const moved = await connect(second, newPassword);
    assert.equal(moved.error, null, moved.stderr);
    assert.match(moved.stdout, /native-ssh-fixture-ok/);
    assert.ok((await readFile(known, 'utf8')).includes(`[127.0.0.1]:${second} ssh-rsa `));
    assert.equal(attempts, 2);
    assert.ok(![initial, moved].some(run => [oldPassword, newPassword].some(password => (run.stdout + run.stderr).includes(password))));

    const untrusted = await listen(privateKey(), newPassword);
    const rejected = await connect(untrusted, newPassword);
    assert.ok(rejected.error);
    assert.equal(attempts, 2);
    assert.ok(!(await readFile(known, 'utf8')).includes(`[127.0.0.1]:${untrusted} `));
  } finally {
    for (const client of clients) client.destroy();
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    await rm(dir, { recursive: true, force: true });
  }
});
