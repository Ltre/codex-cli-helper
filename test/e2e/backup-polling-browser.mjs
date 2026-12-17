import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';

const [chrome, destination] = process.argv.slice(2);
if (!chrome || !destination) throw Error('Usage: node test/e2e/backup-polling-browser.mjs <Chrome> <output directory>');
const output = path.resolve(destination);
await mkdir(output, { recursive: true });
const profile = await mkdtemp(path.join(output, 'backup-polling-profile-'));
const fixture = spawn(process.execPath, ['test/e2e/totp-page-fixture.mjs', '--admin-view', '--slow-backup'], { windowsHide: true });
const lines = createInterface({ input: fixture.stdout });
const timeout = setTimeout(() => fixture.kill(), 10_000);
try {
  const [line] = await Promise.race([once(lines, 'line'), once(fixture, 'close').then(() => { throw Error('Fixture startup failed'); })]);
  clearTimeout(timeout);
  const viewer = spawn(process.execPath, ['test/e2e/chrome-viewport.mjs', chrome, profile, JSON.parse(line).url + '/',
    '1280', '900', path.join(output, 'backup-polling.png'), '--check-slow-backup'], { windowsHide: true, stdio: 'inherit' });
  const [code] = await once(viewer, 'close');
  if (code !== 0) throw Error('Slow backup polling browser check failed');
} finally {
  clearTimeout(timeout);
  lines.close();
  fixture.kill();
}
