import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mebibyte as mb } from '../packages/storage-units.js';
import { HomeStorageAlerts } from '../apps/server/home-storage-alerts.js';

test('HOME alerts compare allocated bytes with the current quota and send once per low-space episode', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE accounts(id INTEGER PRIMARY KEY,username TEXT,storage_quota INTEGER,admin INTEGER);
    CREATE TABLE environment_bindings(id TEXT PRIMARY KEY,account_id INTEGER REFERENCES accounts(id),uid INTEGER);
    CREATE TABLE recharge_operations(id INTEGER PRIMARY KEY,bot TEXT,chat TEXT);
    INSERT INTO recharge_operations VALUES (1, '', '');
    INSERT INTO accounts VALUES (1,'demo',${1024 * mb},0), (2,'admin',${1024 * mb},1);
    INSERT INTO environment_bindings VALUES ('env-1',1,1001), ('env-2',1,1002), ('admin-env',2,1003);`);
  const messages: string[] = [], inspected: number[] = [];
  let usage = 824 * mb, complete = true, fail = false;
  const alerts = new HomeStorageAlerts(db, async () => 'SG_TX', async ({ uid }) => {
    inspected.push(uid);
    if (uid === 1002) throw Error('Worker is busy');
    return { allocated: usage, complete, linuxUser: 'codex-user-demo' };
  }, async (_token, kind, body) => {
    assert.equal(kind, 'sendMessage');
    if (fail) throw Error('temporary Telegram failure');
    assert.ok(!(body instanceof FormData));
    assert.equal(body.chat_id, 'test-chat');
    messages.push(String(body.text));
  });
  try {
    await alerts.check();
    assert.deepEqual(inspected, []);
    db.exec("UPDATE recharge_operations SET bot='mock-token', chat='test-chat'");
    await alerts.check();
    assert.deepEqual(inspected, [1001, 1002]);
    assert.equal(messages.length, 0, 'exactly 200 MB remaining');
    usage++;
    fail = true;
    await alerts.check();
    assert.equal(messages.length, 0);
    fail = false;
    await Promise.all([alerts.check(), alerts.check()]);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /Web 客户：demo\n运行环境用户名：codex-user-demo\n服务器 Profile：SG_TX\n当前 HOME 磁盘占用：824 MB\nWeb 客户网盘配额：1,024 MB/);
    complete = false;
    usage = 700 * mb;
    await alerts.check();
    usage = 950 * mb;
    await alerts.check();
    assert.equal(messages.length, 1, 'an incomplete above-threshold sample cannot reset an alert');
    complete = true;
    db.exec(`UPDATE accounts SET storage_quota=${1200 * mb} WHERE id=1`);
    await alerts.check();
    usage = 1001 * mb;
    complete = false;
    await alerts.check();
    assert.equal(messages.length, 2, 'a confirmed recovery re-arms the alert');
    assert.match(messages[1], /至少 1,001 MB/);
    db.exec("DELETE FROM environment_bindings WHERE id='env-1'");
    assert.equal(db.prepare('SELECT count(*) AS n FROM home_storage_alerts').get()?.n, 0);
  } finally {
    await alerts.close();
    db.close();
  }
});
