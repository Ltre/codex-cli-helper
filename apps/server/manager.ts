import { spawn } from 'node:child_process';
import { server } from './http.js';
import { requireValue } from './common.js';
type Run = (entry: 'create-user' | 'manage-services', input: string) => Promise<{ code: number | null; output: string }>;
const runHelper: Run = (entry, input) => new Promise((resolve, reject) => {
  const child = spawn('/usr/bin/sudo', ['-n', '/opt/codex-web-provision/' + entry], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C' } });
  let output = ''; const timeout = setTimeout(() => child.kill('SIGTERM'), 120_000);
  child.stdout.on('data', data => { output += data.toString(); if (output.length > 2 * 1024 ** 2) child.kill('SIGTERM'); });
  child.stderr.on('data', () => { /* 不返回或记录凭证/PAM原文 */ });
  child.on('error', error => { clearTimeout(timeout); reject(error); });
  child.on('close', code => { clearTimeout(timeout); resolve({ code, output }); });
  child.stdin.on('error', () => {}); child.stdin.end(input);
});
export function manager(run: Run = runHelper) {
  const app = server(); let busy = false;
  for (const operation of ['scan', 'delete', 'stop'] as const) app.post('/customers/' + operation, async (request, reply) => {
    const b = request.body as any;
    requireValue(Number.isInteger(b?.uid) && b.uid >= 1000 && b.uid < 65534, '客户UID无效');
    requireValue(operation !== 'delete' || typeof b.confirmation === 'string' && /^[a-f0-9]{64}$/.test(b.confirmation), '缺少有效扫描确认值');
    requireValue(operation !== 'stop' || typeof b.process === 'string' && /^[1-9][0-9]{0,8}:[0-9]{1,16}$/.test(b.process), '无效的进程标识');
    requireValue(!busy, '另一个客户管理操作正在执行，请稍后重试', 409); busy = true;
    try {
      const parameter = operation === 'delete' ? b.confirmation : operation === 'stop' ? b.process : '';
      const result = await run('manage-services', 'customer-' + operation + ' ' + b.uid + (parameter ? ' ' + parameter : '') + '\n');
      let value; try { value = JSON.parse(result.output); } catch { /* 旧root入口无此操作时明确提示安装配套版本 */ }
      if (result.code !== 0 || !value) return reply.code(409).send({ error: value?.error || '客户管理入口尚未更新或检查失败。请由root安装本次配套辅助程序后重试；未授予额外sudo权限。' });
      return value;
    } finally { busy = false; }
  });
  app.post('/provision', async (request, reply) => {
    const body = request.body as any;
    requireValue(body && typeof body.linuxUser === 'string' && /^codex-user-[a-z][a-z0-9-]{0,20}$/.test(body.linuxUser), '受管Linux用户名无效');
    requireValue(typeof body.password === 'string' && Buffer.byteLength(body.password) >= 12 && Buffer.byteLength(body.password) <= 256 && !/[\x00-\x1f\x7f]/.test(body.password), 'Linux初始密码须为12～256字节且无控制字符');
    requireValue(!busy, '另一个开通操作正在执行，请核对结果后重试', 409); busy = true;
    try {
      const result = await run('create-user', body.linuxUser + '\n' + body.password + '\n');
      let created: any; try { created = JSON.parse(result.output); } catch { /* 已可能创建，禁止自动重试 */ }
      if (result.code !== 0 || created?.linuxUser !== body.linuxUser || !Number.isInteger(created?.uid) || created.uid < 1000 || created.uid >= 65534) return reply.code(502).send({ error: 'Linux开通未完成，可能已有残留，请先核对；禁止盲目重试' });
      let prepared = false;
      try { prepared = (await run('manage-services', 'worker ' + created.uid + '\n')).code === 0; } catch { /* Linux身份已存在，返回分阶段结果，不重建 */ }
      return { linuxUser: created.linuxUser, uid: created.uid, workerPrepared: prepared };
    } finally { busy = false; delete body.password; }
  });
  return app;
}
