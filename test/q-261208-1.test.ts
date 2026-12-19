import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import * as yauzl from 'yauzl';
import { FileGuard } from '../apps/server/guard.js';
import { folderArchive } from '../apps/server/folder-archive.js';
import { quotaView } from '../apps/server/codex.js';
import { displayTime } from '../apps/web/src/display-time.js';

test('folder ZIP preserves nesting and Unicode, keeps the exact size boundary, and rejects escapes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'q208-zip-'));
  const guard = await new FileGuard(root).init();
  try {
    await mkdir(path.join(root,'资料','empty'), { recursive: true });
    await writeFile(path.join(root,'资料','一.txt'), 'hello');
    const archive = await folderArchive(guard,'资料',5);
    assert.ok(archive);
    assert.equal(archive.name,'资料.zip');
    assert.equal(await folderArchive(guard,'资料',4),null);
    await assert.rejects(folderArchive(guard,'../资料'),/越界/);
    const result = await new Promise<Record<string,string>>((resolve,reject) => {
      yauzl.fromBuffer(archive.data,{lazyEntries:true},(error,zip) => {
        if (error) return reject(error);
        const entries: Record<string,string> = {};
        zip.on('error',reject).on('end',()=>resolve(entries));
        zip.on('entry',entry => {
          if (entry.fileName.endsWith('/')) { entries[entry.fileName] = ''; zip.readEntry(); return; }
          zip.openReadStream(entry, async (err,reader) => {
            if (err) return reject(err);
            try {
              const parts = [];
              for await (const chunk of reader) parts.push(chunk);
              entries[entry.fileName] = Buffer.concat(parts).toString();
              zip.readEntry();
            } catch (error) { reject(error); }
          });
        });
        zip.readEntry();
      });
    });
    assert.deepEqual(result,{'资料/':'','资料/empty/':'','资料/一.txt':'hello'});
  } finally { await guard.close(); await rm(root,{recursive:true,force:true}); }
});

test('folder ZIP keeps its directory handle alive until async enumeration finishes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'q208-zip-handle-'));
  await mkdir(path.join(root, 'archive-source'));
  await writeFile(path.join(root, 'archive-source', 'hello.txt'), 'hello');
  const guard = await new FileGuard(root).init();
  const open = fs.open, readdir = fs.readdir;
  let directoryHandle: Awaited<ReturnType<typeof open>> | undefined;
  const mockedOpen = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (typeof args[0] === 'string' && path.basename(args[0]) === 'archive-source') directoryHandle = handle;
    return handle;
  });
  const mockedReadDir = t.mock.method(fs, 'readdir', async (directory: string) => {
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(directoryHandle && directoryHandle.fd !== -1, 'directory closed before reading entries');
    return readdir(directory);
  });
  syncBuiltinESMExports();
  try {
    assert.ok(await folderArchive(guard, 'archive-source'));
  } finally {
    mockedReadDir.mock.restore();
    mockedOpen.mock.restore();
    syncBuiltinESMExports();
    await guard.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('quota exposes only unused reset cards and never invents missing account data', () => {
  assert.equal(quotaView({}).resetCredits, null);
  assert.deepEqual(quotaView({ rateLimitResetCredits: { availableCount: 3, credits: [
    { title: '可用额度卡', expiresAt: 1797000123, status: 'available', id: 'unused' },
    { title: '已使用', status: 'redeemed' },
  ] }}).resetCredits,{count:3,cards:[{id:'unused',title:'可用额度卡',expiresAt:1797000123}]});
  assert.match(displayTime('2026-12-07T22:12:00Z'), /2026\/12\/08 06:12:00/);
});
