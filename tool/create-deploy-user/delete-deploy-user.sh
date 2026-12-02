#!/bin/sh
# 删除固定的 Deploy 账号及同名空组；保留 HOME 和其他数据。
# root 执行：sh delete-deploy-user.sh
(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
deploy_user=codex-web-deploy

[ "$(id -u)" = 0 ] || { echo '请由管理员以 root 执行。' >&2; exit 1; }
if getent passwd "$deploy_user" >/dev/null; then
    [ "$(id -u "$deploy_user")" != 0 ] || { echo '拒绝删除 UID 0。' >&2; exit 1; }
    # 不使用 -r 或 -f；不删数据，不强制删除正在使用的账号。
    userdel "$deploy_user"
fi
if getent group "$deploy_user" >/dev/null; then
    deploy_group=$(getent group "$deploy_user")
    [ "$(printf '%s\n' "$deploy_group" | cut -d: -f3)" != 0 ] || { echo '拒绝删除 GID 0。' >&2; exit 1; }
    if [ -n "$(printf '%s\n' "$deploy_group" | cut -d: -f4)" ]; then
        echo '账号已删除；同名组仍有其他成员，已保留，未强制删除。' >&2
        exit 1
    fi
    groupdel "$deploy_user"
fi
echo 'Deploy 账号及同名空组已移除；HOME 和其他数据未删除。'
)
