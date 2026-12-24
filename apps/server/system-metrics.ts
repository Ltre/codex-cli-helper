import { lstat, readFile, readdir, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { GatewayConfig } from './common.js';

const counters = (values: number[]) => values.every(Number.isFinite) ? values : undefined;
async function sysText(file: string) { return readFile(file, 'utf8').catch(() => ''); }
const fields = (line: string) => line.trim().split(/\s+/);
const keyed = (text: string) => Object.fromEntries(text.trim().split('\n').filter(Boolean).map(line => {
  const [key, value] = fields(line);
  return [key, Number(value)];
}));
async function cgroupMetrics(root: string) {
  const [cpu, memory, io, pids] = await Promise.all(['cpu.stat', 'memory.current', 'io.stat', 'cgroup.procs'].map(name => sysText(path.join(root, name))));
  const ioRows = io.trim().split('\n').filter(Boolean).map(line => {
    const numbers = Object.fromEntries(fields(line).slice(1).map(part => part.split('=')));
    return [Number(numbers.rbytes ?? 0), Number(numbers.wbytes ?? 0)];
  });
  return { cpuMicros: keyed(cpu).usage_usec ?? null, memory: memory.trim() ? Number(memory) : null,
    ioRead: io ? ioRows.reduce((sum, row) => sum + row[0], 0) : null, ioWrite: io ? ioRows.reduce((sum, row) => sum + row[1], 0) : null,
    processes: pids.trim().split('\n').filter(Boolean).map(Number), networkRead: null, networkWrite: null, diskUsed: null as number | null };
}

export async function systemMetrics(config: GatewayConfig, users: { uid: number; username: string }[],
  usedSpace: (uid: number) => Promise<number | null> = async () => null) {
  const [rawCpu, mem, network, io, own, volumes, dev] = await Promise.all([
    sysText('/proc/stat'), sysText('/proc/meminfo'), sysText('/proc/net/dev'), sysText('/proc/diskstats'), sysText('/proc/self/cgroup'),
    statfs(config.stateDir), readdir('/sys/block').catch(() => [] as string[]),
  ]);
  const cpu = counters(fields(rawCpu.split('\n')[0]).slice(1, 9).map(Number));
  const memory = keyed(mem.replaceAll(':', ''));
  const interfaces = network.split('\n').slice(2).flatMap(line => {
    const [name, data] = line.split(':');
    if (!data || name.trim() === 'lo') return [];
    const bytes = counters(fields(data).map(Number));
    return bytes && bytes.length >= 9 ? [{ name: name.trim(), rx: bytes[0], tx: bytes[8] }] : [];
  });
  const disks = io.trim().split('\n').flatMap(line => {
    const row = fields(line);
    return dev.includes(row[2]) && !/^(loop|ram|zram)/.test(row[2]) ? [{ name: row[2], read: Number(row[5]) * 512, write: Number(row[9]) * 512 }] : [];
  });
  const ownGroup = /^0::(\/[^\n]+)$/m.exec(own)?.[1];
  const base = '/sys/fs/cgroup/system.slice';
  const workerSlice = await readdir(base).catch(() => [] as string[]);
  const workerParent = workerSlice.find(name => /^system-codex(?:\\x2d|-)web(?:\\x2d|-)worker\.slice$/.test(name));
  const userRows = await Promise.all(users.map(async user => ({
    ...user, ...await cgroupMetrics(path.join(base, workerParent ?? '', 'codex-web-worker@' + user.uid + '.service')),
  })));
  const running = userRows.filter(row => row.processes.length);
  for (let i = 0; i < running.length; i += 4) {
    await Promise.all(running.slice(i, i + 4).map(async row => { row.diskUsed = await usedSpace(row.uid); }));
  }
  const serviceRows = await Promise.all([
    { name: 'codex-web-gateway.service', group: ownGroup ? '/sys/fs/cgroup' + ownGroup : path.join(base, 'codex-web-gateway.service') },
    { name: 'codex-web-manager.service', group: path.join(base, 'codex-web-manager.service') },
  ].map(async service => ({ name: service.name, ...await cgroupMetrics(service.group) })));
  const entries = await readdir(config.workerRegistry).catch(() => [] as string[]);
  const maintenance = await Promise.all([
    '/opt/codex-web-provision/create-user', '/opt/codex-web-provision/manage-customers',
    '/usr/local/bin/codexch-customer-shell', '/etc/systemd/system/codexch-customer-shelld@.service',
    '/etc/systemd/system/codexch-customer-shelld@.socket',
  ].map(async file => ({ file, installed: (await lstat(file).catch(() => undefined))?.isFile() === true })));
  const shellSockets = await readdir('/run/codexch-customer-shelld', { withFileTypes: true }).catch(() => []);
  const listeners = shellSockets.filter(entry => entry.isSocket() && /^codex-user-[a-z][a-z\d-]{0,20}\.sock$/.test(entry.name))
    .map(entry => entry.name);
  const totals = (key: 'cpuMicros' | 'memory' | 'ioRead' | 'ioWrite') => {
    const numbers = [...serviceRows, ...userRows].flatMap(row => row[key] == null ? [] : [row[key]!]);
    return numbers.length ? numbers.reduce((sum, value) => sum + value, 0) : null;
  };
  return { time: Date.now(), overview: {
    cpu: cpu && cpu.length >= 5 ? { total: cpu.reduce((sum, value) => sum + value, 0), idle: cpu[3] + cpu[4] } : null,
    load: os.loadavg(), memoryTotal: os.totalmem(), memoryAvailable: memory.MemAvailable ? memory.MemAvailable * 1024 : os.freemem(),
    diskTotal: volumes.blocks * volumes.bsize, diskAvailable: volumes.bavail * volumes.bsize, interfaces, disks,
  }, system: {
    cpuMicros: totals('cpuMicros'), memory: totals('memory'), ioRead: totals('ioRead'), ioWrite: totals('ioWrite'),
    networkRead: null, networkWrite: null,
    diskUsed: userRows.some(row => row.diskUsed !== null) ? userRows.reduce((sum, row) => sum + (row.diskUsed ?? 0), 0) : null,
    diskCoverage: userRows.filter(row => row.diskUsed !== null).length,
  }, users: userRows, assets: {
    directories: [config.stateDir, config.workerRegistry, '/opt/codex-web-monitor', '/opt/codex-web-provision'],
    files: [path.join(config.stateDir, 'accounts.sqlite'), '/opt/codex-web-monitor/dist/server/entry.js', '/opt/codex-web-provision/manage-customers'],
    sockets: [config.managerSocket, ...users.map(user => '/run/codex-web-monitor/worker-' + user.uid + '.sock')],
    maintenance, listeners,
    services: [...serviceRows, ...userRows.filter(row => entries.includes(row.uid + '.json'))
      .map(row => ({ uid: row.uid, name: 'codex-web-worker@' + row.uid + '.service', processes: row.processes }))],
  } };
}
