#!/bin/sh
# Windows 上传和 VPS 源码发布共用的切换入口。
set -eu
PATH=/usr/local/bin:/usr/bin:/bin
export PATH
fail() { printf '%s\n' "$1" >&2; exit 1; }
[ "$#" -ge 1 ] && [ "$#" -le 2 ] || fail '只接受发布ID和可选的 --from-source。'
case "${2-}" in ''|--from-source) ;; *) fail '未知发布模式。' ;; esac
source_mode=${2-}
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

helper_dir=/opt/codex-web-provision
helper=$helper_dir/manage-services
shell_provision=/usr/local/lib/codexch-customer-shell/provision
check_root_helpers() {
    [ -d "$helper_dir" ] && [ ! -L "$helper_dir" ] &&
        [ "$(stat -c '%u:%g' -- "$helper_dir")" = 0:0 ] ||
        fail '受限辅助程序目录缺失或属主异常；请由管理员用同版本的完整初装目录核对。'
    helper_mode=$(stat -c %a -- "$helper_dir")
    [ "$((0$helper_mode & 0022))" -eq 0 ] || fail '受限辅助程序目录允许非 root 写入，停止发布。'
    for entry in create-user manage-services manage-customers; do
        file=$helper_dir/$entry
        [ -f "$file" ] && [ ! -L "$file" ] && [ "$(stat -c '%u:%g:%a' -- "$file")" = 0:0:700 ] ||
            fail "受限辅助程序缺失或权限异常：$entry。请先完成同版本的 root 一次性初始化。"
    done
    for entry in create-user manage-services; do
        sudo -n -l "$helper_dir/$entry" >/dev/null ||
            fail "Deploy 缺少受限 sudo 授权：$entry。请由管理员核对初始化结果。"
    done
    [ -f "$shell_provision" ] && [ ! -L "$shell_provision" ] &&
        [ "$(stat -c '%u:%g:%a' -- "$shell_provision")" = 0:0:755 ] && "$shell_provision" verify ||
        fail '独立运维 Shell 未就绪。请由管理员从同版完整目录运行 root 初始化，再继续发布。'
}
release_tools='manage-server.sh upgrade-codex.sh README.md'
check_release_files() {
    for entry in package.json package-lock.json scripts/check-node-version.mjs tool/create-deploy-user/manage-services.sh verify-web-release.mjs; do
        [ -f "$stage/$entry" ] && [ ! -L "$stage/$entry" ] && [ -s "$stage/$entry" ] || fail "发布包缺少有效文件：$entry"
    done
    for entry in tool tool/manage-service; do
        [ ! -e "$project/$entry" ] || [ -d "$project/$entry" ] || fail "服务工具目录路径冲突：$entry"
    done
    for entry in $release_tools; do
        [ -f "$stage/tool/manage-service/$entry" ] && [ ! -L "$stage/tool/manage-service/$entry" ] ||
            fail "发布包缺少服务工具：$entry"
        target=$project/tool/manage-service/$entry
        [ ! -L "$target" ] && { [ ! -e "$target" ] || [ -f "$target" ]; } ||
            fail "服务工具目标路径冲突：$entry"
    done
}
check_build_outputs() {
    for entry in dist/server/entry.js dist/web/index.html; do
        [ -f "$stage/$entry" ] && [ ! -L "$stage/$entry" ] && [ -s "$stage/$entry" ] || fail "发布包缺少有效文件：$entry"
    done
    [ ! -L "$stage/dist/desktop" ] || fail '发布包桌面目录为链接。'
    desktop=dist/desktop/CodexCH.exe
    if [ ! -e "$stage/$desktop" ] && [ ! -L "$stage/$desktop" ]; then
        if [ ! -e "$project/$desktop" ] && [ ! -L "$project/$desktop" ] && [ -n "$source_mode" ]; then
            printf '%s\n' '本次源码发布未提供桌面客户端 EXE。'
            return
        fi
        [ ! -L "$project/dist/desktop" ] && [ ! -L "$project/$desktop" ] &&
            [ -f "$project/$desktop" ] && [ -s "$project/$desktop" ] ||
            fail '缺少桌面客户端 EXE，且服务器没有可沿用的版本。请先运行 tool/build-desktop/build.ps1 再发布。'
        mkdir -p "$stage/dist/desktop"
        cp -- "$project/$desktop" "$stage/$desktop"
        manifest=dist/desktop/desktop-update.json
        if [ -e "$project/$manifest" ] || [ -L "$project/$manifest" ]; then
            [ -f "$project/$manifest" ] && [ ! -L "$project/$manifest" ] && [ -s "$project/$manifest" ] ||
                fail '原有桌面版本信息无效。'
            cp -- "$project/$manifest" "$stage/$manifest"
        fi
    fi
    [ ! -L "$stage/dist/desktop/desktop-update.json" ] || fail '发布包桌面版本信息为链接。'
    [ ! -L "$stage/dist/desktop" ] && [ ! -L "$stage/$desktop" ] &&
        [ -f "$stage/$desktop" ] && [ -s "$stage/$desktop" ] || fail '发布包桌面客户端 EXE 无效。'
}
release_profile() {
    if [ -n "${CODEX_WEB_PROFILE:-}" ]; then
        printf '%s\n' "$CODEX_WEB_PROFILE"
    elif [ -n "$source_mode" ] && [ -f "$project/dist/web/web-release.json" ]; then
        # Source releases keep the server identity associated with the installed desktop package.
        node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).profile || "local"' "$project/dist/web/web-release.json"
    else
        printf '%s\n' local
    fi
}
umask 022
check_root_helpers
check_release_files
if [ -z "$source_mode" ]; then check_build_outputs; fi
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
[ -x "$project/runtime/bin/node" ] && [ -x "$project/runtime/bin/npm" ] ||
    fail '项目 runtime 缺少可用的 Node 或 npm，未覆盖未知内容。'
"$project/runtime/bin/node" "$stage/scripts/check-node-version.mjs" || fail '项目私有 Node.js 版本校验失败，尚未切换版本。'
PATH=$project/runtime/bin:$PATH
export PATH
printf '使用项目私有 Node.js %s。\n' "$(node -v)"
if [ -n "$source_mode" ]; then
    printf '%s\n' '在服务器暂存目录构建 Web 和服务端。'
    (
        cd "$stage/source"
        npm ci --include=dev --no-audit --no-fund
        npm run build
    )
    mv -T -- "$stage/source/dist/server" "$stage/dist/server"
    mv -T -- "$stage/source/dist/web" "$stage/dist/web"
    check_build_outputs
fi
cd "$stage"
printf '%s\n' '在暂存目录安装生产依赖；失败时尚未停止已运行服务。'
phase_started=$(date +%s)
"$project/runtime/bin/npm" ci --omit=dev --no-audit --no-fund
printf '生产依赖安装完成（%s 秒）。\n' "$(( $(date +%s) - phase_started ))"
profile=$(release_profile)
"$project/runtime/bin/node" "$stage/prepare-web-release.mjs" "$stage/dist/web" "$project/dist/web" "$1" "$profile"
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
for (const reason of reasons) console.log('服务准备项：' + reason);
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
printf '%s\n' '正在切换产物、准备服务和检查前后台。'
if /usr/bin/systemctl is-active --quiet codex-web-gateway.service; then
    printf 'stop\n' | sudo -n "$helper"
fi
mkdir "$stage/previous"
for item in dist node_modules package.json package-lock.json; do
    if [ -e "$project/$item" ]; then mv -T -- "$project/$item" "$stage/previous/$item"; fi
    mv -T -- "$stage/$item" "$project/$item"
done
mkdir -p "$project/tool/manage-service"
for item in $release_tools; do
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
node "$stage/verify-web-release.mjs" "$1" "$profile"
"$shell_provision" verify
rm -f -- "$stage/release.tar.gz"
touch "$stage/.verified-release"
printf '发布成功；上个版本保留在 %s/previous。\n' "$stage"
if command -v python3 >/dev/null 2>&1; then
    python3 "$stage/prune-releases.py" --after-release "$1" || printf '%s\n' '旧版本留存检查未完成，本次发布健康状态不受影响。' >&2
fi
