import { userInfo } from 'node:os';
import { activated } from './http.js';
import { gateway } from './gateway.js';
import { worker } from './worker.js';
import { manager } from './manager.js';
import { jsonFile, requireValue, type GatewayConfig, type WorkerConfig } from './common.js';
async function main() {
  process.umask(0o077);
  requireValue(process.platform === 'linux' && process.getuid!() !== 0, '生产服务仅允许Linux非root身份', 500);
  const role = process.argv[2];
  if (role === 'gateway') {
    requireValue(userInfo().username === 'codex-web-gateway', 'Gateway身份不符', 500);
    const config = await jsonFile<GatewayConfig>(process.env.APP_CONFIG || '/etc/codex-web-monitor/gateway.json');
    requireValue(config.host === '127.0.0.1' && config.port === 3210, 'Gateway只能监听固定回环端口', 500);
    const app = await gateway(config); await app.listen({ host: config.host, port: config.port });
  } else if (role === 'worker') {
    const config = await jsonFile<WorkerConfig>(process.env.APP_CONFIG!); await activated(await worker(config));
  } else if (role === 'manager') {
    requireValue(userInfo().username === 'codex-web-deploy', '管理进程身份不符', 500); await activated(manager());
  } else throw new Error('未知服务角色');
}
main().catch(() => { console.error('服务启动失败：请核对身份、受保护配置、Socket和运行目录。'); process.exitCode = 1; });
