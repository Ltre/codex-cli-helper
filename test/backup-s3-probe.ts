import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { BackupS3, backupDestination } from '../apps/server/backup-s3.js';
import { decryptBackup, encryptBackup } from '../apps/server/backups.js';

// This manually invoked probe exercises only an isolated non-customer test object.
const config = JSON.parse((await readFile('.local/S3API.fuck', 'utf8')).replace(/^\uFEFF/, '')) as Record<string, Record<string, string>>;
for (const [index, raw] of Object.values(config).entries()) {
  const fields = Object.fromEntries(Object.entries(raw).map(([name, value]) => [name.toLowerCase().replace(/[^a-z]/g, ''), value]));
  const client = new BackupS3(backupDestination({ endpoint: fields.url, accessKey: fields.appid, secretKey: fields.secret,
    bucket: fields.bucket, region: fields.region }));
  const bucket = await client.resolveBucket();
  const object = 'codex-backup-test/' + randomUUID() + '.cwmb', key = randomBytes(32), plain = randomBytes(2048);
  try {
    await client.put(bucket, object, encryptBackup(key, plain, object));
    assert.ok(decryptBackup(key, await client.getSmall(bucket, object), object).equals(plain));
  } finally { await client.remove(bucket, object); }
  await assert.rejects(client.getSmall(bucket, object), /HTTP 404/);
  console.log(`S3 destination ${index + 1}: PUT, read-back, decryption, deletion and absence verified`);
}
