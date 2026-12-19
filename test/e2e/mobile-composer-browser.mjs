import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';

const [chrome, destination] = process.argv.slice(2);
if (!chrome || !destination) throw Error('Usage: node test/e2e/mobile-composer-browser.mjs <Chrome> <evidence directory>');
const output = path.resolve(destination);
await mkdir(output, { recursive: true });

async function check(width, variant, height = 900) {
  const name = `${variant}-${width}`;
  const profile = await mkdtemp(path.join(output, name + '-profile-'));
  const screenshot = path.join(output, name + '.png');
  const args = ['test/e2e/totp-page-fixture.mjs', variant === 'admin-touch' ? '--admin-view' : '--client-view', '--q209-2'];
  if (variant === 'idle') args.push('--idle-composer');
  if (variant === 'send-order') args.push('--send-order');
  if (variant === 'q210') args.push('--q210');
  const fixture = spawn(process.execPath, args, { windowsHide: true });
  const lines = createInterface({ input: fixture.stdout });
  const startup = setTimeout(() => fixture.kill(), 10_000);
  try {
    const [line] = await Promise.race([once(lines, 'line'), once(fixture, 'close').then(() => { throw Error('Fixture startup failed'); })]);
    clearTimeout(startup);
    const checkFlag = ['send-order', 'swipe', 'q210'].includes(variant) ? '--check-' + variant : '--check-composer=' + variant;
    const theme = process.argv.find(arg => arg.startsWith('--client-theme='));
    const profileSwitch = process.argv.find(arg => ['--profile-swipe', '--profile-swipe-baseline'].includes(arg));
    const viewer = spawn(process.execPath, ['test/e2e/chrome-viewport.mjs', chrome, profile, JSON.parse(line).url + '/',
      String(width), String(height), screenshot, checkFlag, ...[theme, profileSwitch].filter(Boolean)], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    let results = '';
    viewer.stdout.setEncoding('utf8').on('data', data => { results += data; });
    const [code] = await once(viewer, 'close');
    const checks = results.split('\n').find(line => line.startsWith('R01_FEATURE_CHECKS='));
    if (code !== 0 || !checks) throw Error('Composer browser check failed: ' + name);
    console.log(name, checks);
    const profileLine = results.split('\n').find(line => line.startsWith('SWIPE_PROFILE='));
    if (profileLine) console.log(profileLine);
  } finally {
    clearTimeout(startup);
    lines.close();
    fixture.kill();
  }
}

const results = await Promise.allSettled(process.argv.includes('--send-order') ? [
  check(390, 'send-order'), check(1280, 'send-order'),
] : process.argv.includes('--swipe') ? [
  check(320, 'swipe', 568), check(390, 'swipe'),
] : process.argv.includes('--q210') ? [
  check(390, 'q210'), check(1280, 'q210'),
] : [
  check(320, 'idle', 568), check(280, 'busy-menu'), check(320, 'busy-menu'), check(390, 'busy-inline'),
  check(390, 'admin-touch'), check(1280, 'desktop'),
]);
for (const result of results) {
  if (result.status !== 'rejected') continue;
  console.error(result.reason.message);
  process.exitCode = 1;
}
