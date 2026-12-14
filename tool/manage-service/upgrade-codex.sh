#!/bin/sh
set -eu
PATH=/usr/local/bin:/usr/bin:/bin
export PATH
fail() { printf '%s\n' "$1" >&2; exit 1; }
[ "$(id -un)" = codex-web-deploy ] && [ "$(id -u)" -ne 0 ] || fail '请使用 codex-web-deploy 执行。'
[ "$#" -eq 1 ] || fail '用法：sh upgrade-codex.sh x.y.z'
version=$1
printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || fail '请指定稳定版本 x.y.z。'
project=/opt/codex-web-monitor
scope="$project/node_modules/@openai"
launcher="$scope/codex/bin/codex.js"
case "$(uname -m)" in
    x86_64) platform=codex-linux-x64 ;;
    aarch64|arm64) platform=codex-linux-arm64 ;;
    *) fail '此服务器架构尚未核实 Codex 发布包。' ;;
esac
for directory in "$project" "$project/node_modules" "$scope" "$scope/codex" "$scope/$platform" "$project/runtime"; do
    [ -d "$directory" ] && [ ! -L "$directory" ] && [ "$(stat -c %u "$directory")" = "$(id -u)" ] || fail '项目运行环境的目录身份不符。'
done
[ -f "$launcher" ] && [ ! -L "$launcher" ] || fail '项目 Codex 启动器不可用。'
[ ! -L "$project/.deploy.lock" ] || fail '项目发布锁路径异常。'
exec 9>>"$project/.deploy.lock"
flock -n 9 || fail '另一项发布或升级正在执行。'
PATH="$project/runtime/bin:$PATH"
export PATH
umask 022
stage=$(mktemp -d "$project/.codex-upgrade.XXXXXX")
switched=0
cleanup() {
    exit_status=$?
    trap - EXIT HUP INT TERM
    if [ "$switched" -gt 0 ]; then
        for package in codex "$platform"; do
            if [ -d "$stage/previous/$package" ]; then
                [ ! -d "$scope/$package" ] || mv -T -- "$scope/$package" "$stage/incomplete/$package"
                mv -T -- "$stage/previous/$package" "$scope/$package" || exit 1
            fi
        done
    fi
    rm -rf -- "$stage"
    exit "$exit_status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
printf '当前版本 %s\n' "$(node "$launcher" --version)"
npm install --prefix "$stage" --ignore-scripts --no-audit --no-fund --omit=dev --package-lock=false "@openai/codex@$version"
candidate="$stage/node_modules/@openai"
[ -d "$candidate/$platform" ] && [ ! -L "$candidate/$platform" ] || fail '目标版本未安装对应平台包。'
[ "$(node "$candidate/codex/bin/codex.js" --version)" = "codex-cli $version" ] || fail '候选版本校验失败。'
mkdir "$stage/previous" "$stage/incomplete"
switched=1
mv -T -- "$scope/codex" "$stage/previous/codex"
mv -T -- "$scope/$platform" "$stage/previous/$platform"
mv -T -- "$candidate/$platform" "$scope/$platform"
mv -T -- "$candidate/codex" "$scope/codex"
[ "$(node "$launcher" --version)" = "codex-cli $version" ] || fail '项目安装后的版本校验失败。'
switched=0
printf '已升级项目 Codex 至 %s\n' "$version"
printf '%s\n' '请使用项目内 tool/manage-service 目录的脚本重启服务'
