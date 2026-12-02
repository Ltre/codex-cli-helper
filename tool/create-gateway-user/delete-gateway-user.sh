#!/bin/sh
# 删除固定的 Gateway 账号及同名空组；保留 HOME 和其他数据。
# root 执行：sh delete-gateway-user.sh
(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
gateway_user=codex-web-gateway

[ "$(id -u)" = 0 ] || { echo '请由管理员以 root 执行。' >&2; exit 1; }
if getent passwd "$gateway_user" >/dev/null; then
    [ "$(id -u "$gateway_user")" != 0 ] || { echo '拒绝删除 UID 0。' >&2; exit 1; }
    # 不使用 -r 或 -f；不删数据，不强制删除正在使用的账号。
    userdel "$gateway_user"
fi
if getent group "$gateway_user" >/dev/null; then
    gateway_group=$(getent group "$gateway_user")
    [ "$(printf '%s\n' "$gateway_group" | cut -d: -f3)" != 0 ] || { echo '拒绝删除 GID 0。' >&2; exit 1; }
    if [ -n "$(printf '%s\n' "$gateway_group" | cut -d: -f4)" ]; then
        echo '账号已删除；同名组仍有其他成员，已保留，未强制删除。' >&2
        exit 1
    fi
    groupdel "$gateway_user"
fi
echo 'Gateway 账号及同名空组已移除；HOME 和其他数据未删除。'
)
