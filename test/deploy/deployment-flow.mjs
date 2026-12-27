// 只验证发布前判断；用临时文件模拟系统目录，不执行sudo或写真实systemd文件。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { supportsNodeVersion } from '../../scripts/check-node-version.mjs';
import { verifyWebRelease } from '../../tool/deploy-via-ssh/verify-web-release.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const release = fs.readFileSync(path.join(root, 'tool/deploy-via-ssh/deploy-release.sh'), 'utf8').replace(/\r\n/g, '\n');
const check = release.split("<<'CHECK_SERVICES'\n")[1].split('\nCHECK_SERVICES\n')[0];
const helper = fs.readFileSync(path.join(root, 'tool/create-deploy-user/manage-services.sh'), 'utf8').replace(/\r\n/g, '\n');
const definitions = [...helper.matchAll(/write_managed (?:"\$units\/([^"\n]+)"|(\/etc\/tmpfiles\.d\/codex-web-monitor\.conf)) <<'UNIT'\n([\s\S]*?)\nUNIT\n/g)];
assert.equal(definitions.length, 6);

test('发布和 npm 统一校验 Node.js 正式版本及 SQLite 备份下限', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    const range = manifest.engines.node;
    assert.equal(lock.packages[''].engines.node, range);
    for (const version of ['22.16.0', '22.23.5', '23.8.0', '24.17.0', '25.9.0', '26.0.0', '26.15.0']) {
        assert.ok(supportsNodeVersion(version, range), version);
    }
    for (const version of ['22.0.0', '22.15.99', '23.0.0', '23.7.99', '26.15.1', '26.16.0', '27.0.0', '26.15.0-rc.1']) {
        assert.ok(!supportsNodeVersion(version, range), version);
    }
});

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

const bash = process.env.CODEX_TEST_BASH || (process.platform === 'linux' ? '/bin/bash' : undefined);
const releasePreflight = release.slice(release.indexOf('check_root_helpers() {'), release.indexOf('\numask 022'));
const preflightCall = release.indexOf('\ncheck_root_helpers\ncheck_release_files\nif [ -z "$source_mode" ]; then check_build_outputs; fi\n');
assert.ok(releasePreflight.includes('check_release_files() {'));
assert.ok(preflightCall > 0 && preflightCall < release.indexOf('\nif [ ! -e "$project/runtime" ]'));

function preflightFixture({ omitHelper, sudoDenial, omitTool, desktop, badMode, shellStatus = 0, source = false, profile }) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-package-preflight-'));
    const write = (target, content = 'fixture\n') => {
        const file = path.join(directory, target);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    };
    try {
        for (const entry of ['create-user', 'manage-services', 'manage-customers'])
            if (entry !== omitHelper) write('helpers/' + entry);
        for (const entry of ['dist/server/entry.js', 'dist/web/index.html', 'package.json', 'package-lock.json', 'scripts/check-node-version.mjs', 'tool/create-deploy-user/manage-services.sh', 'verify-web-release.mjs'])
            write('stage/' + entry);
        if (omitHelper !== 'provision') fs.writeFileSync(path.join(directory, 'helpers/provision'), `#!/bin/sh\n[ "$1" = verify ] || exit 1\nexit ${shellStatus}\n`, { mode: 0o755 });
        for (const entry of ['manage-server.sh', 'upgrade-codex.sh', 'README.md'])
            if (entry !== omitTool) write('stage/tool/manage-service/' + entry);
        if (desktop === 'bundled') write('stage/dist/desktop/CodexCH.exe', 'new-binary');
        if (desktop === 'existing') write('project/dist/desktop/CodexCH.exe', 'previous-binary');
        if (profile) {
            write('project/dist/desktop/desktop-update.json', JSON.stringify({ profile }));
            write('project/dist/web/web-release.json', JSON.stringify({ profile }));
        }
        // Exercise the actual shell functions with local fixtures and simulated root metadata and sudo policy.
        const script = `set -eu
stage=$1/stage
project=$1/project
helper_dir=$1/helpers
shell_provision=$helper_dir/provision
source_mode=${source ? '--from-source' : "''"}
fail() { printf '%s\\n' "$1" >&2; exit 1; }
stat() {
    case "$2" in
        %u:%g) printf '0:0\\n' ;;
        %a) printf '755\\n' ;;
        %u:%g:%a)
            case "$4" in
                */provision) printf '0:0:755\\n' ;;
                */"$BAD_MODE") printf '0:0:755\\n' ;;
                *) printf '0:0:700\\n' ;;
            esac ;;
        *) exit 1 ;;
    esac
}
sudo() {
    [ "$1" = -n ] && [ "$2" = -l ] || return 1
    case "$3" in */"$SUDO_DENIAL") return 1 ;; esac
}
${releasePreflight}
check_root_helpers
check_release_files
check_build_outputs
release_profile
`;
        const result = spawnSync(bash, ['--noprofile', '--norc', '-s', '--', directory.replaceAll('\\', '/')], {
            input: script, encoding: 'utf8', env: { ...process.env, CODEX_WEB_PROFILE: '', SUDO_DENIAL: sudoDenial || '', BAD_MODE: badMode || '' },
        });
        const file = path.join(directory, 'stage/dist/desktop/CodexCH.exe');
        return { ...result, executable: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined,
            manifest: fs.existsSync(path.join(path.dirname(file), 'desktop-update.json')) };
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

test('首次完整发布携带新 EXE，后续部署可沿用服务端 EXE', { skip: !bash }, () => {
    for (const [desktop, executable] of [['bundled', 'new-binary'], ['existing', 'previous-binary']]) {
        const result = preflightFixture({ desktop });
        assert.equal(result.status, 0, result.error || result.stderr);
        assert.equal(result.executable, executable);
    }
});

test('VPS 源码发布可空缺 EXE，已有 EXE 时仍支持下载', { skip: !bash }, () => {
    const fresh = preflightFixture({ source: true });
    assert.equal(fresh.status, 0, fresh.error || fresh.stderr);
    assert.equal(fresh.executable, undefined);
    const existing = preflightFixture({ source: true, desktop: 'existing', profile: 'SG_TEST' });
    assert.equal(existing.status, 0, existing.error || existing.stderr);
    assert.equal(existing.executable, 'previous-binary');
    assert.ok(existing.manifest);
    assert.equal(existing.stdout.trim(), 'SG_TEST');
});

test('发布预检提前报告辅助程序缺项、元数据错误及缺少受限授权', { skip: !bash }, () => {
    for (const [change, message] of [
        [{ omitHelper: 'manage-customers' }, /缺失或权限异常：manage-customers/],
        [{ badMode: 'create-user' }, /缺失或权限异常：create-user/],
        [{ sudoDenial: 'manage-services' }, /缺少受限 sudo 授权：manage-services/],
        [{ omitHelper: 'provision' }, /独立运维 Shell 未就绪/],
        [{ shellStatus: 1 }, /独立运维 Shell 未就绪/],
    ]) {
        const result = preflightFixture({ desktop: 'bundled', ...change });
        assert.equal(result.status, 1, result.error || result.stderr);
        assert.match(result.stderr, message);
    }
});

const releaseId = 'a'.repeat(32);
const buildId = '20261223-' + releaseId;
const profile = 'SG_NEW04';
const publicUrls = ['https://frontend.example.invalid/', 'https://admin.example.invalid/'];
function httpFixture({ adminVersion = buildId, workerVersion = buildId, gzip = true } = {}) {
    return async (url, options) => {
        const admin = ['admin.example.invalid', '127.0.0.1:3211'].includes(url.host);
        const version = admin ? adminVersion : buildId;
        if (url.pathname === '/api/bootstrap') return Response.json({ surface: admin ? 'admin' : 'client' });
        if (url.pathname === '/api/web/build-version') return Response.json({ web_build_id: version, profile });
        if (url.pathname === '/') return new Response(`<meta name="codex-web-build" content="${version}"><script src="/assets/main-abcdef12.js"></script><link href="/assets/main-abcdef12.css">`);
        if (url.pathname === '/service-worker.js') return new Response(`const release = {"id":"${workerVersion}","hashes":{}};`);
        if (url.pathname === '/manifest.webmanifest') return Response.json({ name: `Codex 托儿所 (${profile})`, display: 'standalone' });
        const headers = { 'Content-Type': url.pathname.endsWith('.js') ? 'text/javascript' : 'text/css' };
        if (gzip && options.headers['Accept-Encoding'] === 'gzip') Object.assign(headers, { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
        return new Response('fixture', { headers });
    };
}

test('发布验收在回环确认两个端口、Profile、HTML、PWA 及静态入口', async () => {
    assert.equal(await verifyWebRelease([releaseId, profile], httpFixture({ gzip: false })), buildId);
    await assert.rejects(verifyWebRelease([releaseId, profile], httpFixture({ adminVersion: '20261223-' + 'b'.repeat(32) })), /admin 构建版本/);
    await assert.rejects(verifyWebRelease([releaseId, profile], httpFixture({ workerVersion: 'old' })), /Service Worker/);
});

test('公网验收对实际 HTTPS 入口检查 gzip、identity 和 Vary', async () => {
    assert.equal(await verifyWebRelease([buildId, profile, ...publicUrls], httpFixture()), buildId);
    await assert.rejects(verifyWebRelease([buildId, profile, ...publicUrls], httpFixture({ gzip: false })), /gzip 传输协商/);
});

test('缺少全新发布的 EXE 或任一服务工具时提前停止', { skip: !bash }, () => {
    const noDesktop = preflightFixture({});
    assert.equal(noDesktop.status, 1, noDesktop.error || noDesktop.stderr);
    assert.match(noDesktop.stderr, /缺少桌面客户端 EXE/);
    const noUpgrade = preflightFixture({ desktop: 'bundled', omitTool: 'upgrade-codex.sh' });
    assert.equal(noUpgrade.status, 1, noUpgrade.error || noUpgrade.stderr);
    assert.match(noUpgrade.stderr, /发布包缺少服务工具：upgrade-codex.sh/);
});
