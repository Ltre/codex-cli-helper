import { lstat, mkdir, readdir, realpath, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { AppError, requireValue } from './common.js';
import { FileGuard, parts } from './guard.js';

const base = 'mydir/codex/workspace-list';
export const defaultWorkspaceBase = 'mydir/codex/workspace';

function defaultDirectory(name: string) {
  requireValue(/^\d{8}-\d{6}$/.test(name), '会话缺省工作区记录无效', 409);
  return defaultWorkspaceBase + '/' + name;
}

function directoryStat(file: string) {
  return lstat(file, { bigint: true }).then(info => {
    requireValue(info.isDirectory() && !info.isSymbolicLink(), '工作区目录已变化，请重新选择', 409);
    return info;
  });
}
const directoryId = (info: Awaited<ReturnType<typeof directoryStat>>) => `${info.dev}:${info.ino}`;

type WorkspaceMigration = {
  from: string; to: string; entries: { name: string; directory: boolean }[]; token: string;
};
type WorkspaceMove = { plan: WorkspaceMigration; identity: string; move: () => Promise<void> };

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

// Atomically replace the empty target directory with the whole source tree. A
// symlink in that tree is moved as an entry and is never followed.
export function withWorkspaceMove<T>(home: string, name: string, destination: string,
  action: (move: WorkspaceMove | undefined) => Promise<T>) {
  const source = defaultDirectory(name), target = workspaceDirectory(destination, '');
  return root(home, guard => guard.parent(target, async to => {
    const targetInfo = await guard.directory(target, async folder =>
      (await readdir(folder)).length ? undefined : directoryStat(folder));
    if (!targetInfo) return action(undefined);
    const snapshot = await guard.directory(source, async folder => ({
      info: await directoryStat(folder), entries: (await readdir(folder, { withFileTypes: true }))
        .map(entry => ({ name: entry.name, directory: entry.isDirectory() })),
    })).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!snapshot?.entries.length) return action(undefined);
    return guard.parent(source, async from => {
      const { info: sourceInfo, entries } = snapshot;
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      const identity = directoryId(sourceInfo);
      const plan = {
        from: '~/' + source, to: '~/' + target, entries,
        token: createHash('sha256').update(JSON.stringify([source, target, identity, directoryId(targetInfo), String(sourceInfo.ctimeNs), entries])).digest('hex'),
      };
      return action({ plan, identity, async move() {
        // Linux rename refuses a nonempty destination even if it changes after the check.
        const latest = await directoryStat(from);
        requireValue(directoryId(await directoryStat(to)) === directoryId(targetInfo) && directoryId(latest) === identity &&
          latest.ctimeNs === sourceInfo.ctimeNs, '工作区目录已变化，请重新选择', 409);
        try { await rename(from, to); }
        catch (error: any) {
          if (error.code === 'EXDEV') throw new AppError(409, '新旧工作区在不同文件系统，无法安全迁移。请选择同一文件系统的空目录。');
          if (['EEXIST', 'ENOTEMPTY', 'ENOENT', 'ENOTDIR'].includes(error.code))
            throw new AppError(409, '工作区内容已变化，请重新选择并确认。');
          throw error;
        }
      } });
    });
  }));
}

export function workspaceMoveState(home: string, name: string, destination: string, identity: string) {
  return root(home, async guard => {
    const isOriginal = (relative: string) => guard.directory(relative, async file => directoryId(await directoryStat(file)) === identity)
      .catch(error => { if (error.code === 'ENOENT') return false; throw error; });
    if (await isOriginal(workspaceDirectory(destination, ''))) return 'moved';
    if (await isOriginal(defaultDirectory(name))) return 'unmoved';
    return 'unknown';
  });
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
