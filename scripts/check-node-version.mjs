import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function compareVersions(left, right) {
  const leftParts = left.split('.').map(Number);
  const rightParts = right.split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    if (leftParts[index] !== rightParts[index]) return leftParts[index] - rightParts[index];
  }
  return 0;
}

export function supportsNodeVersion(version, range) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  return range.split(' || ').some(interval => {
    const bounds = /^>=(\d+\.\d+\.\d+) (<|<=)(\d+\.\d+\.\d+)$/.exec(interval);
    if (!bounds) throw new Error('package.json 中的 Node.js 范围须包含明确的最低和最高版本。');
    const upper = compareVersions(version, bounds[3]);
    return compareVersions(version, bounds[1]) >= 0 && (upper < 0 || (upper === 0 && bounds[2] === '<='));
  });
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const range = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).engines.node;
  if (!supportsNodeVersion(process.version.slice(1), range)) {
    console.error(`本项目需要 Node.js ${range}，当前版本为 ${process.version}。`);
    process.exitCode = 1;
  }
}
