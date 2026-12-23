#!/bin/sh
set -eu
fail() { printf '%s\n' "$1" >&2; exit 1; }
[ "$#" -eq 0 ] || fail '用法：sh deploy.sh'
[ "$(id -un)" = codex-web-deploy ] && [ "$(id -u)" -ne 0 ] || fail '请以 codex-web-deploy 身份运行。'

source_root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)
project=/opt/codex-web-monitor
[ -d "$project" ] && [ ! -L "$project" ] && [ -w "$project" ] &&
    [ "$(stat -c %u -- "$project")" = "$(id -u)" ] || fail '发布目录不可用，请先由 root 初始化 Deploy。'
case "$source_root/" in "$project/"*) fail '请从发布目录之外的源码目录运行。' ;; esac

id=$(openssl rand -hex 16)
stage=$project/.deploy-$id
(umask 077; mkdir -- "$stage")
# 源码构建的临时副本只用于本次发布；前一版和失败现场仍留在发布暂存目录。
trap 'rm -rf -- "$stage/source"' EXIT
umask 022
printf '本次服务器暂存目录：%s\n' "$stage"
mkdir -p -- "$stage/source/apps" "$stage/source/doc" "$stage/dist" "$stage/scripts" "$stage/tool/create-deploy-user"
mkdir -p -- "$stage/source/prompt/resource/session-setting"
cp -R -- "$source_root/prompt/resource/session-setting/target-folder" "$stage/source/prompt/resource/session-setting/"
cp -R -- "$source_root/prompt/resource/托儿索" "$source_root/prompt/resource/icon" "$source_root/prompt/resource/screenshot" "$stage/source/prompt/resource/"
cp -- "$source_root/package.json" "$source_root/package-lock.json" "$stage/"
cp -- "$source_root/scripts/check-node-version.mjs" "$stage/scripts/"
cp -- "$source_root/package.json" "$source_root/package-lock.json" "$source_root/tsconfig.json" "$stage/source/"
cp -R -- "$source_root/apps/server" "$source_root/apps/web" "$stage/source/apps/"
cp -R -- "$source_root/packages" "$source_root/scripts" "$stage/source/"
cp -R -- "$source_root/doc/biz" "$source_root/doc/usage" "$stage/source/doc/"
cp -R -- "$source_root/tool/manage-service" "$stage/tool/"
cp -- "$source_root/tool/create-deploy-user/manage-services.sh" "$stage/tool/create-deploy-user/"
cp -- "$source_root/tool/deploy-via-ssh/deploy-release.sh" "$source_root/tool/deploy-via-ssh/prune-releases.py" "$stage/"
cp -- "$source_root/tool/deploy-via-ssh/prepare-web-release.mjs" "$source_root/tool/deploy-via-ssh/verify-web-release.mjs" "$source_root/tool/deploy-via-ssh/service-worker.js" "$stage/"
sh "$stage/deploy-release.sh" "$id" --from-source
