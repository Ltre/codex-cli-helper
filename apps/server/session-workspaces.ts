import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { requireValue } from './common.js';
import { FileGuard, parts } from './guard.js';

const base = 'mydir/codex/workspace-list';

async function root<T>(home: string, action: (guard: FileGuard) => Promise<T>) {
  const guard = await new FileGuard(home).init();
  try {
    await guard.parent(base, async folder => {
      try { await mkdir(folder, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    });
    return await action(guard);
  } finally { await guard.close(); }
}

export function resolveSessionWorkspace(home: string, value: unknown) {
  const segments = parts(value);
  return root(home, guard => guard.directory([base, ...segments].join('/'), async anchored => {
    const expected = path.join(guard.root, base, ...segments);
    requireValue(await realpath(anchored) === expected, '工作区目录已变化，请重新选择', 409);
    return expected;
  }));
}

export function workspaceDirectory(workspace: string, value: unknown) {
  return [base, ...parts(workspace), ...parts(value, true)].join('/');
}

export function browseSessionWorkspace(home: string, workspace: string, value: unknown) {
  const directory = workspaceDirectory(workspace, value);
  return root(home, guard => guard.directory(directory, async folder => {
    const names = (await readdir(folder, { withFileTypes: true })).filter(entry => entry.isFile() || entry.isDirectory());
    const files: { name: string; directory: boolean; size: number; modified: string }[] = [];
    for (let i = 0; i < names.length; i += 64) {
      const batch = await Promise.all(names.slice(i, i + 64).map(async ({ name }) => {
        const stat = await lstat(path.join(folder, name)).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!stat || !(stat.isFile() || stat.isDirectory())) return;
        return { name, directory: stat.isDirectory(), size: stat.size, modified: stat.mtime.toISOString() };
      }));
      for (const entry of batch) if (entry) files.push(entry);
    }
    files.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, 'zh-CN'));
    return { workspace, files };
  }));
}

export function listSessionWorkspaces(home: string, value: unknown) {
  const segments = parts(value, true);
  return root(home, guard => guard.directory([base, ...segments].join('/'), async folder => ({
    files: (await readdir(folder, { withFileTypes: true })).filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
      .map(entry => ({ name: entry.name, path: [...segments, entry.name].join('/'), directory: true }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
  })));
}

export function createSessionWorkspace(home: string, value: unknown) {
  const segments = parts(value);
  return root(home, guard => guard.parent([base, ...segments].join('/'), async folder => {
    await mkdir(folder, { mode: 0o700 });
    return { path: segments.join('/') };
  }));
}
