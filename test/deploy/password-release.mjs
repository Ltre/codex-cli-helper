import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';

const privateKey = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
const publicKey = key => ssh2.utils.parseKey(key).getPublicSSH().toString('base64');
const helper = fileURLToPath(new URL('../../tool/deploy-via-ssh/password-release.mjs', import.meta.url));
const deploy = fileURLToPath(new URL('../../tool/deploy-via-ssh/deploy.ps1', import.meta.url));
const full = process.platform === 'win32' && process.env.CODEX_TEST_FULL_WINDOWS_DEPLOY === '1';

function invoke(request) {
  const child = spawn(process.execPath, [helper], { stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  child.stdin.end(JSON.stringify(request));
  return once(child, 'close').then(([code]) => ({ code, output }));
}

test('密码发布按主机密钥、登录、上传、远端发布的顺序运行', { timeout: full ? 180_000 : 25_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'codexch-ssh-fixture-'));
  const key = privateKey();
  const password = '不写入日志的模拟密码';
  const archive = join(directory, 'release.tar.gz');
  const knownHosts = join(directory, 'known_hosts');
  const clients = new Set();
  const operations = [];
  const uploaded = [];
  const bundleBytes = () => Buffer.concat(uploaded.toSorted((a, b) => a.offset - b.offset).map(row => row.data));
  let uploadedBytes = 0;
  let exitCode = 0;
  const server = new ssh2.Server({ hostKeys: [key] }, client => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => {});
    client.on('authentication', context => {
      operations.push(['auth', context.method]);
      if (context.method === 'password' && context.username === 'codex-web-deploy' && context.password === password) context.accept();
      else context.reject(['password']);
    });
    client.on('session', accept => {
      const session = accept();
      session.on('exec', (open, _, info) => {
        operations.push(info.command);
        const channel = open();
        channel.exit(info.command === 'publish' ? exitCode : 0);
        channel.end();
      });
      session.on('sftp', open => {
        const sftp = open();
        const ok = ssh2.utils.sftp.STATUS_CODE.OK;
        sftp.on('OPEN', (id, name) => { operations.push(name); sftp.handle(id, Buffer.from([0])); });
        sftp.on('WRITE', (id, _, offset, data) => {
          uploaded.push({ offset, data });
          uploadedBytes += data.length;
          sftp.status(id, ok);
        });
        sftp.on('CLOSE', id => sftp.status(id, ok));
      });
    });
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const record = `[127.0.0.1]:${port} ssh-rsa `;
    await writeFile(archive, 'archive data');
    await writeFile(knownHosts, record + publicKey(privateKey()) + '\n');
    const request = { host: '127.0.0.1', port, password, archive, knownHosts: [knownHosts],
      sshKeygen: 'ssh-keygen', target: '/stage/release.tar.gz', prepare: 'prepare', release: 'publish' };
    const wrongKey = await invoke(request);
    assert.equal(wrongKey.code, 1, wrongKey.output);
    assert.deepEqual(operations, []);

    await writeFile(knownHosts, record + publicKey(key) + '\n');
    const valid = await invoke(request);
    assert.equal(valid.code, 0, valid.output + JSON.stringify(operations));
    assert.equal(bundleBytes().toString(), 'archive data');
    assert.deepEqual(operations, [['auth', 'password'], 'prepare', '/stage/release.tar.gz', 'publish']);

    uploaded.length = 0;
    uploadedBytes = 0;
    exitCode = 7;
    const failed = await invoke(request);
    assert.equal(failed.code, 1, failed.output);
    assert.doesNotMatch(valid.output + wrongKey.output + failed.output, new RegExp(password));

    if (full) {
      exitCode = 0;
      uploaded.length = 0;
      uploadedBytes = 0;
      const api = 'https://profile-fixture.example.invalid/';
      const config = join(directory, 'fixture profiles.json');
      await writeFile(config, JSON.stringify({ profile_SG_PROD: {
        deploy_ssh: { host: request.host, port, username: 'codex-web-deploy', authentication: 'password', password },
        api: [{ id: 'main', name: '当前所选线路', api }],
      } }));
      const env = { ...process.env };
      const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
      env[pathKey] = [dirname(process.execPath), env[pathKey]].filter(Boolean).join(delimiter);
      const command = spawn('powershell.exe', ['-NoProfile', '-File', deploy, '-ConfigFile', config,
        '-Profile', 'profile_SG_PROD', '-DesktopOutputRoot', join(directory, 'desktop'), '-KnownHostsFile', knownHosts, '-SkipBuild'], { env });
      let output = '';
      command.stdout.on('data', chunk => { output += chunk; });
      command.stderr.on('data', chunk => { output += chunk; });
      const [code] = await once(command, 'close');
      assert.equal(code, 0, output);
      assert.doesNotMatch(output, new RegExp(password));
      const bundle = bundleBytes();
      const checksum = createHash('sha256').update(bundle).digest('hex');
      assert.ok(operations.at(-1).includes(checksum));
      await writeFile(archive, bundle);
      const contents = spawnSync('tar.exe', ['-tzf', archive], { encoding: 'utf8' });
      assert.equal(contents.status, 0, contents.stderr);
      assert.match(contents.stdout, /dist\/desktop\/CodexCH\.exe/);
      assert.match(contents.stdout, /scripts\/check-node-version\.mjs/);
      assert.doesNotMatch(contents.stdout, /\.local|fixture profiles|known_hosts/);
      const executable = spawnSync('tar.exe', ['-xOzf', archive, 'dist/desktop/CodexCH.exe'], { maxBuffer: 40 * 1024 * 1024 });
      assert.equal(executable.status, 0);
      assert.ok(executable.stdout.includes(Buffer.from(api)));
      const local = join(directory, 'desktop', 'profile_SG_PROD');
      const localExe = await readFile(join(local, 'CodexCH.exe'));
      assert.equal(createHash('sha256').update(localExe).digest('hex'), createHash('sha256').update(executable.stdout).digest('hex'));
      const update = JSON.parse(await readFile(join(local, 'desktop-update.json'), 'utf8'));
      assert.equal(update.profile, 'profile_SG_PROD');
      assert.equal(update.size, localExe.length);
      assert.equal(update.sha256, createHash('sha256').update(localExe).digest('hex'));
      assert.ok(localExe.includes(Buffer.from(update.build)));
      assert.ok(localExe.includes(Buffer.from('codexch_profile_SG_PROD')));
      assert.match(contents.stdout, /dist\/desktop\/desktop-update\.json/);
      assert.doesNotMatch(contents.stdout, /\.dpapi|sessions-.*\.dat/);
    }
  } finally {
    for (const client of clients) client.end();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
