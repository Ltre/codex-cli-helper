import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Accounts } from '../apps/server/accounts.js';
import { FileGuard } from '../apps/server/guard.js';
import { PreviewPairs } from '../apps/server/preview-pairs.js';

test('exact copies pair with native previews and remain paired after the original is removed', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-preview-pair-'));
  const generated = path.join(root, 'native', 'thread'), delivery = path.join(root, 'delivery');
  await Promise.all([mkdir(generated, { recursive: true }), mkdir(delivery)]);
  const homeGuard = await new FileGuard(root).init(), uploadGuard = await new FileGuard(delivery).init();
  const db = new DatabaseSync(':memory:');
  try {
    const guard = new PreviewPairs(db, homeGuard, uploadGuard, 'native');
    await Promise.all([
      writeFile(path.join(generated, 'original.png'), 'identical'),
      writeFile(path.join(delivery, 'renamed.png'), 'identical'),
      writeFile(path.join(delivery, 'different.png'), 'different'),
    ]);
    const candidates = { generated: ['thread/original.png'], uploads: ['renamed.png', 'different.png'] };
    const expected = [{ generated: 'thread/original.png', upload: 'renamed.png' }];
    assert.deepEqual((await guard.check(candidates)).pairs, expected);
    await rm(path.join(generated, 'original.png'));
    assert.deepEqual((await guard.check(candidates)).pairs, expected);
    await writeFile(path.join(delivery, 'renamed.png'), 'different!');
    assert.deepEqual((await guard.check(candidates)).pairs, []);
    await assert.rejects(guard.check({ generated: ['../delivery/renamed.png'], uploads: [] }));
  } finally {
    db.close(); await homeGuard.close(); await uploadGuard.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('device revocation affects one session and cannot target another account’s devices', async () => {
  const accounts = new Accounts(':memory:');
  try {
    const owner = await accounts.create('device-fixture', 'fixture device password');
    const other = await accounts.create('different-customer', 'fixture other password');
    const first = await accounts.login('device-fixture', 'fixture device password');
    const second = await accounts.login('device-fixture', 'fixture device password');
    accounts.trackDevice(first.token, 'web', 'fixture browser', '127.0.0.1', true);
    accounts.trackDevice(second.token, 'desktop', 'fixture desktop', '127.0.0.1', true);
    const devices = accounts.loginDevices(owner, first.token);
    assert.equal(devices.length, 2);
    const desktop = devices.find(device => device.kind === 'desktop');
    assert.ok(desktop && typeof desktop.id === 'string');
    assert.throws(() => accounts.kickDevice(other, desktop.id as string), /不存在/);
    accounts.kickDevice(owner, desktop.id);
    assert.equal(accounts.session(first.token)?.id, owner);
    assert.equal(accounts.session(second.token), undefined);
    assert.equal(accounts.loginDevices(owner, first.token)[0].current, 1);
  } finally { accounts.close(); }
});
