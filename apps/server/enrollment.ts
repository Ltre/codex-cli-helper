import { readFile } from 'node:fs/promises';

// 使用内核记录的反向TCP连接UID，不能相信客户端自报的用户名或HTTP头。
export async function loopbackPeerUid(request: any) {
  if (process.platform !== 'linux') return undefined;
  const socket = request.raw?.socket;
  const remote = socket?.remotePort, local = socket?.localPort;
  if (!Number.isInteger(remote) || remote < 1 || !Number.isInteger(local) || local < 1) return undefined;
  if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(socket.remoteAddress) || !['127.0.0.1', '::ffff:127.0.0.1'].includes(socket.localAddress)) return undefined;
  const endpoint = (port: number) => '0100007F:' + port.toString(16).toUpperCase().padStart(4, '0');
  try {
    const rows = (await readFile('/proc/net/tcp', 'utf8')).trim().split('\n').slice(1);
    const row = rows.map(line => line.trim().split(/\s+/)).find(fields => fields[1] === endpoint(remote) && fields[2] === endpoint(local) && fields[3] === '01');
    const uid = row && Number(row[7]);
    return Number.isInteger(uid) && uid! >= 0 ? uid : undefined;
  } catch { return undefined; }
}

export async function deployEnrollment(request: any) {
  const peer = await loopbackPeerUid(request);
  if (peer === undefined) return false;
  try {
    const record = (await readFile('/etc/passwd', 'utf8')).split('\n').find(line => line.startsWith('codex-web-deploy:'));
    const uid = record ? Number(record.split(':')[2]) : undefined;
    return typeof uid === 'number' && Number.isInteger(uid) && uid > 0 && peer === uid;
  } catch { return false; }
}
