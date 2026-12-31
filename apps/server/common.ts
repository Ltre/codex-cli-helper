import { readFile, lstat, mkdir } from 'node:fs/promises';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
export class AppError extends Error {
  constructor(public statusCode: number, message: string, public code?: string) { super(message); }
}
export function requireValue(condition: unknown, message: string, status = 400, code?: string): asserts condition {
  if (!condition) throw new AppError(status, message, code);
}
export const secret = () => randomBytes(32).toString('hex');
export function equal(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
export async function jsonFile<T>(file: string): Promise<T> { return JSON.parse(await readFile(file, 'utf8')); }
export async function privateDirectory(directory: string) {
  const absolute = path.resolve(directory);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const component = current;
    const info = await lstat(component).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      await mkdir(component, { mode: 0o700 }).catch((failure: NodeJS.ErrnoException) => {
        if (failure.code !== 'EEXIST') throw failure;
      });
      return lstat(component);
    });
    requireValue(info.isDirectory() && !info.isSymbolicLink(), '目录存在链接或类型冲突');
  }
  const s = await lstat(absolute);
  if (process.getuid) requireValue(s.uid === process.getuid(), '业务目录属主不符');
}
export interface WorkerConfig {
  uid: number; socket: string; homeDir: string; sessionsDir: string;
  uploadDir: string; trashDir: string; stateDir: string; desktopDir?: string; generatedImagesDir?: string;
}
export interface GatewayConfig {
  host: string; port: number; adminPort?: number; stateDir: string; workerRegistry: string;
  managerSocket: string; secureCookie?: boolean; allowedOrigins?: string[];
}
