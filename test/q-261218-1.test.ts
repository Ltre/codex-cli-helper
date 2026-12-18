import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { gateway } from '../apps/server/gateway.js';

test('gateway shutdown releases upgraded real-time connections before closing HTTP', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'codex-gateway-close-'));
  const app = await gateway({ host: '127.0.0.1', port: 0, stateDir, workerRegistry: stateDir, managerSocket: 'unused' });
  let socket: WebSocket | undefined;
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    socket = new WebSocket(address.replace(/^http/, 'ws') + '/socket.io/?EIO=4&transport=websocket');
    const [connected] = await once(socket, 'message', { signal: AbortSignal.timeout(3000) });
    assert.match(connected.data, /^0\{"sid"/);
    const disconnected = once(socket, 'close', { signal: AbortSignal.timeout(3000) });
    await Promise.all([app.close(), disconnected]);
  } finally {
    socket?.close();
    await app.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
