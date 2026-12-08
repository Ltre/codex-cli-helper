#!/bin/sh
# 由本机部署脚本上传到本次私有stage后执行；不接收目录、服务名或Shell命令。
set -eu
PATH=/usr/local/bin:/usr/bin:/bin
export PATH
fail() { printf '%s\n' "$1" >&2; exit 1; }
[ "$#" -eq 1 ] || fail '只接受发布ID。'
[ "${#1}" -eq 32 ] || fail '发布ID无效。'
case "$1" in *[!0-9a-f]*) fail '发布ID无效。' ;; esac
[ "$(id -un)" = codex-web-deploy ] && [ "$(id -u)" -ne 0 ] || fail '请使用Deploy身份部署。'
project=/opt/codex-web-monitor
stage=$project/.deploy-$1
[ -d "$project" ] && [ ! -L "$project" ] && [ -w "$project" ] || fail '发布目录不存在或不可写，请先准备Deploy账号。'
[ "$(stat -c %u "$project")" = "$(id -u)" ] || fail '发布目录属主不符。'
[ -d "$stage" ] && [ ! -L "$stage" ] && [ "$(readlink -f "$stage")" = "$stage" ] || fail '发布暂存目录异常。'
[ "$(stat -c %u "$stage")" = "$(id -u)" ] || fail '发布暂存目录属主不符。'
[ ! -L "$project/.deploy.lock" ] || fail '发布锁路径异常。'
exec 9>>"$project/.deploy.lock"
flock -n 9 || fail '另一项发布或清理正在执行。'
for item in dist node_modules package.json package-lock.json runtime tool tool/manage-service; do
    [ ! -L "$project/$item" ] || fail '发布目标为链接，停止。'
done
umask 022
if [ ! -e "$project/runtime" ]; then
    [ "$(uname -m)" = x86_64 ] || fail '自动安装私有Node当前只支持已验证的Linux x86_64。'
    command -v curl >/dev/null || fail '缺少curl，未安装Node；请管理员提供下载工具。'
    printf '%s\n' '准备项目私有Node22.23.5，不修改全局Node。'
    curl --fail --silent --show-error --location --proto '=https' -o "$stage/node.tar.xz" https://nodejs.org/dist/v22.23.5/node-v22.23.5-linux-x64.tar.xz
    printf '%s  %s\n' cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8 "$stage/node.tar.xz" | sha256sum -c -
    mkdir "$stage/runtime"
    tar -xJf "$stage/node.tar.xz" --strip-components=1 -C "$stage/runtime"
    mv -T -- "$stage/runtime" "$project/runtime"
    rm -f -- "$stage/node.tar.xz"
fi
[ -x "$project/runtime/bin/node" ] || fail '项目runtime存在但Node不可用，未覆盖未知内容。'
case "$("$project/runtime/bin/node" --version)" in v22.*) ;; *) fail '项目运行时需要Node22，未覆盖现有版本。' ;; esac
PATH=$project/runtime/bin:$PATH
export PATH
cd "$stage"
[ -f dist/server/entry.js ] && [ -f dist/web/index.html ] || fail '发布包缺少编译入口。'
if [ ! -f dist/desktop/CodexDesktop.exe ] && [ -f "$project/dist/desktop/CodexDesktop.exe" ]; then
    [ ! -L "$project/dist/desktop" ] && [ ! -L "$project/dist/desktop/CodexDesktop.exe" ] || fail '已有桌面下载项不是可信文件。'
    mkdir -p dist/desktop
    cp -- "$project/dist/desktop/CodexDesktop.exe" dist/desktop/CodexDesktop.exe
fi
printf '%s\n' '在暂存目录安装生产依赖；失败时尚未停止已运行服务。'
npm ci --omit=dev --no-audit --no-fund
helper=/opt/codex-web-provision/manage-services
[ -f "$helper" ] && [ ! -L "$helper" ] || fail '尚未安装受限服务入口，请先准备Deploy账号。'
check_service_setup() {
    # 仅读取本次源码中的固定模板作比较；不以root执行或安装上传的源码。
    node --input-type=module - "$stage/tool/create-deploy-user/manage-services.sh" <<'CHECK_SERVICES'
import fs from 'node:fs';
const source = fs.readFileSync(process.argv[2], 'utf8').replace(/\r\n/g, '\n');
const units = ['codex-web-gateway.service', 'codex-web-manager.service', 'codex-web-manager.socket', 'codex-web-worker@.service', 'codex-web-worker@.socket'];
const expected = new Map();
for (const match of source.matchAll(/write_managed (?:"\$units\/([^"\n]+)"|(\/etc\/tmpfiles\.d\/codex-web-monitor\.conf)) <<'UNIT'\n([\s\S]*?)\nUNIT\n/g)) {
    if (match[1] && !units.includes(match[1])) throw Error('Unknown systemd template');
    const path = match[2] || `/etc/systemd/system/${match[1]}`;
    if (expected.has(path)) throw Error('Duplicate service template');
    expected.set(path, match[3] + '\n');
}
if (expected.size !== 6 || units.some(name => !expected.has(`/etc/systemd/system/${name}`))) throw Error('Incomplete service templates');
const reasons = [];
for (const [path, content] of expected) {
    try {
        const info = fs.lstatSync(path);
        if (!info.isFile() || info.uid !== 0 || info.gid !== 0 || (info.mode & 0o022)) throw Error(`Unsafe service definition: ${path}`);
        if (fs.readFileSync(path, 'utf8') !== content) reasons.push(`${path}: definition changed`);
    } catch (error) { if (error.code !== 'ENOENT') throw error; reasons.push(`${path}: missing`); }
}
for (const [path, directory] of [['/etc/codex-web-monitor/gateway.json', false], ['/etc/codex-web-monitor/workers', true], ['/var/lib/codex-web-monitor', true], ['/run/codex-web-monitor', true]]) {
    try {
        const info = fs.lstatSync(path);
        if (directory ? !info.isDirectory() : !info.isFile()) throw Error(`Unexpected service path: ${path}`);
    } catch (error) { if (error.code !== 'ENOENT') throw error; reasons.push(`${path}: missing`); }
}
if (!fs.readFileSync('/etc/passwd', 'utf8').split('\n').some(line => line.startsWith('codex-web-gateway:'))) reasons.push('Gateway account missing');
for (const reason of reasons) console.log(reason);
process.exit(reasons.length ? 10 : 0);
CHECK_SERVICES
}
if check_service_setup; then
    prepare_needed=no
    printf '%s\n' '服务定义与本次源码一致，现有运行目录齐全；保留systemd文件，不执行prepare。'
else
    result=$?
    [ "$result" -eq 10 ] || fail '服务定义检查失败，尚未切换版本。'
    prepare_needed=yes
fi
# 此时已进入实际部署阶段；旧服务存在才停止，首次部署无服务属于正常状态。
if /usr/bin/systemctl is-active --quiet codex-web-gateway.service; then
    printf 'stop\n' | sudo -n "$helper"
fi
mkdir "$stage/previous"
for item in dist node_modules package.json package-lock.json; do
    if [ -e "$project/$item" ]; then mv -T -- "$project/$item" "$stage/previous/$item"; fi
    mv -T -- "$stage/$item" "$project/$item"
done
mkdir -p "$project/tool/manage-service"
for item in manage-server.sh README.md; do
    [ ! -L "$project/tool/manage-service/$item" ] || fail '服务包装脚本目标为链接，停止。'
    cp -- "$stage/tool/manage-service/$item" "$project/tool/manage-service/$item"
done
if [ "$prepare_needed" = yes ]; then
    printf '%s\n' '存在上述定义变化或准备缺项，调用受限prepare。'
    printf 'prepare\n' | sudo -n "$helper"
    check_service_setup || fail 'prepare后仍不符合本次服务定义；请管理员核对已安装helper版本，未扩大Deploy权限。'
    # Templates changed: refresh only registered, validated customer instance paths.
    for worker_config in /etc/codex-web-monitor/workers/[1-9]*.json; do
        [ -f "$worker_config" ] || continue
        worker_uid=$(basename "$worker_config" .json)
        case "$worker_uid" in *[!0-9]*) fail 'Worker注册名无效。';; esac
        printf 'worker %s\n' "$worker_uid" | sudo -n "$helper"
    done
fi
printf 'restart\n' | sudo -n "$helper"
printf 'status\n' | sudo -n "$helper"
node --input-type=module -e 'for (const [port,surface] of [[3210,"client"],[3211,"admin"]]) { let ready=false; for(let i=0;i<20;i++){ try { const r=await fetch(`http://127.0.0.1:${port}/api/bootstrap`,{signal:AbortSignal.timeout(2000)}); if(r.ok&&(await r.json()).surface===surface){ready=true;break;} }catch{} await new Promise(r=>setTimeout(r,500)); } if(!ready)throw Error("HTTP health check failed"); } console.log("PASS: client/admin HTTP health");'
rm -f -- "$stage/release.tar.gz"
touch "$stage/.verified-release"
printf '发布成功；上个版本保留在 %s/previous。\n' "$stage"
if command -v python3 >/dev/null 2>&1; then
    python3 "$stage/prune-releases.py" --after-release "$1" || printf '%s\n' '旧版本留存检查未完成，本次发布健康状态不受影响。' >&2
fi
