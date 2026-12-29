import { userInfo } from 'node:os';
import { activated } from './http.js';
import { gateway } from './gateway.js';
import { worker } from './worker.js';
import { manager } from './manager.js';
import { AppError, jsonFile, requireValue, type GatewayConfig, type WorkerConfig } from './common.js';
import { verifyOuterIsolation } from './codex.js';
async function main() {
  process.umask(0o077);
  requireValue(process.platform === 'linux' && process.getuid!() !== 0, '生产服务仅允许Linux非root身份', 500);
  const role = process.argv[2];
  if (role === 'gateway') {
    requireValue(userInfo().username === 'codex-web-gateway', 'Gateway身份不符', 500);
    const config = await jsonFile<GatewayConfig>(process.env.APP_CONFIG || '/etc/codex-web-monitor/gateway.json');
    requireValue(config.host === '127.0.0.1' && config.port === 3210, 'Gateway只能监听固定回环端口', 500);
    requireValue((config.adminPort ?? 3211) === 3211, '后台只能监听固定回环端口', 500);
    const moduleUrl = new URL('./workflow.js', import.meta.url).href;
    const extension = async () => (await import(moduleUrl)).default;
    const client = await gateway(config, undefined, 'client', undefined, undefined, extension);
    const admin = await gateway(config, undefined, 'admin', undefined, undefined, extension);
    await client.listen({ host: config.host, port: config.port });
    try { await admin.listen({ host: config.host, port: config.adminPort ?? 3211 }); }
    catch (error) { await client.close(); await admin.close(); throw error; }
    const stop = async () => { await Promise.all([client.close(), admin.close()]); };
    process.once('SIGTERM', stop); process.once('SIGINT', stop);
  } else if (role === 'worker') {
    const config = await jsonFile<WorkerConfig>(process.env.APP_CONFIG!);
    await activated(await worker(config));
    try {
      await verifyOuterIsolation(config.homeDir);
      console.info('Worker UID %d 的 Codex 隔离检查通过', config.uid);
    } catch (error) {
      const reason = error instanceof AppError ? error.message : '无法读取隔离状态';
      console.warn('Worker UID %d 的 Codex 隔离检查未通过。%s', config.uid, reason);
    }
  } else if (role === 'manager') {
    requireValue(userInfo().username === 'codex-web-deploy', '管理进程身份不符', 500); await activated(manager());
  } else throw new Error('未知服务角色');
}
main().catch(() => { console.error('服务启动失败：请核对身份、受保护配置、Socket和运行目录。'); process.exitCode = 1; });
