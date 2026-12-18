import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import ssh2 from 'ssh2';

export function trustedHostKeys(sshKeygen, knownHosts, host, port) {
  const name = port === 22 ? host : `[${host}]:${port}`;
  const keys = new Map();
  const revoked = new Set();
  for (const file of knownHosts) {
    const result = spawnSync(sshKeygen, ['-F', name, '-f', file], { encoding: 'utf8', windowsHide: true });
    if (result.error || ![0, 1].includes(result.status) || result.stderr) throw Error('无法读取 SSH 主机密钥记录。');
    for (const line of result.stdout.split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue;
      const fields = line.trim().split(/\s+/);
      if (fields[0] === '@revoked') revoked.add(fields[3]);
      else if (!fields[0].startsWith('@') && fields[2]) keys.set(fields[2], fields[1]);
    }
  }
  for (const key of revoked) keys.delete(key);
  if (!keys.size) throw Error('没有此 SSH 主机和端口的可信密钥记录。请先独立核对指纹，用 OpenSSH 保存主机密钥。');
  return keys;
}

function runCommand(client, command, failure) {
  return new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error) return reject(Error(failure));
      stream.pipe(process.stdout, { end: false });
      stream.stderr.pipe(process.stderr, { end: false });
      stream.on('error', () => reject(Error(failure)));
      stream.on('close', code => code === 0 ? resolve() : reject(Error(failure)));
      stream.end();
    });
  });
}

async function upload(client, source, target) {
  const sftp = await new Promise((resolve, reject) => client.sftp((error, session) => error ? reject(error) : resolve(session)));
  const fileSize = statSync(source).size;
  let lastLog = 0;
  try {
    await new Promise((resolve, reject) => sftp.fastPut(source, target, {
      fileSize, concurrency: 16, chunkSize: 32 * 1024,
      step(total, _chunk, bytes) {
        if (total === bytes || Date.now() - lastLog >= 2000) {
          console.log(`SFTP ${total}/${bytes} B（${Math.floor(total / bytes * 100)}%）`);
          lastLog = Date.now();
        }
      },
    }, error => error ? reject(error) : resolve()));
  } finally { sftp.end(); }
}

export async function publishWithPassword(request) {
  const keys = trustedHostKeys(request.sshKeygen, request.knownHosts, request.host, request.port);
  const algorithms = [...new Set([...keys.values()].flatMap(type =>
    type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256'] : [type]))];
  const client = new ssh2.Client();
  let failure = 'SSH 登录失败，请核对服务器主机密钥、端口和 Deploy 密码。';
  try {
    await new Promise((resolve, reject) => {
      client.on('error', error => reject(Error(error.level === 'handshake'
        ? 'SSH 握手失败，请核对主机密钥记录及服务器支持的密钥算法。' : failure)));
      client.once('close', () => reject(Error(failure)));
      client.on('ready', async () => {
        try {
          failure = '无法检查 Deploy 身份或创建远端暂存目录。';
          await runCommand(client, request.prepare, failure);
          failure = 'SFTP 上传失败，尚未切换已运行版本。';
          const uploadStarted = Date.now();
          console.log('SSH 验证通过，开始上传发布包。');
          await upload(client, request.archive, request.target);
          console.log(`发布包上传完成（${((Date.now() - uploadStarted) / 1000).toFixed(1)} 秒）。`);
          failure = '服务器发布失败，请核对上一条阶段输出。';
          await runCommand(client, request.release, failure);
          resolve();
        } catch { reject(Error(failure)); }
      });
      client.connect({
        host: request.host, port: request.port, username: 'codex-web-deploy',
        password: request.password, authHandler: ['password'],
        hostVerifier: key => keys.has(key.toString('base64')),
        algorithms: { serverHostKey: algorithms }, keepaliveInterval: 30_000,
      });
    });
  } finally { client.end(); }
}

if (process.argv[1] && import.meta.filename === realpathSync(process.argv[1])) {
  let request;
  try { request = JSON.parse(readFileSync(0, 'utf8')); }
  catch { console.error('无法读取 SSH 发布参数。'); process.exit(1); }
  try { await publishWithPassword(request); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
