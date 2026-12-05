// 只验证发布前判断；用临时文件模拟系统目录，不执行sudo或写真实systemd文件。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../../', import.meta.url));
const release = fs.readFileSync(path.join(root, 'tool/deploy-via-ssh/deploy-release.sh'), 'utf8');
const check = release.split("<<'CHECK_SERVICES'\n")[1].split('\nCHECK_SERVICES\n')[0];
const helper = fs.readFileSync(path.join(root, 'tool/create-deploy-user/manage-services.sh'), 'utf8').replace(/\r\n/g, '\n');
const definitions = [...helper.matchAll(/write_managed (?:"\$units\/([^"\n]+)"|(\/etc\/tmpfiles\.d\/codex-web-monitor\.conf)) <<'UNIT'\n([\s\S]*?)\nUNIT\n/g)];
assert.equal(definitions.length, 6);

function fixture(change = () => {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-deploy-flow-'));
    const write = (target, text) => {
        fs.mkdirSync(path.dirname(directory + target), { recursive: true });
        fs.writeFileSync(directory + target, text, { mode: 0o644 });
    };
    try {
        for (const [, unit, target, body] of definitions) write(target || `/etc/systemd/system/${unit}`, body + '\n');
        for (const target of ['/etc/codex-web-monitor/workers', '/var/lib/codex-web-monitor', '/run/codex-web-monitor']) fs.mkdirSync(directory + target, { recursive: true });
        write('/etc/codex-web-monitor/gateway.json', '{}\n');
        write('/etc/passwd', 'codex-web-gateway:x:994:987::/nonexistent:/usr/sbin/nologin\n');
        fs.writeFileSync(path.join(directory, 'helper.sh'), helper);
        change({ directory, write });
        // 只替换文件访问根及样本UID/GID；执行发布脚本中的原始判断代码。
        const source = check.replace("import fs from 'node:fs';", `
import native from 'node:fs';
const base = ${JSON.stringify(directory)};
const fs = {
    readFileSync: (p, encoding) => native.readFileSync(base + p, encoding),
    lstatSync: p => { const info = native.lstatSync(base + p); info.uid = 0; info.gid = 0; if (process.platform === 'win32') info.mode = (info.mode & ~0o777) | 0o644; return info; }
};`);
        return spawnSync(process.execPath, ['--input-type=module', '-', '/helper.sh'], { input: source, encoding: 'utf8' });
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

test('服务定义未变，业务辅助逻辑变化不会触发prepare', () => {
    const result = fixture(({ directory }) => fs.appendFileSync(path.join(directory, 'helper.sh'), '\n# unrelated application preparation change\n'));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
});

test('实际服务模板改变时才要求prepare，并给出文件名', () => {
    const result = fixture(({ directory }) => {
        const file = path.join(directory, 'helper.sh');
        fs.writeFileSync(file, helper.replace('entry.js gateway', 'entry.js gateway-new'));
    });
    assert.equal(result.status, 10, result.stderr);
    assert.match(result.stdout, /codex-web-gateway\.service: definition changed/);
});

test('首次部署缺少定义和运行目录时要求prepare', () => {
    const result = fixture(({ directory }) => {
        fs.unlinkSync(directory + '/etc/systemd/system/codex-web-gateway.service');
        fs.rmdirSync(directory + '/run/codex-web-monitor');
        fs.writeFileSync(directory + '/etc/passwd', '');
    });
    assert.equal(result.status, 10, result.stderr);
    assert.match(result.stdout, /codex-web-gateway\.service: missing/);
    assert.match(result.stdout, /\/run\/codex-web-monitor: missing/);
    assert.match(result.stdout, /Gateway account missing/);
});

test('服务文件被普通用户写入的异常不能当作待自动覆盖项', { skip: process.platform === 'win32' ? 'POSIX权限位在Linux实测' : false }, () => {
    const result = fixture(({ directory }) => fs.chmodSync(directory + '/etc/systemd/system/codex-web-gateway.service', 0o666));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unsafe service definition/);
});

test('模板提取失败时停止，不伪称无需prepare', () => {
    const result = fixture(({ directory }) => fs.writeFileSync(path.join(directory, 'helper.sh'), '# empty\n'));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Incomplete service templates/);
});
